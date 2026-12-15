import {decodeWorkspace, encodeWorkspace} from '../github/github-codec.js';
import {cachedCollectionBase, mergeLibraries} from '../github/github-sync.js';
import {autoSync} from '../github/github-schedule.js';
import {renderSyncConflict} from '../github/sync-conflicts.js';
import {exclusive, libraryView, namespace, readValue, readValues, writeValues} from './browser-store.js';
import {gitBlobId} from './library-archive.js';
import {load, normalizeLibrary, save} from './library-schema.js';
import {INDEX_PATH, buildCatalogIndex, catalogDigests, isLibraryDataPath, isMetadataPath, isSourcePath, sha256Hex, validateSyncAdapter} from './sync-adapter.js';
import {createBrowserFolderDriver, createFolderSyncAdapter, createNativeFolderDriver} from './folder-sync-adapter.js';
import {googleConfig} from '../sharing/drive-share.js';
import {DRIVE_SCOPE, createGoogleDriveAdapter} from './google-drive-adapter.js';

const defaultStore = {exclusive, libraryView, readValue, readValues, writeValues};
const folderIssue = message => Object.assign(new Error(message), {name: 'FolderReviewError'});
const showTime = iso => {
  if (!iso) return '';
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? '' : date.toLocaleString(undefined, {dateStyle: 'short', timeStyle: 'short'});
};

async function encryptSecret(secret) {
  const key = await crypto.subtle.generateKey({name: 'AES-GCM', length: 256}, false, ['encrypt', 'decrypt']);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = await crypto.subtle.encrypt({name: 'AES-GCM', iv}, key, new TextEncoder().encode(secret));
  return {key, iv, ciphertext};
}

async function decryptSecret(record) {
  if (!record?.key || !record.iv || !record.ciphertext) return '';
  const plain = await crypto.subtle.decrypt({name: 'AES-GCM', iv: record.iv}, record.key, record.ciphertext);
  return new TextDecoder().decode(plain);
}

// Serialize network work across tabs without holding the library's edit lock.
export async function runAdapterSync(options = {}) {
  const locks = globalThis.navigator?.locks;
  if (!locks || (options.store && options.store !== defaultStore)) return syncOnce(options);
  return locks.request('inntake-sync:' + namespace + ':' + options.providerKey, () => syncOnce(options));
}

