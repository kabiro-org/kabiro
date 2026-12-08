const DB_NAME = "kabiro-planning-cache";
const DB_VERSION = 1;
const STORE_NAME = "snapshots";
const MAX_STALE_EVICT = 256;

type StoredSnapshot = {
  readonly storageKey: string;
  readonly scope: string;
  readonly value: unknown;
};

export interface PlanningLocalCache {
  read<T>(key: string): Promise<T | undefined>;
  write<T>(key: string, value: T): Promise<void>;
  remove(key: string): Promise<void>;
  clearScope(): Promise<void>;
}

function openDatabase(factory: IDBFactory): Promise<IDBDatabase | null> {
  return new Promise((resolve) => {
    try {
      const request = factory.open(DB_NAME, DB_VERSION);
      request.onupgradeneeded = () => {
        if (!request.result.objectStoreNames.contains(STORE_NAME)) {
          request.result.createObjectStore(STORE_NAME, { keyPath: "storageKey" });
        }
      };
      request.onsuccess = () => {
        request.result.onversionchange = () => request.result.close();
        resolve(request.result);
      };
      request.onerror = () => resolve(null);
      request.onblocked = () => resolve(null);
    } catch {
      // Restricted or private browsing contexts can throw synchronously on open().
      resolve(null);
    }
  });
}

function sweepSnapshots(
  store: IDBObjectStore,
  shouldDelete: (record: Partial<StoredSnapshot> | undefined) => boolean,
  maxEntries: number,
) {
  const cursorReq = store.openCursor();
  let scanned = 0;
  cursorReq.onsuccess = () => {
    const cursor = cursorReq.result;
    if (!cursor || scanned >= maxEntries) return;
    scanned += 1;
    if (shouldDelete(cursor.value as Partial<StoredSnapshot> | undefined)) cursor.delete();
    cursor.continue();
  };
}

export function createPlanningLocalCache(
  identity: { userId: string; cacheScope: string; schemaVersion: string },
  factory?: IDBFactory | null,
): PlanningLocalCache {
  const idb =
    factory === undefined ? (typeof indexedDB !== "undefined" ? indexedDB : null) : factory;
  const scopeKey = JSON.stringify([identity.userId, identity.cacheScope, identity.schemaVersion]);
  const entryKey = (key: string) => `${scopeKey}\0${key}`;
  let dbPromise: Promise<IDBDatabase | null> | null = null;
  let prunedOtherScopes = false;

  const getDb = () => {
    if (!idb) return Promise.resolve(null);
    if (!dbPromise) dbPromise = openDatabase(idb);
    return dbPromise;
  };

  const runTx = async <T>(
    mode: IDBTransactionMode,
    fallback: T,
    work: (store: IDBObjectStore, tx: IDBTransaction, done: (value: T) => void) => void,
  ): Promise<T> => {
    const db = await getDb();
    if (!db) return fallback;
    return new Promise<T>((resolve) => {
      try {
        const tx = db.transaction(STORE_NAME, mode);
        tx.onerror = () => resolve(fallback);
        tx.onabort = () => resolve(fallback);
        work(tx.objectStore(STORE_NAME), tx, resolve);
      } catch {
        // Degrade silently on quota, closed-database, or private-mode transaction errors.
        resolve(fallback);
      }
    });
  };

  const withWrite = (work: (store: IDBObjectStore) => void) =>
    runTx<void>("readwrite", undefined, (store, tx, done) => {
      tx.oncomplete = () => done();
      work(store);
    });

  return {
    read: <T>(key: string) =>
      runTx<T | undefined>("readonly", undefined, (store, _tx, done) => {
        const req = store.get(entryKey(key));
        req.onsuccess = () => {
          const record = req.result as StoredSnapshot | undefined;
          done(record?.scope === scopeKey ? (record.value as T) : undefined);
        };
        req.onerror = () => done(undefined);
      }),
    write<T>(key: string, value: T): Promise<void> {
      const shouldPrune = !prunedOtherScopes;
      prunedOtherScopes = true;
      return withWrite((store) => {
        store.put({ storageKey: entryKey(key), scope: scopeKey, value } satisfies StoredSnapshot);
        if (shouldPrune) sweepSnapshots(store, (r) => r?.scope !== scopeKey, MAX_STALE_EVICT);
      });
    },
    remove: (key) => withWrite((store) => store.delete(entryKey(key))),
    clearScope: () =>
      withWrite((store) =>
        sweepSnapshots(store, (r) => r?.scope === scopeKey, Number.POSITIVE_INFINITY),
      ),
  };
}
