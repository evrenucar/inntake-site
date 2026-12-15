export const mounted = typeof location === 'undefined' ? null : new URL(location.href).searchParams.get('library');
export const namespace = mounted === null ? 'personal' : 'mount:' + mounted.toLowerCase();
export const restoreReviewKey = 'workspace-restored-v1';
const legacyKey = 'inntake-local-library-v1';
const dbVersion = 2;
let opening;
const changes = typeof window !== 'undefined' && 'BroadcastChannel' in window ? new BroadcastChannel('inntake:' + namespace) : null;
if (changes) changes.onmessage = event => {
  const edited = event.data === 'edit' || event.data === 'draft';
  if (edited || event.data === 'sync') window.dispatchEvent(new Event('inntake-metadata-saved'));
  if (event.data === 'sync' || event.data === 'checkpoint') window.dispatchEvent(new Event('inntake-other-tab-synced'));
  if (edited) window.dispatchEvent(new CustomEvent('inntake-local-edit', {detail: {draft: event.data === 'draft'}}));
  if (event.data === 'options') window.dispatchEvent(new Event('inntake-sync-options'));
  if (event.data === 'connection') window.dispatchEvent(new Event('inntake-connection-changed'));
  if (event.data === 'mounts') window.dispatchEvent(new Event('inntake-mounts-changed'));
};

export function notifyConnectionChange() { changes?.postMessage('connection'); }
export function notifySyncOptions() { changes?.postMessage('options'); }
export function notifyMountsChanged() { changes?.postMessage('mounts'); }

function hasStore(database, name) {
  return Boolean(database.objectStoreNames?.contains?.(name));
}

function hasNormalizedStores(database) {
  return hasStore(database, 'items') && hasStore(database, 'meta');
}

export function sameValue(a, b) {
  if (a === b) return true;
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a)) return a.length === b.length && a.every((v, i) => sameValue(v, b[i]));
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every(k => Object.hasOwn(b, k) && sameValue(a[k], b[k]));
}