async function syncOnce({
  adapter,
  providerKey,
  store = defaultStore,
  report = () => {},
  resolutions = {},
  restoreKey = null,
  writeIndex = true,
  fromEdit = false,
} = {}) {
  validateSyncAdapter(adapter);
  const stateKey = 'sync:' + providerKey;
  const saved = await store.readValue('state', stateKey);
  const destination = await adapter.getDestination?.();
  // Missing files only represent deletions within the same destination.
  // Start fresh for old checkpoints that predate destination tracking.
  const sameDestination = destination?.isSameEntry
    ? Boolean(saved?.destination?.isSameEntry) && await destination.isSameEntry(saved.destination)
    : destination === saved?.destination;
  const prior = sameDestination && saved?.provider === adapter.kind ? saved : null;
  // Automatic edits fan out to all visible tabs. Under the provider lock,
  // skip a second pull for the same revision and destination. Manual refresh,
  // watcher events and regular polls still look for remote changes.
  if (fromEdit && prior?.localRevision && Date.now() - Date.parse(prior.timestamp) < 12000) {
    const meta = await store.readValue('meta', 'libraryMeta');
    if (meta?.revision === prior.localRevision) {
      return {changed: 0, remoteChanged: false, items: meta.itemOrder.length, timestamp: prior.timestamp, cursor: prior.cursor};
    }
  }
  const cachedFiles = new Map();
  let cacheComplete = true;
  if (prior?.files) {
    // All cached Markdown and settings can share one IndexedDB transaction.
    const cache = await store.readValues?.('blobs', Object.values(prior.files));
    for (const [path, sha] of Object.entries(prior.files)) {
      const bytes = cache ? cache.get(sha) : await store.readValue('blobs', sha);
      if (bytes instanceof Uint8Array) cachedFiles.set(path, bytes);
      else cacheComplete = false;
    }
  }

  report('Checking for changes…');
  const pulled = await adapter.pullChanges({cursor: cacheComplete ? prior?.cursor ?? null : null, includeBlobs: false});
  const isFolder = adapter.kind === 'folder' || adapter.kind === 'icloud-drive';
  const missing = new Set();
  const remoteFiles = pulled.fullSnapshot || !cacheComplete ? new Map() : new Map(cachedFiles);
  let remoteChanged = false;
  for (const path of pulled.deletedPaths || []) {
    if (remoteFiles.delete(path) && !isFolder) remoteChanged = true;
  }
  for (const [path, bytes] of pulled.files || []) {
    if (isLibraryDataPath(path)) {
      const cached = cachedFiles.get(path);
      if (cached && cached.length === bytes.length && cached.every((byte, i) => byte === bytes[i])) {
        remoteFiles.set(path, cached);
      } else {
        remoteFiles.set(path, bytes);
        remoteChanged = true;
      }
    }
  }
  for (const path of Object.keys(prior?.files || {})) {
    if (remoteFiles.has(path)) continue;
    if (!isFolder) { remoteChanged = true; continue; }
    // A move, a cloud placeholder or a partially downloaded folder can look
    // exactly like a deletion. Merge against the last synced copy for review.
    const cached = cachedFiles.get(path);
    if (!cached) throw folderIssue(`Missing ${path}. Put it back or choose a new empty folder to sync your browser library.`);
    remoteFiles.set(path, cached);
    missing.add(path);
  }

  const hasRemoteMetadata = [...remoteFiles.keys()].some(isMetadataPath);
  if (prior?.files?.['collections.json'] && !remoteFiles.has('collections.json')) {
    throw Error('The saved library folder is missing collections.json. Check the folder or disconnect and choose a new one. Local items are safe.');
  }
  let decodedRemote, remoteLibrary;
  try {
    decodedRemote = hasRemoteMetadata
      ? decodeWorkspace(remoteFiles)
      : {version: 1, collections: [], settings: {version: 1, parents: {}, icons: {}, appearance: {}, pinned: [], order: []}, items: []};
    remoteLibrary = normalizeLibrary(decodedRemote);
  } catch (error) {
    if (!isFolder) throw error;
    const file = error.entryPath || (error instanceof SyntaxError ? 'collections.json' : 'the folder');
    const detail = error instanceof SyntaxError ? 'Invalid JSON.' : error.message;
    throw folderIssue(`Could not read ${file}. ${detail} Fix the file and sync again.`);
  }

  const {view, localAssets} = await store.exclusive(async () => ({
    view: await store.libraryView(),
    localAssets: (await store.readValue('state', 'assets')) || {},
  }));
  const local = load(view);
  const merged = await mergeLibraries(local, remoteLibrary, prior?.hashes || {}, resolutions, {baseRow: cachedCollectionBase(cachedFiles)});
  if (merged.conflicts) return {conflicts: merged.conflicts};

  const changes = encodeWorkspace(merged.library, remoteFiles, decodedRemote);
  const mergedIds = new Set(merged.library.items.map(item => item.id));
  const deletions = [];
  for (const path of remoteFiles.keys()) {
    const match = /^entries\/([0-9a-f-]{36})\.md$/.exec(path);
    if (match && !mergedIds.has(match[1])) {
      if (missing.delete(path)) remoteFiles.delete(path);
      else deletions.push(path);
    }
  }
  for (const path of missing) if (!changes.has(path)) changes.set(path, remoteFiles.get(path));

  const uploadedSources = {...(prior?.uploadedSources || {})};
  for (const path of pulled.deletedPaths || []) delete uploadedSources[path];
  const localPaths = {...(localAssets.paths || {}), ...(localAssets.pending || {})};
  const downloadedAssets = new Map();
  const nextAssetPaths = {};
  const seenSources = new Set();

  // Upload new/changed local attachments referenced by items, and hydrate missing remote ones.
  for (const item of merged.library.items) {
    for (const path of item.sourcePaths || []) {
      if (!isSourcePath(path) || seenSources.has(path)) continue;
      seenSources.add(path);
      const localSha = localPaths[path];
      if (isFolder && pulled.currentPaths) {
        if (!pulled.currentPaths.has(path)) {
          if (!localSha) throw folderIssue(`Missing attachment ${path}. Put it back in the folder and sync again.`);
          if (prior?.uploadedSources?.[path]) missing.add(path);
          delete uploadedSources[path];
        } else if (localSha && pulled.changedSources?.has(path)) {
          // Attachments are immutable. A changed timestamp alone is harmless.
          const bytes = await adapter.readBlob(path);
          if (!bytes) throw folderIssue(`Could not read ${path}. Check the folder and sync again.`);
          const remoteSha = await gitBlobId(bytes);
          if (remoteSha !== localSha && remoteSha !== prior?.uploadedSources?.[path]) {
            throw folderIssue(`The folder has a different copy of ${path}. Keep a copy of that file, then restore the original or choose a new empty folder. Both versions are still intact.`);
          }
          uploadedSources[path] = remoteSha;
        }
      }
      if (localSha && uploadedSources[path] !== localSha) {
        const bytes = await store.readValue('blobs', localSha);
        if (!(bytes instanceof Uint8Array)) {
          if (isFolder) throw folderIssue(`The browser is missing ${path}. Recover it from a backup before syncing.`);
          throw new Error('Missing local attachment: ' + path);
        }
        changes.set(path, bytes);
        uploadedSources[path] = localSha;
      } else if (!localSha) {
        const remoteBytes = await adapter.readBlob(path);
        if (!(remoteBytes instanceof Uint8Array)) throw new Error('Missing remote attachment: ' + path);
        const sha = await gitBlobId(remoteBytes);
        downloadedAssets.set(sha, remoteBytes);
        nextAssetPaths[path] = sha;
        uploadedSources[path] = sha;
        remoteChanged = true;
      }
    }
  }

  if (missing.size) {
    // A restore click applies only to the exact library and folder we showed.
    const paths = [...missing].sort();
    const key = await sha256Hex(JSON.stringify([prior.timestamp, pulled.cursor, local.revision, paths]));
    if (key !== restoreKey) {
      const titles = new Map(local.items.map(item => ['entries/' + item.id + '.md', item.title]));
      return {folderReview: {key, paths, examples: paths.slice(0, 3).map(path => titles.get(path) || path.split('/').at(-1))}};
    }
  }

  let cursor = pulled.cursor ?? prior?.cursor ?? null;
  const pushedCount = changes.size + deletions.length;
  for (const [path, bytes] of changes) {
    if (isMetadataPath(path)) remoteFiles.set(path, bytes);
  }
  for (const path of deletions) remoteFiles.delete(path);
  const entryDigests = await catalogDigests(remoteFiles, cachedFiles, prior?.entryDigests, pushedCount && writeIndex);
  if (pushedCount) {
    report('Saving changes…');
    const pushPayload = new Map(changes);
    if (writeIndex) {
      pushPayload.set(INDEX_PATH, buildCatalogIndex(merged.library, entryDigests));
    }
    const pushed = await adapter.pushChanges({changes: pushPayload, deletions, expectedCursor: cursor});
    if (pushed?.cursor !== undefined) cursor = pushed.cursor;
  }

  const persistedFiles = {};
  const blobsToStore = new Map(downloadedAssets);
  for (const [path, bytes] of remoteFiles) {
    if (!isMetadataPath(path)) continue;
    const sha = cachedFiles.get(path) === bytes ? prior.files[path] : await gitBlobId(bytes);
    persistedFiles[path] = sha;
    if (!cachedFiles.has(path) || prior.files[path] !== sha) blobsToStore.set(sha, bytes);
  }

  const timestamp = new Date().toISOString();
  const nextState = {
    provider: adapter.kind,
    destination,
    cursor,
    hashes: merged.hashes,
    entryDigests,
    files: persistedFiles,
    uploadedSources,
    timestamp,
  };

  let pending = false;
  await store.exclusive(async () => {
    await view.refresh();
    pending = load(view).revision !== local.revision;
    // A completed upload is still a valid base for the next local edit.
    // Never install downloaded rows over changes that arrived in flight.
    if (pending && remoteChanged) {
      throw new Error('The library changed during sync. Your edits are saved. Sync again to include them.');
    }
    const extraState = [[stateKey, nextState]];
    if (remoteChanged) {
      save(view, merged.library, true);
      // GitHub has its own checkpoint. A folder/Drive sync cannot clear it.
      extraState.push(['syncDirty', true]);
    }
    nextState.localRevision = remoteChanged ? merged.library.revision : local.revision;
    if (blobsToStore.size) {
      const current = (await store.readValue('state', 'assets')) || {};
      view.stageArchive({
        ...current,
        head: crypto.randomUUID(),
        paths: {...current.paths, ...nextAssetPaths},
        pending: {...current.pending, ...nextAssetPaths},
      }, blobsToStore);
    }
    await view.flush(extraState, true);
  });

  if (remoteChanged && typeof window !== 'undefined') {
    window.dispatchEvent(new Event('inntake-library-imported'));
  }

  return {
    changed: pushedCount,
    pending,
    remoteChanged,
    items: merged.library.items.length,
    timestamp,
    cursor,
  };
}

