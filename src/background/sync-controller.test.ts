import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  type Bookmark,
  BookmarkContainer,
  type BookmarkProvider,
  MemoryStorageArea,
  SyncEngine,
  type SyncStatus,
  SyncStore,
} from '@marksyncorg/core';
import type { SyncRequest, SyncResponse } from '../messaging';

/**
 * Drives the real controller, bookmark provider, sync engine, crypto and API client
 * against a second device. Only the two outer edges are simulated: the browser's
 * extension APIs and, behind `fetch`, the sync service.
 */

const SERVICE_URL = 'https://sync.example.test';
const PASSWORD = 'correct horse battery staple';
/** Comfortably past the controller's debounce between a bookmark event and its push. */
const PAST_PUSH_DEBOUNCE_MS = 2500;

type Listener = (...args: unknown[]) => unknown;

/** A WebExtension event: listeners are registered by the controller, fired by the test. */
function fakeEvent() {
  const listeners: Listener[] = [];
  return {
    addListener: (listener: Listener) => void listeners.push(listener),
    emit: (...args: unknown[]) => listeners.map((listener) => listener(...args)),
  };
}

interface FakeNode {
  id: string;
  title?: string;
  url?: string;
  children?: FakeNode[];
  folderType?: string;
}

function createFakeBrowser() {
  let nextId = 100;
  const root: FakeNode = {
    id: '0',
    children: [
      { id: '1', title: 'Bookmarks bar', folderType: 'bookmarks-bar', children: [] },
      { id: '2', title: 'Other bookmarks', folderType: 'other', children: [] },
    ],
  };
  const stored = new Map<string, unknown>();
  const events = {
    onCreated: fakeEvent(),
    onChanged: fakeEvent(),
    onMoved: fakeEvent(),
    onRemoved: fakeEvent(),
  };
  const onMessage = fakeEvent();

  function find(id: string, node = root): { node: FakeNode; parent?: FakeNode } | undefined {
    if (node.id === id) {
      return { node };
    }
    for (const child of node.children ?? []) {
      const found = find(id, child);
      if (found) {
        return { node: found.node, parent: found.parent ?? node };
      }
    }
    return undefined;
  }

  function require(id: string): { node: FakeNode; parent?: FakeNode } {
    const found = find(id);
    if (!found) {
      throw new Error(`No bookmark node ${id}`);
    }
    return found;
  }

  function detach(id: string): FakeNode {
    const { node, parent } = require(id);
    parent!.children = parent!.children!.filter((child) => child !== node);
    return node;
  }

  function attach(node: FakeNode, parentId: string, index?: number): void {
    const parent = require(parentId).node;
    parent.children ??= [];
    parent.children.splice(index ?? parent.children.length, 0, node);
  }

  // Declared async so a failed lookup rejects, as the real API does. Every write raises
  // its event whoever made it: telling our own writes from the user's is the
  // controller's job, so the fake must not do it on its behalf.
  const bookmarks = {
    ...events,
    getSubTree: async (id: string) => [structuredClone(require(id).node)],
    get: async (id: string) => [structuredClone(require(id).node)],
    getChildren: async (id: string) => structuredClone(require(id).node.children ?? []),
    create: async (details: { parentId: string; index?: number; title?: string; url?: string }) => {
      const node: FakeNode = {
        id: String((nextId += 1)),
        title: details.title,
        ...(details.url === undefined ? { children: [] } : { url: details.url }),
      };
      attach(node, details.parentId, details.index);
      events.onCreated.emit(node.id);
      return structuredClone(node);
    },
    update: async (id: string, changes: { title?: string; url?: string }) => {
      const { node } = require(id);
      Object.assign(node, changes);
      events.onChanged.emit(id);
      return structuredClone(node);
    },
    move: async (id: string, to: { parentId: string; index?: number }) => {
      const node = detach(id);
      attach(node, to.parentId, to.index);
      events.onMoved.emit(id);
      return structuredClone(node);
    },
    removeTree: async (id: string) => {
      detach(id);
      events.onRemoved.emit(id);
    },
  };

  const browser = {
    bookmarks,
    storage: {
      local: {
        get: async (key: string) => (stored.has(key) ? { [key]: stored.get(key) } : {}),
        set: async (items: Record<string, unknown>) => {
          Object.entries(items).forEach(([key, value]) => stored.set(key, structuredClone(value)));
        },
        remove: async (key: string) => void stored.delete(key),
      },
    },
    alarms: { onAlarm: fakeEvent(), create: () => undefined, clear: async () => true },
    runtime: { onMessage, onStartup: fakeEvent(), getManifest: () => ({ version: '2.0.0' }) },
  };

  return {
    browser,
    /** Titles directly inside the "Other bookmarks" folder. */
    otherTitles: () => require('2').node.children!.map((child) => child.title),
    /** Sends a request the way the popup does, unwrapping the controller's response. */
    async send<T>(request: SyncRequest): Promise<T> {
      const response = (await onMessage.emit(request)[0]) as SyncResponse<unknown>;
      if (!response.ok) {
        throw new Error(`${response.error.name}: ${response.error.message}`);
      }
      return response.data as T;
    },
  };
}

