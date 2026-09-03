// SPDX-License-Identifier: GPL-3.0-or-later
// A minimal fake `chrome.*` surface for unit tests. Not a full shim: it
// covers exactly what `storage/session.ts`, `storage/library.ts`, and
// `messaging/guards.ts` call (`storage.session`/`storage.local`
// get/set/remove, and `runtime.onMessage`/`runtime.sendMessage`), so a test
// that reaches for anything else on `chrome` gets a clear "not implemented"
// failure rather than a silent no-op. `setAccessLevel` IS implemented, but
// as a spy the tests use to assert it is never called (see
// `storage/session.ts`'s header on why that must always be true).
type StoredValue = unknown;

export type FakeStorageArea = {
  get: (keys?: string | string[] | null) => Promise<Record<string, unknown>>;
  set: (items: Record<string, unknown>) => Promise<void>;
  remove: (keys: string | string[]) => Promise<void>;
  setAccessLevel: (options: { accessLevel: string }) => Promise<void>;
  /** Test-only: number of times `setAccessLevel` was called. */
  setAccessLevelCallCount: () => number;
  /** Test-only: a snapshot of everything currently stored. */
  snapshot: () => Record<string, StoredValue>;
};

function createFakeStorageArea(): FakeStorageArea {
  const store = new Map<string, StoredValue>();
  let setAccessLevelCalls = 0;

  return {
    async get(keys) {
      if (keys === undefined || keys === null) {
        return Object.fromEntries(store);
      }
      const keyList = Array.isArray(keys) ? keys : [keys];
      const result: Record<string, unknown> = {};
      for (const key of keyList) {
        if (store.has(key)) result[key] = store.get(key);
      }
      return result;
    },
    async set(items) {
      for (const [key, value] of Object.entries(items)) store.set(key, value);
    },
    async remove(keys) {
      const keyList = Array.isArray(keys) ? keys : [keys];
      for (const key of keyList) store.delete(key);
    },
    async setAccessLevel() {
      setAccessLevelCalls += 1;
    },
    setAccessLevelCallCount: () => setAccessLevelCalls,
    snapshot: () => Object.fromEntries(store),
  };
}

export type FakeMessageListener = (
  message: unknown,
  sender: Record<string, never>,
  sendResponse: (response?: unknown) => void,
) => boolean | undefined;

export type FakeChromeHandles = {
  session: FakeStorageArea;
  local: FakeStorageArea;
  /** Every listener registered via `chrome.runtime.onMessage.addListener`. */
  messageListeners: FakeMessageListener[];
};

/**
 * Install a fresh fake `chrome` global and return handles to its storage
 * areas and registered message listeners. Call once per test (e.g. in
 * `beforeEach`) so state never leaks between tests.
 */
export function installFakeChrome(): FakeChromeHandles {
  const session = createFakeStorageArea();
  const local = createFakeStorageArea();
  const messageListeners: FakeMessageListener[] = [];

  const fakeChrome = {
    storage: { session, local },
    runtime: {
      onMessage: {
        addListener(listener: FakeMessageListener) {
          messageListeners.push(listener);
        },
      },
      sendMessage(_message: unknown): Promise<unknown> {
        return new Promise((resolve) => {
          const [listener] = messageListeners;
          if (listener === undefined) {
            resolve(undefined);
            return;
          }
          listener(_message, {}, resolve);
        });
      },
    },
  };

  (globalThis as unknown as { chrome: unknown }).chrome = fakeChrome;
  return { session, local, messageListeners };
}