function setBadge(el, label, tone = '') {
  if (!el) return;
  el.hidden = !label;
  el.textContent = label;
  el.dataset.tone = tone;
}

export function initSyncProvidersUI({doc = globalThis.document, win = globalThis.window, store = defaultStore} = {}) {
  if (!doc || !win) return null;
  const folderPanel = doc.querySelector('#folder-sync-panel');
  const drivePanel = doc.querySelector('#gdrive-sync-panel');
  if (!folderPanel && !drivePanel) return null;

  const folderController = folderPanel ? mountFolderSync({panel: folderPanel, doc, win, store}) : null;
  const driveController = drivePanel ? mountGoogleDriveSync({panel: drivePanel, doc, win, store}) : null;
  return {folder: folderController, googleDrive: driveController};
}

function providerStatus(win, provider) {
  return state => win.dispatchEvent(new CustomEvent('inntake-provider-state', {detail: {provider, state}}));
}

function mountFolderSync({panel, doc, win, store}) {
  panel.hidden = false;
  const signal = providerStatus(win, 'folder');
  const badge = panel.querySelector('[data-role="folder-badge"]');
  const identity = panel.querySelector('[data-role="folder-identity"]');
  const chooseBtn = panel.querySelector('#folder-sync-choose');
  const icloudBtn = panel.querySelector('#icloud-sync-connect');
  const reconnectBtn = panel.querySelector('#folder-sync-reconnect');
  const restoreBtn = panel.querySelector('#folder-sync-restore');
  const syncBtn = panel.querySelector('#folder-sync-now');
  const disconnectBtn = panel.querySelector('#folder-sync-disconnect');
  const autoBox = panel.querySelector('[name="folderAutomatic"]');
  const autoRow = autoBox?.closest('label');
  const statusEl = panel.querySelector('[data-role="folder-status"]');
  const conflictsEl = panel.querySelector('[data-role="folder-conflicts"]');
  const unsupportedEl = panel.querySelector('[data-role="folder-unsupported"]');
  const folderHelp = panel.querySelector('[data-role="folder-help"]');
  const permissionHint = panel.querySelector('#folder-access-hint');
  const description = panel.querySelector('[data-role="folder-description"]');

  const nativeBridge = win.__INNTAKE_NATIVE_FS__ || null;
  const hasPicker = typeof win.showDirectoryPicker === 'function';
  let handle = null, nativeConfig = null, adapter = null, unwatch = null;
  let busy = false, lastTimestamp = '', resolutions = Object.create(null), needsPermission = false;
  let review = null, paused = false;

  const report = msg => { if (statusEl) statusEl.textContent = msg; };

  function render() {
    const connected = Boolean(handle || nativeConfig);
    if (unsupportedEl) unsupportedEl.hidden = hasPicker || Boolean(nativeBridge);
    if (folderHelp) folderHelp.hidden = connected || !(hasPicker || nativeBridge);
    if (permissionHint) permissionHint.hidden = !needsPermission && (!hasPicker || connected);
    if (description && !hasPicker && !nativeBridge) description.textContent = 'Requires desktop Chrome or Edge';
    if (chooseBtn) {
      chooseBtn.hidden = !hasPicker;
      chooseBtn.disabled = busy;
      chooseBtn.textContent = handle ? 'Change folder' : 'Choose folder';
    }
    if (icloudBtn) {
      icloudBtn.hidden = !nativeBridge;
      icloudBtn.disabled = busy;
      icloudBtn.textContent = nativeConfig ? 'Reconnect iCloud Drive' : 'Connect iCloud Drive';
    }
    if (reconnectBtn) {
      reconnectBtn.hidden = !needsPermission;
      reconnectBtn.disabled = busy;
    }
    if (syncBtn) {
      syncBtn.hidden = !connected || needsPermission;
      syncBtn.disabled = busy;
      syncBtn.textContent = review ? 'Check again' : 'Sync now';
    }
    if (restoreBtn) {
      restoreBtn.hidden = !connected || needsPermission || !review;
      restoreBtn.disabled = busy;
      restoreBtn.textContent = review?.paths.length === 1 ? 'Restore missing file' : 'Restore missing files';
    }
    if (disconnectBtn) {
      disconnectBtn.hidden = !connected;
      disconnectBtn.disabled = busy;
    }
    if (autoRow) autoRow.hidden = !connected;
    if (autoBox) autoBox.disabled = busy;
    if (identity) {
      if (nativeConfig) identity.textContent = `iCloud Drive · ${nativeConfig.label || nativeConfig.rootPath}`;
      else if (handle) identity.textContent = `Folder · ${handle.name}`;
      else identity.textContent = '';
      identity.hidden = !connected;
    }
    if (!connected) setBadge(badge, '');
    else if (busy) setBadge(badge, 'Syncing…', 'busy');
    else if (needsPermission) setBadge(badge, 'Permission needed', 'warn');
    else if (conflictsEl?.childElementCount) setBadge(badge, 'Review conflicts', 'warn');
    else if (paused) setBadge(badge, review ? 'Review files' : 'Sync paused', 'warn');
    else if (!autoBox?.checked) setBadge(badge, 'Manual', 'ok');
    else setBadge(badge, 'Connected', 'ok');
  }

  function buildAdapter() {
    unwatch?.();
    unwatch = null;
    if (nativeBridge && nativeConfig) {
      adapter = createFolderSyncAdapter({driver: createNativeFolderDriver(nativeBridge, nativeConfig)});
      unwatch = adapter.watch(() => { if (autoBox?.checked) scheduler.schedule(600); });
    } else if (handle && !needsPermission) {
      adapter = createFolderSyncAdapter({driver: createBrowserFolderDriver(handle)});
    } else {
      adapter = null;
    }
  }

  async function ensurePermission(interactive = false) {
    const target = handle;
    if (!target || typeof target.queryPermission !== 'function') return true;
    const options = {mode: 'readwrite'};
    let permission;
    try {
      // Reconnect runs in the click's user activation. Background checks must
      // never raise a permission prompt or switch to a different directory.
      if (interactive && needsPermission) permission = await target.requestPermission(options);
      else {
        permission = await target.queryPermission(options);
        if (interactive && permission !== 'granted' && target === handle) {
          permission = await target.requestPermission(options);
        }
      }
    } catch { permission = 'denied'; }
    if (handle !== target) return false;
    needsPermission = permission !== 'granted';
    return !needsPermission;
  }

  function pauseForReview(message, state = 'attention') {
    paused = true;
    scheduler.pause();
    signal(state);
    report(message);
    return {pause: true};
  }

  function resetFolderState() {
    scheduler.stop();
    review = null;
    paused = false;
    lastTimestamp = '';
    resolutions = Object.create(null);
    conflictsEl?.replaceChildren();
  }

  async function perform(manual = false, restoreKey = null, fromEdit = false) {
    if (busy || (!handle && !nativeConfig) || (!manual && paused)) return;
    busy = true;
    render();
    try {
      if (handle && !(await ensurePermission(manual))) {
        return pauseForReview(manual
          ? 'Access was not granted. Reconnect folder or check file editing in your browser’s site settings.'
          : 'Folder remembered. Choose Reconnect folder to resume sync.', 'permission');
      }
      if (!adapter) buildAdapter();
      if (!adapter) return;
      if (manual) signal('syncing');
      const result = await runAdapterSync({
        adapter,
        fromEdit,
        providerKey: nativeConfig ? 'icloud-drive' : 'folder',
        store,
        report,
        resolutions,
        restoreKey,
      });
      conflictsEl?.replaceChildren();
      review = result.folderReview || null;
      if (review) {
        const count = review.paths.length;
        const examples = review.examples.join(', ') + (count > review.examples.length ? '…' : '');
        return pauseForReview(`${count} ${count === 1 ? 'file is' : 'files are'} missing from the folder (${examples}). Sync paused. Wait for the files to return and check again, or restore them from this browser.`);
      }
      if (result.conflicts) {
        resolutions = Object.create(null);
        for (const conflict of result.conflicts) {
          conflictsEl?.append(renderSyncConflict(conflict, {
            remoteLabel: nativeConfig ? 'iCloud Drive' : 'the folder',
            onChange: side => { resolutions[conflict.key] = {pair: conflict.pair, side}; },
          }));
        }
        return pauseForReview('Some edits overlap. Choose what to keep, then Sync now.', 'conflict');
      }
      paused = false;
      resolutions = Object.create(null);
      lastTimestamp = result.timestamp;
      if (manual && autoBox?.checked) scheduler.resume(result.pending ? 1200 : pollMs, {resetBackoff: true});
      if (result.pending) {
        report('New edits saved on this device');
        signal(autoBox?.checked ? 'pending' : 'paused');
        return {pending: true};
      }
      report(`Synced ${result.items} items · ${showTime(result.timestamp)}`);
      signal('synced');
    } catch (error) {
      review = null;
      if (error?.name === 'NotAllowedError' || error?.name === 'SecurityError') {
        needsPermission = Boolean(handle);
        return pauseForReview('Folder access was lost. Reconnect or choose another folder. Your browser library is safe.', 'permission');
      }
      if (['NotFoundError', 'InvalidStateError', 'TypeMismatchError'].includes(error?.name)) {
        return pauseForReview('The folder or a file was moved or deleted. Your browser library is safe. Restore the folder and sync again, or choose a new empty folder.');
      }
      if (error?.name === 'FolderReviewError') return pauseForReview(error.message);
      signal(!manual && autoBox?.checked ? 'waiting' : 'attention');
      report(error?.message || 'Folder sync failed. Your browser library is intact.');
      throw error;
    } finally {
      busy = false;
      render();
    }
  }

  const pollMs = 15000;
  const scheduler = autoSync({
    work: ({fromEdit}) => perform(false, null, fromEdit),
    available: () => Boolean((handle || nativeConfig) && !paused && !needsPermission && autoBox?.checked && !doc.hidden),
    intervalMs: pollMs,
  });

  chooseBtn?.addEventListener('click', async () => {
    try {
      const picked = await win.showDirectoryPicker({mode: 'readwrite'});
      resetFolderState();
      report('Opening folder…');
      handle = picked;
      nativeConfig = null;
      needsPermission = false;
      await store.writeValues('state', [['folderSyncHandle', picked], ['folderSyncNative', null]]);
      buildAdapter();
      render();
      await perform(true);
    } catch (error) {
      if (error?.name !== 'AbortError') report(error?.message || 'Could not open that folder.');
    }
  });

  icloudBtn?.addEventListener('click', async () => {
    if (!nativeBridge) return;
    try {
      const resolved = await nativeBridge.invoke('inntake_icloud_container');
      resetFolderState();
      nativeConfig = {rootPath: resolved.rootPath, label: resolved.label || 'Inntake Library', provider: 'icloud-drive'};
      handle = null;
      needsPermission = false;
      await store.writeValues('state', [['folderSyncNative', nativeConfig], ['folderSyncHandle', null]]);
      buildAdapter();
      render();
      await perform(true);
    } catch (error) {
      report(error?.message || 'Could not connect to iCloud Drive.');
    }
  });

  reconnectBtn?.addEventListener('click', () => { void perform(true).catch(() => {}); });

  syncBtn?.addEventListener('click', () => { void perform(true).catch(() => {}); });
  restoreBtn?.addEventListener('click', () => {
    if (review) void perform(true, review.key).catch(() => {});
  });

  disconnectBtn?.addEventListener('click', async () => {
    resetFolderState();
    unwatch?.();
    unwatch = null;
    handle = null;
    nativeConfig = null;
    adapter = null;
    needsPermission = false;
    await store.writeValues('state', [['folderSyncHandle', null], ['folderSyncNative', null], ['sync:folder', null], ['sync:icloud-drive', null]]);
    signal(null);
    report('Disconnected. Local files and browser library are untouched.');
    render();
  });

  autoBox?.addEventListener('change', async () => {
    await store.writeValues('state', [['folderSyncOptions', {automatic: autoBox.checked}]]);
    if (autoBox.checked && (handle || nativeConfig) && !paused && !needsPermission) scheduler.resume();
    else scheduler.stop();
    render();
  });

  win.addEventListener('inntake-draft-input', scheduler.typing);
  win.addEventListener('inntake-local-edit', event => {
    if (!(handle || nativeConfig) || paused || needsPermission || conflictsEl?.childElementCount) return;
    signal(autoBox?.checked ? 'pending' : 'paused');
    if (autoBox?.checked) scheduler.edited(event);
  });

  async function restore() {
    const [savedHandle, savedNative, options, savedSync] = await Promise.all([
      store.readValue('state', 'folderSyncHandle').catch(() => null),
      store.readValue('state', 'folderSyncNative').catch(() => null),
      store.readValue('state', 'folderSyncOptions').catch(() => null),
      store.readValue('state', 'sync:folder').catch(() => null),
    ]);
    if (autoBox) autoBox.checked = options?.automatic !== false;
    if (savedNative && nativeBridge) nativeConfig = savedNative;
    else if (savedHandle) {
      handle = savedHandle;
      await ensurePermission(false);
    }
    if (savedSync?.timestamp) lastTimestamp = savedSync.timestamp;
    if (needsPermission) report('Folder remembered. Choose Reconnect folder to resume sync.');
    else if (lastTimestamp) report('Last synced ' + showTime(lastTimestamp));
    buildAdapter();
    render();
    if (handle || nativeConfig) {
      signal(needsPermission ? 'permission' : autoBox?.checked ? 'checking' : 'paused');
      if (!needsPermission && autoBox?.checked) scheduler.schedule(3000);
    }
  }

  async function checkOnReturn() {
    if (doc.hidden || busy) return;
    if (!needsPermission) { scheduler.schedule(1000); return; }
    // Permission may have been restored in another tab or in site settings.
    // Only resume a permission pause. Never resolve a file review on focus.
    if (!handle || review || conflictsEl?.childElementCount) return;
    const target = handle;
    let permission;
    try { permission = await target.queryPermission({mode:'readwrite'}); } catch { return; }
    if (permission !== 'granted' || handle !== target || !needsPermission || busy) return;
    needsPermission = false;
    paused = false;
    buildAdapter();
    render();
    report(autoBox?.checked ? 'Folder access restored. Checking for changes…' : 'Folder access restored. Choose Sync now when ready.');
    signal(autoBox?.checked ? 'checking' : 'paused');
    if (autoBox?.checked) scheduler.resume();
  }
  doc.addEventListener('visibilitychange', checkOnReturn);
  win.addEventListener('focus', checkOnReturn);
  win.addEventListener('online', () => scheduler.schedule(1000));
  void restore();
  return {restore, syncNow: () => perform(true), getState: () => ({connected: Boolean(handle || nativeConfig), needsPermission, paused, lastTimestamp})};
}

