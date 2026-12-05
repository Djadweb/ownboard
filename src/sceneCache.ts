/**
 * Tiny IndexedDB cache of the last-seen scene per room, so reopening a
 * scene paints instantly from disk and then reconciles with the server.
 * Best-effort only: private-mode browsers may reject the database, in
 * which case the app simply starts empty and syncs as before.
 */

export type CachedViewport = { scrollX: number; scrollY: number; zoom: number };

export type CachedScene = {
  elements: any[];
  files: Record<string, any>;
  viewport: CachedViewport | null;
  savedAt: number;
};

const DB_NAME = "ownboard-cache";
const STORE_NAME = "scenes";
const MAX_CACHED_ROOMS = 6;

let dbPromise: Promise<IDBDatabase | null> | null = null;

function openDb(): Promise<IDBDatabase | null> {
  dbPromise ??= new Promise<IDBDatabase | null>((resolve) => {
    try {
      const request = indexedDB.open(DB_NAME, 1);
      request.onupgradeneeded = () => {
        request.result.createObjectStore(STORE_NAME);
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => resolve(null);
      request.onblocked = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
  return dbPromise;
}

function requestToPromise<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

export async function loadCachedScene(roomId: string): Promise<CachedScene | null> {
  try {
    const db = await openDb();
    if (!db) return null;
    const scene = await requestToPromise(
      db.transaction(STORE_NAME, "readonly").objectStore(STORE_NAME).get(roomId),
    );
    return scene ?? null;
  } catch {
    return null;
  }
}

export async function saveCachedScene(roomId: string, scene: CachedScene): Promise<void> {
  try {
    const db = await openDb();
    if (!db) return;
    const tx = db.transaction(STORE_NAME, "readwrite");
    tx.objectStore(STORE_NAME).put(scene, roomId);
    await new Promise<void>((resolve) => {
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
      tx.onabort = () => resolve();
    });
    // Trim to the most recently used rooms.
    const store = db.transaction(STORE_NAME, "readonly").objectStore(STORE_NAME);
    const entries = (await requestToPromise(store.getAll())) as CachedScene[];
    const keys = (await requestToPromise(store.getAllKeys())) as string[];
    const excess = entries
      .map((entry, index) => ({ key: keys[index], savedAt: entry.savedAt || 0 }))
      .sort((a, b) => a.savedAt - b.savedAt)
      .slice(0, Math.max(0, entries.length - MAX_CACHED_ROOMS));
    if (excess.length) {
      const writeTx = db.transaction(STORE_NAME, "readwrite");
      const writeStore = writeTx.objectStore(STORE_NAME);
      for (const { key } of excess) writeStore.delete(key);
      await new Promise<void>((resolve) => {
        writeTx.oncomplete = () => resolve();
        writeTx.onerror = () => resolve();
      });
    }
  } catch {
    // Cache is best-effort; ignore failures.
  }
}
