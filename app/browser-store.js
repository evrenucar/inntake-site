// Each mounted repository has its own records, Git blobs and sync history.
export const mounted = typeof location === 'undefined' ? null : new URL(location.href).searchParams.get('library');
export const namespace = mounted === null ? 'personal' : 'mount:' + mounted.toLowerCase();
export const restoreReviewKey = 'workspace-restored-v1';
const legacyKey = 'inntake-local-library-v1';
let opening;
const changes = typeof window !== 'undefined' && 'BroadcastChannel' in window ? new BroadcastChannel('inntake:' + namespace) : null;
if (changes) changes.onmessage = event => {
  window.dispatchEvent(new Event('inntake-metadata-saved'));
  if (event.data === 'sync') window.dispatchEvent(new Event('inntake-other-tab-synced'));
  if (event.data === 'edit') window.dispatchEvent(new Event('inntake-local-edit'));
  if (event.data === 'options') window.dispatchEvent(new Event('inntake-sync-options'));
  if (event.data === 'connection') window.dispatchEvent(new Event('inntake-connection-changed'));
  if (event.data === 'mounts') window.dispatchEvent(new Event('inntake-mounts-changed'));
};

export function notifyConnectionChange() { changes?.postMessage('connection'); }
export function notifySyncOptions() { changes?.postMessage('options'); }
export function notifyMountsChanged() { changes?.postMessage('mounts'); }

function db() {
  if (!opening) {
    const pending = new Promise((resolve, reject) => {
      const req = indexedDB.open('inntake-viewer:' + namespace, 1);
      req.onupgradeneeded = () => {
        req.result.createObjectStore('state');
        req.result.createObjectStore('blobs');
      };
      req.onsuccess = () => {
        const database = req.result;
        const forget = () => { if (opening === pending) opening = null; };
        database.onclose = forget;
        database.onversionchange = () => { forget(); database.close(); };
        resolve(database);
      };
      req.onerror = () => reject(req.error);
    });
    opening = pending;
    pending.catch(() => { if (opening === pending) opening = null; });
  }
  return opening;
}

// A close-pending handle can throw before a transaction exists. Reopen once at
// that boundary only; an aborted/possibly committed transaction is never replayed.
async function transaction(stores, mode, use) {
  for (let attempt = 0; ; attempt++) {
    const pending = db(), database = await pending;
    let tx;
    try { tx = database.transaction(stores, mode); }
    catch (error) {
      if (attempt || error.name !== 'InvalidStateError') throw error;
      if (opening === pending) opening = null;
      database.close();
      continue;
    }
    // Queue requests in the same continuation as transaction creation (Safari).
    return use(tx);
  }
}

export function readValue(store, key) {
  return transaction(store, 'readonly', tx => new Promise((resolve, reject) => {
    const req = tx.objectStore(store).get(key);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  }));
}

export function readValues(store, keys) {
  const unique = [...new Set(keys)];
  if (!unique.length) return Promise.resolve(new Map());
  return transaction(store, 'readonly', tx => new Promise((resolve, reject) => {
    const objectStore = tx.objectStore(store);
    const results = new Map();
    let remaining = unique.length;
    for (const key of unique) {
      const req = objectStore.get(key);
      req.onsuccess = () => {
        results.set(key, req.result);
        if (--remaining === 0) resolve(results);
      };
      req.onerror = () => reject(req.error);
    }
    tx.onabort = () => reject(tx.error || new Error('Browser storage could not read these values.'));
  }));
}

export function writeValues(store, entries, blobs) {
  return transaction(blobs ? [store, 'blobs'] : store, 'readwrite', tx => new Promise((resolve, reject) => {
    if (blobs) for (const [key,value] of blobs) tx.objectStore('blobs').put(value,key);
    for (const [key, value] of entries) tx.objectStore(store).put(value, key);
    tx.oncomplete = resolve;
    tx.onabort = () => reject(tx.error || new Error('Browser storage could not save these changes.'));
  }));
}

const thumbnailIndex = 'thumbnail-cache-index-v1';
const thumbnailKey = /^thumbnail:v1:[a-f0-9]{40}$/;
const thumbnailBudget = 32 * 1024 * 1024;

// Derived previews are disposable. Keep their LRU completely separate from
// canonical records/blobs, and update the index and evictions atomically.
async function updateThumbnail(key, record) {
  if (!thumbnailKey.test(key)) throw Error('Invalid thumbnail cache key.');
  return transaction('state', 'readwrite', tx => new Promise((resolve, reject) => {
    const state = tx.objectStore('state');
    const request = state.get(thumbnailIndex);
    request.onsuccess = () => {
      const index = {...request.result}, now = Date.now();
      if (record) {
        if (!(record.bytes instanceof Uint8Array) || record.bytes.byteLength > thumbnailBudget) return;
        state.put(record, key);
        index[key] = {size: record.bytes.byteLength, used: now};
      } else if (index[key] && now - index[key].used >= 60000) index[key] = {...index[key], used: now};
      else return;
      const entries = Object.entries(index).filter(([name]) => thumbnailKey.test(name)).sort((a, b) => b[1].used - a[1].used);
      let size = 0;
      for (let i = 0; i < entries.length; i++) {
        const [name, metadata] = entries[i];
        size += metadata.size;
        if (i >= 128 || size > thumbnailBudget) { state.delete(name); delete index[name]; }
      }
      state.put(index, thumbnailIndex);
    };
    tx.oncomplete = resolve;
    tx.onabort = () => reject(tx.error || Error('Could not save thumbnail cache.'));
  }));
}

export async function readThumbnail(key) {
  if (!thumbnailKey.test(key)) return null;
  const record = await readValue('state', key);
  if (record) void updateThumbnail(key).catch(() => {});
  return record;
}
export const writeThumbnail = (key, record) => updateThumbnail(key, record);

export async function libraryView() {
  const view = {
    raw: null, changed: false,
    archiveIndex: () => readValue('state','assets'),
    getBlob: id => readValue('blobs', id),
    markRestored() { this.restoreId = crypto.randomUUID(); },
    stageArchive(index, blobs) { this.archive = {index, blobs}; },
    async refresh() {
      this.archive = null;
      this.restoreId = null;
      const saved = await readValue('state', 'library');
      this.raw = saved ?? (mounted === null ? localStorage.getItem(legacyKey) : null);
      this.changed = false;
    },
    getItem() { return this.raw; },
    setItem(key, value) { this.raw = value; this.changed = true; },
    async flush(more = [], syncWrite = false) {
      if (this.changed && !syncWrite) more = [...more, ['syncDirty', true]];
      if (this.restoreId) more = [...more, [restoreReviewKey, this.restoreId]];
      if (this.archive) more = [...more, ['assets',this.archive.index]];
      if (this.changed || more.length) await writeValues('state', [...more, ['library', this.raw]],this.archive?.blobs);
      this.archive=null;
      this.restoreId=null;
      if (this.changed) {
        changes?.postMessage(syncWrite ? 'sync' : 'edit');
        if (!syncWrite) window.dispatchEvent(new Event('inntake-local-edit'));
      }
      this.changed = false;
    }
  };
  await view.refresh();
  return view;
}

export function exclusive(fn) {
  if (!globalThis.navigator?.locks) throw new Error('Open this library in a current browser over HTTPS to save changes.');
  return navigator.locks.request('inntake-library:' + namespace, fn);
}