function mountGoogleDriveSync({panel, doc, win, store}) {
  panel.hidden = false;
  const signal = providerStatus(win, 'drive');
  const badge = panel.querySelector('[data-role="gdrive-badge"]');
  const identity = panel.querySelector('[data-role="gdrive-identity"]');
  const connectBtn = panel.querySelector('#gdrive-connect');
  const setupHint = panel.querySelector('[data-role="gdrive-setup-hint"]');
  const folderInput = panel.querySelector('[name="gdriveFolder"]');
  const tokenInput = panel.querySelector('[name="gdriveToken"]');
  const rememberBox = panel.querySelector('[name="gdriveRemember"]');
  const autoBox = panel.querySelector('[name="gdriveAutomatic"]');
  const syncBtn = panel.querySelector('#gdrive-sync-now');
  const disconnectBtn = panel.querySelector('#gdrive-disconnect');
  const statusEl = panel.querySelector('[data-role="gdrive-status"]');
  const conflictsEl = panel.querySelector('[data-role="gdrive-conflicts"]');

  const {clientId: oauthClientId, apiKey} = googleConfig(win, doc);
  let loading, signingIn = false, reconnect = false;
  function loadGoogle() {
    if (win.google?.accounts?.oauth2?.initTokenClient) return Promise.resolve();
    if (!loading) loading = new Promise((resolve, reject) => {
      const script = doc.createElement('script');
      script.src = 'https://accounts.google.com/gsi/client';
      script.async = true;
      script.onload = resolve;
      script.onerror = () => {
        script.remove();
        loading = null;
        reject(Error('Google sign-in could not load. Check your connection and try again.'));
      };
      doc.head.append(script);
    });
    return loading;
  }
  // Start loading only when a configured provider is opened, so a subsequent
  // click can launch the account picker during the browser's user activation.
  panel.addEventListener('toggle', () => {
    if (panel.open && oauthClientId) void loadGoogle().catch(error => report(error.message));
  });
  let accessToken = '', folderName = 'Inntake Library', adapter = null;
  let busy = false, resolutions = Object.create(null);

  const report = msg => { if (statusEl) statusEl.textContent = msg; };

  function render() {
    const connected = Boolean(accessToken);
    if (connectBtn) {
      connectBtn.hidden = !oauthClientId;
      connectBtn.disabled = busy || signingIn;
      connectBtn.textContent = signingIn ? 'Signing in…' : (connected || reconnect) ? 'Reconnect Google Drive' : 'Sign in with Google';
    }
    if (setupHint) setupHint.hidden = Boolean(oauthClientId);
    if (identity) {
      identity.textContent = connected ? `Google Drive · ${folderName}` : '';
      identity.hidden = !connected;
    }
    if (syncBtn) {
      syncBtn.hidden = !connected && !tokenInput?.value.trim();
      syncBtn.disabled = busy || signingIn;
    }
    const autoRow = autoBox?.closest('label');
    if (autoRow) autoRow.hidden = !connected;
    if (tokenInput) tokenInput.disabled = busy || signingIn;
    if (folderInput) folderInput.disabled = busy || signingIn;
    if (disconnectBtn) {
      disconnectBtn.hidden = !connected && !reconnect;
      disconnectBtn.disabled = busy || signingIn;
    }
    if (!connected && reconnect) setBadge(badge, 'Reconnect', 'warn');
    else if (!connected) setBadge(badge, oauthClientId ? '' : 'Advanced only');
    else if (busy) setBadge(badge, 'Syncing…', 'busy');
    else if (conflictsEl?.childElementCount) setBadge(badge, 'Review conflicts', 'warn');
    else setBadge(badge, 'Connected', 'ok');
  }

  function ensureAdapter() {
    const session = accessToken;
    adapter ||= createGoogleDriveAdapter({
      getAccessToken: async () => session === accessToken ? session : '',
      rootFolderName: folderName,
      network: win.fetch.bind(win),
    });
    return adapter;
  }

  async function requestOAuthToken() {
    await loadGoogle();
    const oauth2 = win.google?.accounts?.oauth2;
    if (!oauthClientId || !oauth2?.initTokenClient) {
      throw new Error('Google OAuth sign-in is not configured on this host yet.');
    }
    return new Promise((resolve, reject) => {
      const client = oauth2.initTokenClient({
        client_id: oauthClientId,
        scope: DRIVE_SCOPE,
        include_granted_scopes: false,
        error_callback: () => reject(Error('Google sign-in closed. Allow pop-ups and try again.')),
        callback: response => {
          if (response?.error) reject(new Error(response.error_description || 'Google sign-in cancelled.'));
          else if (oauth2.hasGrantedAllScopes && !oauth2.hasGrantedAllScopes(response, DRIVE_SCOPE)) reject(Error('Allow access to Inntake files to sync Google Drive.'));
          else if (response?.access_token) resolve(response.access_token);
          else reject(new Error('Google did not return an access token.'));
        },
      });
      client.requestAccessToken({prompt: 'select_account'});
    });
  }

  async function perform(manual = false, fromEdit = false) {
    if (busy || signingIn) return;
    if (win.navigator?.onLine === false) {
      if (accessToken) signal('offline');
      report('Offline · changes saved on this device');
      return;
    }
    const entered = manual && tokenInput?.value.trim();
    const selected = manual && folderInput?.value.trim();
    if ((entered && entered !== accessToken) || (selected && selected !== folderName)) {
      adapter = null;
      resolutions = Object.create(null);
    }
    if (entered) {
      accessToken = entered;
      tokenInput.value = '';
      await store.writeValues('state', [['gdriveCredential', null]]);
    }
    if (selected) folderName = selected;
    if (!accessToken) {
      report('Connect Google Drive or enter an OAuth token first.');
      return {pause: true};
    }
    busy = true;
    render();
    try {
      if (manual) signal('syncing');
      const result = await runAdapterSync({
        adapter: ensureAdapter(),
        fromEdit,
        providerKey: 'google-drive',
        store,
        report,
        resolutions,
      });
      conflictsEl?.replaceChildren();
      if (result.conflicts) {
        resolutions = Object.create(null);
        for (const conflict of result.conflicts) {
          conflictsEl?.append(renderSyncConflict(conflict, {
            remoteLabel: 'Google Drive',
            onChange: side => { resolutions[conflict.key] = {pair: conflict.pair, side}; },
          }));
        }
        scheduler.pause();
        signal('conflict');
        report('Some edits overlap. Choose what to keep, then Sync now.');
        return {pause: true};
      }
      resolutions = Object.create(null);
      if (manual) {
        if (rememberBox?.checked) await store.writeValues('state', [['gdriveCredential', await encryptSecret(accessToken)]]);
        else await store.writeValues('state', [['gdriveCredential', null]]);
        await store.writeValues('state', [['gdriveOptions', {automatic: autoBox?.checked !== false, folderName}]]);
        if (tokenInput) tokenInput.value = '';
      }
      if (manual && autoBox?.checked) scheduler.resume(result.pending ? 1200 : pollMs, {resetBackoff: true});
      if (result.pending) {
        report('New edits saved on this device');
        signal(autoBox?.checked ? 'pending' : 'paused');
        return {pending: true};
      }
      report(`Synced ${result.items} items · ${showTime(result.timestamp)}`);
      signal('synced');
    } catch (error) {
      adapter = null;
      if (error?.authRequired) {
        accessToken = '';
        reconnect = true;
        scheduler.pause();
        await store.writeValues('state', [['gdriveCredential', null]]);
        signal('driveAuth');
        report('Google Drive session expired. Reconnect in Settings.');
        return {pause: true};
      }
      signal(!manual && autoBox?.checked ? 'waiting' : 'attention');
      report(error?.message || 'Google Drive sync failed. Your local edits are saved.');
      throw error;
    } finally {
      busy = false;
      render();
    }
  }

  const pollMs = 20000;
  const scheduler = autoSync({
    work: ({fromEdit}) => perform(false, fromEdit),
    available: () => Boolean(accessToken && autoBox?.checked && win.navigator?.onLine !== false && !doc.hidden),
    intervalMs: pollMs,
  });

  connectBtn?.addEventListener('click', async () => {
    try {
      signingIn = true;
      render();
      const session = await requestOAuthToken();
      await store.writeValues('state', [['gdriveCredential', null]]);
      accessToken = session;
      if (tokenInput) tokenInput.value = '';
      if (rememberBox) rememberBox.checked = false;
      adapter = null;
      resolutions = Object.create(null);
      conflictsEl?.replaceChildren();
      signingIn = false;
      await perform(true);
    } catch (error) {
      report(error?.message || 'Could not sign in to Google Drive.');
    } finally {
      signingIn = false;
      render();
    }
  });

  syncBtn?.addEventListener('click', () => { void perform(true).catch(() => {}); });
  tokenInput?.addEventListener('input', render);

  disconnectBtn?.addEventListener('click', async () => {
    scheduler.stop();
    reconnect = false;
    accessToken = '';
    adapter = null;
    resolutions = Object.create(null);
    conflictsEl?.replaceChildren();
    if (tokenInput) tokenInput.value = '';
    await store.writeValues('state', [['gdriveCredential', null], ['sync:google-drive', null]]);
    signal(null);
    report('Disconnected from Google Drive. Your local library is intact.');
    render();
  });

  autoBox?.addEventListener('change', async () => {
    await store.writeValues('state', [['gdriveOptions', {automatic: autoBox.checked, folderName}]]);
    if (autoBox.checked && accessToken) scheduler.resume();
    else scheduler.stop();
  });

  win.addEventListener('inntake-draft-input', scheduler.typing);
  win.addEventListener('inntake-local-edit', event => {
    if (!accessToken || conflictsEl?.childElementCount) return;
    signal(autoBox?.checked ? 'pending' : 'paused');
    if (autoBox?.checked) scheduler.edited(event);
  });

  async function restore() {
    const [credential, options, savedSync] = await Promise.all([
      store.readValue('state', 'gdriveCredential').catch(() => null),
      store.readValue('state', 'gdriveOptions').catch(() => null),
      store.readValue('state', 'sync:google-drive').catch(() => null),
    ]);
    if (options?.folderName) folderName = options.folderName;
    if (folderInput) folderInput.value = folderName;
    if (autoBox) autoBox.checked = options?.automatic !== false;
    if (rememberBox) rememberBox.checked = Boolean(credential);
    if (credential) {
      try { accessToken = await decryptSecret(credential); } catch { accessToken = ''; }
    }
    reconnect = Boolean(savedSync?.timestamp && !accessToken);
    if (savedSync?.timestamp) report((reconnect ? 'Sign in again to sync. ' : '') + 'Last synced ' + showTime(savedSync.timestamp));
    render();
    if (accessToken) {
      signal(!autoBox?.checked ? 'paused' : win.navigator?.onLine === false ? 'offline' : 'checking');
      if (autoBox?.checked) scheduler.schedule(4000);
    } else if (savedSync?.timestamp) signal('driveAuth');
  }

  doc.addEventListener('visibilitychange', () => { if (!doc.hidden) scheduler.schedule(1000); });
  win.addEventListener('online', () => scheduler.schedule(1000));
  win.addEventListener('offline', () => { if (accessToken) signal('offline'); });
  void restore();
  return {
    restore, syncNow: () => perform(true),
    getState: () => ({connected: Boolean(accessToken), folderName, sharingEnabled: Boolean(apiKey)}),
    shareAdapter() {
      if (!accessToken || signingIn) throw Error('Reconnect Google Drive in Settings → Sync.');
      return ensureAdapter();
    },
  };
}