function db() {
  if (!opening) {
    const pending = new Promise((resolve, reject) => {
      const req = indexedDB.open('inntake-viewer:' + namespace, dbVersion);
      req.onupgradeneeded = () => {
        const database = req.result;
        if (!hasStore(database, 'state')) database.createObjectStore('state');
        if (!hasStore(database, 'blobs')) database.createObjectStore('blobs');
        if (!hasStore(database, 'meta')) database.createObjectStore('meta');
        if (!hasStore(database, 'items')) {
          const items = database.createObjectStore('items', {keyPath: 'id'});
          items?.createIndex?.('by_updated', 'updatedAt');
          items?.createIndex?.('by_collection', 'collections', {multiEntry: true});
          items?.createIndex?.('by_trashed', 'trashed');
        }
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

// Reopen once on a close-pending handle; never replay an aborted transaction.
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
    return use(tx, database);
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
    if (blobs) for (const [key, value] of blobs) tx.objectStore('blobs').put(value, key);
    for (const [key, value] of entries) tx.objectStore(store).put(value, key);
    tx.oncomplete = resolve;
    tx.onabort = () => reject(tx.error || new Error('Browser storage could not save these changes.'));
  }));
}

export function listKeys(store) {
  return transaction(store, 'readonly', tx => new Promise((resolve, reject) => {
    const objectStore = tx.objectStore(store);
    if (typeof objectStore.getAllKeys !== 'function') { resolve([]); return; }
    const req = objectStore.getAllKeys();
    req.onsuccess = () => resolve(Array.isArray(req.result) ? req.result : []);
    req.onerror = () => reject(req.error);
  }));
}

export function pruneBlobs(keepIds) {
  const keep = new Set(keepIds || []);
  return transaction(['state', 'blobs'], 'readwrite', tx => new Promise((resolve, reject) => {
    const blobs = tx.objectStore('blobs');
    if (typeof blobs.getAllKeys !== 'function') { resolve({deleted: 0, kept: 0}); return; }
    // GitHub cleanup shares this store with folder recovery and Drive sync.
    // Queue checkpoint reads before the sweep in the same transaction.
    for (const key of ['sync:folder', 'sync:icloud-drive', 'sync:google-drive']) {
      const checkpoint = tx.objectStore('state').get(key);
      checkpoint.onsuccess = () => {
        for (const id of Object.values(checkpoint.result?.files || {})) keep.add(id);
      };
    }
    let deleted = 0, kept = 0;
    const req = blobs.getAllKeys();
    req.onsuccess = () => {
      for (const key of req.result || []) {
        if (keep.has(key)) kept++;
        else { blobs.delete(key); deleted++; }
      }
    };
    req.onerror = () => reject(req.error);
    tx.oncomplete = () => resolve({deleted, kept});
    tx.onabort = () => reject(tx.error || new Error('Could not prune unused blobs.'));
  }));
}

const thumbnailIndex = 'thumbnail-cache-index-v1';
const thumbnailKey = /^thumbnail:v1:[a-f0-9]{40}$/;
const thumbnailBudget = 32 * 1024 * 1024;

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

function extractMeta(data) {
  return {
    version: data.version ?? 1,
    collections: data.collections || [],
    settings: data.settings || {},
    revision: data.revision ?? 'legacy',
    settingsRevision: data.settingsRevision ?? null,
    itemOrder: (data.items || []).map(item => item.id),
  };
}

function assembleLibrary(meta, rows) {
  const byId = new Map(rows.map(item => [item.id, item]));
  const ordered = [];
  for (const id of meta.itemOrder || []) {
    const item = byId.get(id);
    if (item) { ordered.push(item); byId.delete(id); }
  }
  for (const item of byId.values()) ordered.push(item);
  return {
    version: meta.version ?? 1,
    collections: meta.collections || [],
    items: ordered,
    settings: meta.settings || {},
    revision: meta.revision ?? 'legacy',
    settingsRevision: meta.settingsRevision ?? null,
  };
}

async function readStoredLibrary() {
  const database = await db();
  if (!hasNormalizedStores(database)) {
    const saved = await readValue('state', 'library');
    return {normalized: false, legacy: saved ?? (mounted === null ? localStorage.getItem(legacyKey) : null), meta: null, items: null};
  }
  return transaction(['state', 'meta', 'items'], 'readonly', tx => new Promise((resolve, reject) => {
    let meta, items, legacy;
    let remaining = 3;
    const done = () => {
      if (--remaining !== 0) return;
      if (meta) resolve({normalized: true, legacy: null, meta, items: items || []});
      else resolve({normalized: true, legacy: legacy ?? (mounted === null ? localStorage.getItem(legacyKey) : null), meta: null, items: null});
    };
    const metaReq = tx.objectStore('meta').get('libraryMeta');
    metaReq.onsuccess = () => { meta = metaReq.result || null; done(); };
    metaReq.onerror = () => reject(metaReq.error);
    const itemsStore = tx.objectStore('items');
    if (typeof itemsStore.getAll === 'function') {
      const itemsReq = itemsStore.getAll();
      itemsReq.onsuccess = () => { items = itemsReq.result || []; done(); };
      itemsReq.onerror = () => reject(itemsReq.error);
    } else {
      items = [];
      done();
    }
    const legacyReq = tx.objectStore('state').get('library');
    legacyReq.onsuccess = () => { legacy = legacyReq.result ?? null; done(); };
    legacyReq.onerror = () => reject(legacyReq.error);
    tx.onabort = () => reject(tx.error || new Error('Browser storage could not read the saved library.'));
  }));
}

async function writeNormalized({more, blobs, nextMeta, metaChanged, changedItems, deletedIds, clearLegacy}) {
  const stores = ['state', 'meta', 'items', ...(blobs ? ['blobs'] : [])];
  return transaction(stores, 'readwrite', tx => new Promise((resolve, reject) => {
    if (blobs) for (const [key, value] of blobs) tx.objectStore('blobs').put(value, key);
    const stateStore = tx.objectStore('state');
    for (const [key, value] of more) stateStore.put(value, key);
    if (clearLegacy) stateStore.delete('library');
    if (metaChanged && nextMeta) tx.objectStore('meta').put(nextMeta, 'libraryMeta');
    const itemsStore = tx.objectStore('items');
    for (const id of deletedIds) itemsStore.delete(id);
    for (const item of changedItems) itemsStore.put(item);
    tx.oncomplete = resolve;
    tx.onabort = () => reject(tx.error || new Error('Browser storage could not save these changes.'));
  }));
}

export async function libraryView() {
  const view = {
    raw: null,
    data: null,
    hasData: false,
    revisionToken: null,
    normalized: false,
    migratingLegacy: false,
    savedMeta: null,
    savedItems: new Map(),
    changed: false,
    archiveIndex: () => readValue('state', 'assets'),
    getBlob: id => readValue('blobs', id),
    markRestored() { this.restoreId = crypto.randomUUID(); },
    stageArchive(index, blobs) { this.archive = {index, blobs}; },
    hasSnapshot() { return this.hasData; },
    getLibrary() {
      if (!this.hasData) return null;
      if (!this.data && this.raw !== null) this.data = JSON.parse(this.raw);
      return this.data ? structuredClone(this.data) : null;
    },
    setLibrary(value) {
      this.data = value === null ? null : structuredClone(value);
      this.raw = null;
      this.hasData = value !== null;
      this.revisionToken = this.data?.revision || crypto.randomUUID();
      this.changed = true;
    },
    async refresh() {
      this.archive = null;
      this.restoreId = null;
      const loaded = await readStoredLibrary();
      this.normalized = loaded.normalized;
      if (loaded.normalized && loaded.meta) {
        const assembled = assembleLibrary(loaded.meta, loaded.items);
        this.data = assembled;
        this.raw = null;
        this.hasData = true;
        this.revisionToken = assembled.revision || null;
        this.migratingLegacy = false;
        this.savedMeta = loaded.meta;
        this.savedItems = new Map(loaded.items.map(item => [item.id, item]));
      } else {
        this.raw = loaded.legacy;
        this.data = null;
        this.hasData = loaded.legacy !== null;
        this.revisionToken = loaded.legacy;
        this.migratingLegacy = loaded.normalized && loaded.legacy !== null;
        this.savedMeta = null;
        this.savedItems = new Map();
      }
      this.changed = false;
    },
    getItem() {
      if (!this.hasData) return null;
      if (this.raw === null && this.data) this.raw = JSON.stringify(this.data);
      return this.raw;
    },
    setItem(key, value) {
      this.raw = value;
      this.data = value === null ? null : JSON.parse(value);
      this.hasData = value !== null;
      this.revisionToken = this.data?.revision ?? value;
      this.changed = true;
    },
    async flush(more = [], syncWrite = false, {draft = false, assetsChanged = false} = {}) {
      if (this.changed && !syncWrite) more = [...more, ['syncDirty', true]];
      if (this.restoreId) more = [...more, [restoreReviewKey, this.restoreId]];
      if (this.archive) more = [...more, ['assets', this.archive.index]];
      if (this.changed || more.length) {
        if (this.normalized && this.hasData) {
          const current = this.data || (this.raw !== null ? JSON.parse(this.raw) : null);
          const nextMeta = extractMeta(current);
          const nextItems = new Map((current.items || []).map(item => [item.id, item]));
          const changedItems = [];
          const deletedIds = [];
          for (const [id, item] of nextItems) {
            const prev = this.savedItems.get(id);
            if (!prev || !sameValue(prev, item)) changedItems.push(item);
          }
          for (const id of this.savedItems.keys()) {
            if (!nextItems.has(id)) deletedIds.push(id);
          }
          const metaChanged = !this.savedMeta || !sameValue(this.savedMeta, nextMeta);
          await writeNormalized({
            more,
            blobs: this.archive?.blobs,
            nextMeta,
            metaChanged,
            changedItems,
            deletedIds,
            clearLegacy: this.migratingLegacy,
          });
          this.savedMeta = nextMeta;
          this.savedItems = nextItems;
          this.migratingLegacy = false;
        } else {
          const serialized = this.hasData ? this.getItem() : null;
          await writeValues('state', [...more, ['library', serialized]], this.archive?.blobs);
        }
      }
      this.archive = null;
      this.restoreId = null;
      if (syncWrite) {
        if (this.changed || assetsChanged) changes?.postMessage('sync');
        else if (more.some(([key]) => key === 'sync')) changes?.postMessage('checkpoint');
      } else if (this.changed) {
        changes?.postMessage(draft ? 'draft' : 'edit');
        window.dispatchEvent(new CustomEvent('inntake-local-edit', {detail: {draft}}));
      }
      this.changed = false;
    },
  };
  await view.refresh();
  return view;
}

export function exclusive(fn) {
  if (!globalThis.navigator?.locks) throw new Error('Open this library in a current browser over HTTPS to save changes.');
  return navigator.locks.request('inntake-library:' + namespace, fn);
}
