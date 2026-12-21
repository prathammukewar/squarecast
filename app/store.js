// Everything the app keeps lives in IndexedDB on the phone: finished and
// unfinished games, optional test recordings, and settings.

const DB = 'squarecast';
const VERSION = 2;

let dbPromise = null;

function open() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB, VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains('games')) db.createObjectStore('games', { keyPath: 'id' });
      if (!db.objectStoreNames.contains('recordings')) db.createObjectStore('recordings', { keyPath: 'id' });
      if (!db.objectStoreNames.contains('settings')) db.createObjectStore('settings');
      if (!db.objectStoreNames.contains('chunks')) db.createObjectStore('chunks');
    };
    req.onsuccess = () => {
      // Another tab with a newer version needs this one out of the way.
      req.result.onversionchange = () => {
        req.result.close();
        dbPromise = null;
      };
      resolve(req.result);
    };
    req.onerror = () => reject(req.error);
  });
  return dbPromise;
}

async function tx(store, mode, fn) {
  const db = await open();
  return new Promise((resolve, reject) => {
    const t = db.transaction(store, mode);
    const result = fn(t.objectStore(store));
    t.oncomplete = () => resolve(result && 'result' in result ? result.result : result);
    t.onerror = () => reject(t.error);
    t.onabort = () => reject(t.error);
  });
}

export const games = {
  put: (game) => tx('games', 'readwrite', (s) => s.put(game)),
  get: (id) => tx('games', 'readonly', (s) => s.get(id)),
  all: () => tx('games', 'readonly', (s) => s.getAll()),
  remove: (id) => tx('games', 'readwrite', (s) => s.delete(id)),
};

// A test recording is one entry with its details, plus the video in
// pieces, each saved as it is recorded. Keys of pieces are [game id, n].
const piecesOf = (id) => IDBKeyRange.bound([id, 0], [id, Infinity]);
export const recordings = {
  put: (rec) => tx('recordings', 'readwrite', (s) => s.put(rec)),
  get: (id) => tx('recordings', 'readonly', (s) => s.get(id)),
  addChunk: (id, n, chunk) => tx('chunks', 'readwrite', (s) => s.put(chunk, [id, n])),
  chunks: (id) => tx('chunks', 'readonly', (s) => s.getAll(piecesOf(id))),
  remove: async (id) => {
    await tx('recordings', 'readwrite', (s) => s.delete(id));
    await tx('chunks', 'readwrite', (s) => s.delete(piecesOf(id)));
  },
};

export const settings = {
  get: (key, fallback) => tx('settings', 'readonly', (s) => s.get(key)).then((v) => (v === undefined ? fallback : v)),
  set: (key, value) => tx('settings', 'readwrite', (s) => s.put(value, key)),
};

// Ask the browser not to clear our data when space runs low.
export async function persist() {
  try {
    if (navigator.storage && navigator.storage.persist) return await navigator.storage.persist();
  } catch {
    // Not supported; nothing to do.
  }
  return false;
}
