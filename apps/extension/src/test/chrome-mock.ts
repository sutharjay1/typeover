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
  /**
   * Present only when `installFakeChrome({ getBytesInUse: true })` asked for
   * it. Optional on purpose: the real method is NOT guaranteed to exist on
   * the session area in every browser this extension runs in, and
   * `storage/session.ts` feature-detects it for that reason. A mock that
   * always had it would make the detection untestable, and the absent case is
   * the one that mints an unbounded budget if it is got wrong.
   */
  getBytesInUse?: (keys?: string | string[] | null) => Promise<number>;
  /**
   * Present only when `installFakeChrome({ getKeys: true })` asked for it —
   * optional for the same reason as {@link FakeStorageArea.getBytesInUse}:
   * `storage/session.ts` feature-detects it and falls back, and the fallback
   * is the path that must stay correct.
   */
  getKeys?: () => Promise<string[]>;
  setAccessLevel: (options: { accessLevel: string }) => Promise<void>;
  /** Test-only: number of times `setAccessLevel` was called. */
  setAccessLevelCallCount: () => number;
  /** Test-only: a snapshot of everything currently stored. */
  snapshot: () => Record<string, StoredValue>;
};

/**
 * Chrome's documented accounting — key length plus the JSON stringification
 * of the value — mirrored here so a quota test measures the same thing the
 * browser would rather than an invented figure.
 */
function fakeBytesInUse(store: Map<string, StoredValue>, keys?: string | string[] | null): number {
  const wanted =
    keys === undefined || keys === null ? [...store.keys()] : Array.isArray(keys) ? keys : [keys];
  let total = 0;
  for (const key of wanted) {
    if (!store.has(key)) continue;
    total += key.length + (JSON.stringify(store.get(key)) ?? '').length;
  }
  return total;
}

function createFakeStorageArea(options: {
  getBytesInUse: boolean;
  getKeys: boolean;
}): FakeStorageArea {
  const store = new Map<string, StoredValue>();
  let setAccessLevelCalls = 0;

  const area: FakeStorageArea = {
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

  if (options.getBytesInUse) {
    area.getBytesInUse = async (keys) => fakeBytesInUse(store, keys);
  }
  if (options.getKeys) {
    area.getKeys = async () => [...store.keys()];
  }
  return area;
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
 *
 * `getBytesInUse` and `getKeys` default to ABSENT, matching a browser that
 * does not implement them on this area — see
 * {@link FakeStorageArea.getBytesInUse}.
 */
export function installFakeChrome(
  options: { getBytesInUse?: boolean; getKeys?: boolean } = {},
): FakeChromeHandles {
  const areaOptions = {
    getBytesInUse: options.getBytesInUse ?? false,
    getKeys: options.getKeys ?? false,
  };
  const session = createFakeStorageArea(areaOptions);
  const local = createFakeStorageArea(areaOptions);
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