/** A one-sync service that rejects, as the real one does, an upload from a stale revision. */
function createFakeService() {
  const syncId = 'a'.repeat(32);
  let revision = 0;
  let payload = '';
  let version = '';
  const service = {
    lastUpdated: '',
    conflicts: 0,
    async fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
      const request = new Request(input, init);
      const route = `${request.method} ${new URL(request.url).pathname}`;
      switch (route) {
        case 'GET /info':
          return Response.json({ status: 1, version: '1.1.13' });
        case 'POST /bookmarks':
          version = ((await request.json()) as { version: string }).version;
          touch();
          return Response.json({ id: syncId, lastUpdated: service.lastUpdated, version });
        case `GET /bookmarks/${syncId}`:
          return Response.json({ bookmarks: payload, lastUpdated: service.lastUpdated, version });
        case `GET /bookmarks/${syncId}/lastUpdated`:
          return Response.json({ lastUpdated: service.lastUpdated });
        case `PUT /bookmarks/${syncId}`: {
          const body = (await request.json()) as { bookmarks: string; lastUpdated: string };
          if (body.lastUpdated !== service.lastUpdated) {
            service.conflicts += 1;
            return Response.json({ message: 'Sync conflict' }, { status: 409 });
          }
          payload = body.bookmarks;
          touch();
          return Response.json({ lastUpdated: service.lastUpdated });
        }
        default:
          throw new Error(`Unexpected request: ${route}`);
      }
    },
  };
  function touch(): void {
    revision += 1;
    service.lastUpdated = new Date(Date.UTC(2026, 0, 1, 0, 0, revision)).toISOString();
  }
  return service;
}

/** The other device: a real engine over an in-memory bookmark tree. */
function createOtherDevice() {
  const store = new SyncStore(new MemoryStorageArea());
  let tree: Bookmark[] = [];
  const provider: BookmarkProvider = {
    getBookmarks: () => Promise.resolve(structuredClone(tree)),
    setBookmarks: (bookmarks) => {
      tree = structuredClone(bookmarks);
      return Promise.resolve();
    },
  };
  const other = () => tree.find(({ title }) => title === BookmarkContainer.Other)!.children!;
  return {
    store,
    engine: new SyncEngine({
      store,
      provider,
      appVersion: '2.0.0',
    }),
    add: (title: string, url: string) => void other().push({ title, url }),
    otherTitles: () => other().map(({ title }) => title),
  };
}

beforeEach(() => {
  vi.resetModules();
  // Only the debounce is faked; crypto and the simulated service settle in real time.
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  for (const method of ['debug', 'info', 'warn', 'error', 'log'] as const) {
    vi.spyOn(console, method).mockImplementation(() => undefined);
  }
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.doUnmock('wxt/browser');
});

describe('sync controller', () => {
  it('keeps both edits when a local push conflicts with another device', async () => {
    const service = createFakeService();
    vi.stubGlobal('fetch', service.fetch);
    const local = createFakeBrowser();
    vi.doMock('wxt/browser', () => ({ browser: local.browser }));
    const { initSyncController } = await import('./sync-controller');

    // Two devices sharing one bookmark.
    await local.browser.bookmarks.create({
      parentId: '2',
      title: 'Shared',
      url: 'https://shared.example/',
    });
    initSyncController();
    const { syncId } = await local.send<{ syncId: string }>({
      type: 'enableNewSync',
      serviceUrl: SERVICE_URL,
      password: PASSWORD,
      direction: 'two-way',
    });
    const remote = createOtherDevice();
    await remote.engine.enableExistingSync(SERVICE_URL, syncId, PASSWORD);
    expect(remote.otherTitles()).toEqual(['Shared']);

    // The other device publishes first, so this one's push starts from a stale revision.
    remote.add('Remote edit', 'https://remote.example/');
    await remote.engine.push();
    await local.browser.bookmarks.create({
      parentId: '2',
      title: 'Local edit',
      url: 'https://local.example/',
    });
    expect(service.conflicts).toBe(0);
    await vi.advanceTimersByTimeAsync(PAST_PUSH_DEBOUNCE_MS);

    // Settled once the device is on the service's latest revision. That holds however the
    // conflict was resolved, so losing an edit fails on the assertions, not on a timeout.
    await vi.waitFor(
      async () => {
        expect(service.conflicts).toBe(1);
        const status = await local.send<SyncStatus>({ type: 'getStatus' });
        expect(status.lastUpdated).toBe(service.lastUpdated);
      },
      { timeout: 4000 },
    );

    const everyEdit = ['Local edit', 'Remote edit', 'Shared'];
    expect(local.otherTitles().sort()).toEqual(everyEdit);
    // The merge has to reach the service too, not just this browser.
    await remote.engine.pull();
    expect(remote.otherTitles().sort()).toEqual(everyEdit);
  });

  it('keeps the bookmarklets of another device when it uploads with the option off', async () => {
    const service = createFakeService();
    vi.stubGlobal('fetch', service.fetch);
    const local = createFakeBrowser();
    vi.doMock('wxt/browser', () => ({ browser: local.browser }));
    const { initSyncController } = await import('./sync-controller');

    initSyncController();
    const { syncId } = await local.send<{ syncId: string }>({
      type: 'enableNewSync',
      serviceUrl: SERVICE_URL,
      password: PASSWORD,
      direction: 'two-way',
    });
    const remote = createOtherDevice();
    await remote.store.setSettings({ syncBookmarklets: true });
    await remote.engine.enableExistingSync(SERVICE_URL, syncId, PASSWORD);
    remote.add('Bookmarklet', 'javascript:void(0)');
    await remote.engine.push();

    await local.send({ type: 'sync' });
    expect(local.otherTitles()).toEqual([]);
    await local.browser.bookmarks.create({
      parentId: '2',
      title: 'Local edit',
      url: 'https://local.example/',
    });
    await local.send({ type: 'sync' });

    await remote.engine.pull();
    expect(remote.otherTitles().sort()).toEqual(['Bookmarklet', 'Local edit']);

    // Turning the option on brings it in, though the service has not changed since.
    await local.send({ type: 'setSettings', settings: { syncBookmarklets: true } });
    await local.send({ type: 'sync' });
    expect(local.otherTitles().sort()).toEqual(['Bookmarklet', 'Local edit']);
  });
});
