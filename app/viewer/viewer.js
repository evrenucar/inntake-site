import {createRestorePreview} from './restore-preview.js';
import {resolveEntryReference} from '../items/entry-reference.js';
import {isProviderPreview, setDirectPreview} from '../items/entry-images.js';
import {styleKey, accentOn, createThemeController} from './viewer-theme.js';
import {createImageViewer} from './viewer-image-viewer.js';
import {createVideoPlayer} from './viewer-player.js';
import {youtubeVideoId} from '../links/link-metadata.js';
import {createCatalogRefresh, createWorkspaceNavigation, refreshLibrary} from './viewer-navigation.js';
import {createActionMenuController} from './viewer-menus.js';
import {createPlaylistController} from './viewer-playlists.js';
import {createIconController} from './viewer-icons.js';
import {createDragController} from './viewer-drag.js';
import {createCaptureController} from './viewer-capture.js';
import {createEditorController, editorSnapshot} from './viewer-editor.js';
import {createCollectionsController} from './viewer-collections.js';
import {createViewerRenderer} from './viewer-render.js';
import {createSettingsController, enableBackdropDismiss, preferredVideoTitleLanguage} from './viewer-settings.js';

// Capabilities lock before any runtime state is read; public shares never import owner modules.
const readOnlyViewer = document.documentElement.hasAttribute('data-readonly-share');
let viewerRenderer = null;
function updatePublicationBadge() { return viewerRenderer?.updatePublicationBadge(); }
Object.defineProperty(globalThis, 'inntakeViewerCapabilities', {
  value: Object.freeze({readOnly: readOnlyViewer, refreshPublicationBadge: updatePublicationBadge}),
  writable: false, configurable: false,
});

const memoryPreferences = () => {
  const values = new Map();
  return {getItem: k => values.get(k) ?? null, setItem: (k, v) => values.set(k, String(v)), removeItem: k => values.delete(k)};
};
const localStorage = (globalThis.inntakeViewerCapabilities?.readOnly === true) ? memoryPreferences() : globalThis.localStorage;
const sessionStorage = (globalThis.inntakeViewerCapabilities?.readOnly === true) ? memoryPreferences() : globalThis.sessionStorage;
const browserLocalViewer = document.documentElement.hasAttribute('data-browser-local');
const nativeFetch = window.fetch.bind(window);
let serverCapabilities = null, serverCapabilitiesPromise = null;

async function ensureServerCapabilities(refreshSession = false) {
  if (browserLocalViewer) return {accessServer: false, csrfToken: null, health: null};
  if (serverCapabilities && !refreshSession) return serverCapabilities;
  if (!serverCapabilitiesPromise || refreshSession) {
    serverCapabilitiesPromise = (async () => {
      let health = null, accessServer = false, csrfToken = null;
      try {
        const res = await nativeFetch('/api/health', {cache: 'no-store', credentials: 'same-origin'});
        if (res.ok) { health = await res.json().catch(() => null); accessServer = health?.app === 'inntake-library-access'; }
      } catch {}
      if (accessServer) {
        try {
          const sess = await nativeFetch('/api/auth/session', {cache: 'no-store', credentials: 'same-origin'});
          if (sess.ok) csrfToken = (await sess.json().catch(() => null))?.csrfToken || null;
        } catch {}
      }
      serverCapabilities = {accessServer, csrfToken, health};
      return serverCapabilities;
    })();
  }
  return serverCapabilitiesPromise;
}

async function canonicalFetch(input, init = {}) {
  const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url, location.href);
  if (url.origin !== location.origin || !url.pathname.startsWith('/api/')) return nativeFetch(input, init);
  const method = (init.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase();
  const caps = await ensureServerCapabilities();
  if (!caps.accessServer) return nativeFetch(input, init);
  const headers = new Headers(init.headers || (input instanceof Request ? input.headers : undefined));
  const mutating = !['GET', 'HEAD', 'OPTIONS'].includes(method);
  if (mutating) {
    if (!caps.csrfToken) await ensureServerCapabilities(true);
    if (serverCapabilities?.csrfToken && !headers.has('X-CSRF-Token')) headers.set('X-CSRF-Token', serverCapabilities.csrfToken);
  }
  let response = await nativeFetch(input, {...init, headers, credentials: 'same-origin'});
  if (mutating && response.status === 403) {
    const err = await response.clone().json().catch(() => null);
    if (err?.code === 'csrf_failed') {
      const refreshed = await ensureServerCapabilities(true);
      if (refreshed.csrfToken) {
        headers.set('X-CSRF-Token', refreshed.csrfToken);
        response = await nativeFetch(input, {...init, headers, credentials: 'same-origin'});
      }
    }
  }
  if (mutating && response.ok && !url.pathname.startsWith('/api/github/') && !url.pathname.startsWith('/api/auth/')) {
    window.dispatchEvent(new CustomEvent('inntake-local-edit', {detail: {draft: init.inntakeDraft === true}}));
  }
  return response;
}

const libraryFetch = (globalThis.inntakeViewerCapabilities?.readOnly === true)
  ? window.inntakeReadOnlyFetch : browserLocalViewer ? window.inntakeLocalFetch : canonicalFetch;
let shareModulePromise = null;
const loadShareModule = () => shareModulePromise ??= import('../sharing/shared-collections.js');

const categories = [
  ['idea', 'Ideas', 'Ideas'], ['consideration', 'Important', 'Important notes / considerations'],
  ['question', 'Questions', 'Questions'], ['todo', 'Todos', 'Todos'],
  ['resource', 'Resources', 'Resources'], ['reference', 'References', 'References'],
  ['bookmark', 'Bookmarks', 'Bookmarks'], ['project-log', 'Project logs', 'Project logs'],
];
const impactColors = ['#fffbdc', '#fff1ad', '#ffe16a', '#ffc13d', '#ff9c35', '#ff7634', '#f35032', '#e34536'];
const titleOrder = new Intl.Collator(undefined, {numeric: true, sensitivity: 'base'});

const $ = selector => document.querySelector(selector);
const cards = $('#cards'), rows = $('#rows'), search = $('#search'), count = $('#count'), empty = $('#empty'), editor = $('#editor');
const cardLayoutObserver = new ResizeObserver(entries => {
  const updates = [];
  for (const entry of entries) {
    const {target} = entry;
    const height = entry.borderBoxSize?.[0]?.blockSize ?? target.getBoundingClientRect().height;
    if (!height) continue;
    const span = `span ${Math.ceil(height) + 16}`;
    if (target.style.gridRowEnd !== span) updates.push([target, span]);
  }
  for (const [target, span] of updates) target.style.gridRowEnd = span;
});
const restorePreview = createRestorePreview({anchor: empty, enabled: browserLocalViewer && !readOnlyViewer});
const fields = Object.fromEntries(['category', 'collections', 'body', 'core', 'impact'].map(key => [key, $(`#edit-${key}`)]));

let sources = [];
let catalogAvailable = false, catalogError = false, deviceSnapshotPresent = false, finishingRestore = false;
const searchTextCache = new Map();
function replaceSources(next) {
  searchTextCache.clear();
  const previous = new Map(sources.map(source => [source.id, source]));
  sources = next.map(source => {
    const existing = previous.get(source.id);
    if (!existing || existing === source) return source;
    for (const key of Object.keys(existing)) if (!(key in source)) delete existing[key];
    return Object.assign(existing, source);
  });
}

let annotations = {}, collectionIds = {}, currentSharedRepositories = {}, publicationStates = {};
let collectionParents = {}, pinnedCollections = [], playlistCollections = [], collectionAppearance = {}, collectionOrder = [];
let linkedPlaylists = [], deletedCollections = [], collectionIcons = {}, collectionIconRevision = null;
let addressCaptureMode = 'ask', addressCaptureCollectionId = '';
let collectionRenameAvailable = false, libraryId = null, catalogVersion = null, loading = false;
let editing = null, saving = false, captureSaving = false, iconSaving = false, organizing = false;
let draggingItem = null, draggingCollection = null, movingSource = null, canonicalConnectController = null;
let draftsLoaded = false, recoveredDraftNoticePending = false, actionStatusTimer;

const drafts = new Map(), pendingArchives = new Set(), pendingImpacts = new Set();

const state = {
  activeCategory: '',
  browserSharingAvailable: !browserLocalViewer,
  view: 'cards',
  cardSize: 'medium',
  preferenceCollection: null,
  editorRevision: null,
  editorBaseline: null,
  itemMutationInFlight: null,
  iconLibraryLoaded: false,
  pickerIcon: null,
  treeRevision: null,
  treeSnapshot: null,
  trashReturn: null,
  collectionsOverviewOpen: false,
  visibleSyncState: '',
  get sources() { return sources; }, set sources(v) { sources = v; },
  get annotations() { return annotations; }, set annotations(v) { annotations = v; },
  get collectionIds() { return collectionIds; }, set collectionIds(v) { collectionIds = v; },
  get collectionRenameAvailable() { return collectionRenameAvailable; }, set collectionRenameAvailable(v) { collectionRenameAvailable = v; },
  get currentSharedRepositories() { return currentSharedRepositories; }, set currentSharedRepositories(v) { currentSharedRepositories = v; },
  get publicationStates() { return publicationStates; }, set publicationStates(v) { publicationStates = v; },
  get editing() { return editing; }, set editing(v) { editing = v; },
  get saving() { return saving; }, set saving(v) { saving = v; },
  get captureSaving() { return captureSaving; }, set captureSaving(v) { captureSaving = v; },
  get catalogVersion() { return catalogVersion; }, set catalogVersion(v) { catalogVersion = v; },
  get libraryId() { return libraryId; }, set libraryId(v) { libraryId = v; },
  get catalogAvailable() { return catalogAvailable; }, set catalogAvailable(v) { catalogAvailable = v; },
  get catalogError() { return catalogError; }, set catalogError(v) { catalogError = v; },
  get deviceSnapshotPresent() { return deviceSnapshotPresent; }, set deviceSnapshotPresent(v) { deviceSnapshotPresent = v; },
  get finishingRestore() { return finishingRestore; }, set finishingRestore(v) { finishingRestore = v; },
  get collectionIcons() { return collectionIcons; }, set collectionIcons(v) { collectionIcons = v; },
  get collectionIconRevision() { return collectionIconRevision; }, set collectionIconRevision(v) { collectionIconRevision = v; },
  get addressCaptureMode() { return addressCaptureMode; }, set addressCaptureMode(v) { addressCaptureMode = v; },
  get addressCaptureCollectionId() { return addressCaptureCollectionId; }, set addressCaptureCollectionId(v) { addressCaptureCollectionId = v; },
  get iconSaving() { return iconSaving; }, set iconSaving(v) { iconSaving = v; },
  get collectionParents() { return collectionParents; }, set collectionParents(v) { collectionParents = v; },
  get pinnedCollections() { return pinnedCollections; }, set pinnedCollections(v) { pinnedCollections = v; },
  get playlistCollections() { return playlistCollections; }, set playlistCollections(v) { playlistCollections = v; },
  get organizing() { return organizing; }, set organizing(v) { organizing = v; },
  get draggingItem() { return draggingItem; }, set draggingItem(v) { draggingItem = v; },
  get collectionAppearance() { return collectionAppearance; }, set collectionAppearance(v) { collectionAppearance = v; },
  get collectionOrder() { return collectionOrder; }, set collectionOrder(v) { collectionOrder = v; },
  get linkedPlaylists() { return linkedPlaylists; }, set linkedPlaylists(v) { linkedPlaylists = v; },
  get deletedCollections() { return deletedCollections; }, set deletedCollections(v) { deletedCollections = v; },
  get draggingCollection() { return draggingCollection; }, set draggingCollection(v) { draggingCollection = v; },
};

function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
}

function localPath(path) {
  if (typeof path !== 'string' || !/^(entries|sources)\//.test(path)) return null;
  if (path.split('/').some(part => !part || part === '.' || part === '..') || /[\\?#:]/.test(path)) return null;
  return browserLocalViewer ? window.inntakeLocalMarkdownUrl(path) : '/files/' + path.split('/').map(encodeURIComponent).join('/');
}

async function resolvedLocalPath(path, thumbnail = false) {
  if (browserLocalViewer && typeof window.inntakeImageUrl === 'function') {
    const url = await window.inntakeImageUrl(path, {thumbnail});
    if (url) return url;
  }
  return localPath(path);
}

const pendingImageLoads = new WeakMap(), offlineImageRetries = new Map();
window.addEventListener('online', () => {
  for (const [image, start] of offlineImageRetries) {
    offlineImageRetries.delete(image);
    if (image.isConnected) start();
  }
});
const lazyPreviewObserver = typeof IntersectionObserver === 'function' ? new IntersectionObserver(entries => {
  for (const entry of entries) if (entry.isIntersecting) {
    lazyPreviewObserver.unobserve(entry.target);
    pendingImageLoads.get(entry.target)?.();
  }
}, {rootMargin: '240px'}) : null;

function setSavedImage(image, path, {thumbnail = true, lazy = true, fallback = null, entryId} = {}) {
  offlineImageRetries.delete(image);
  const request = {path, thumbnail, lazy, fallback, entryId};
  image._savedImageRequest = request;
  image.decoding = 'async';
  image.loading = lazy ? 'lazy' : 'eager';
  image.style.aspectRatio = '16 / 9';
  const start = async () => {
    pendingImageLoads.delete(image);
    let url;
    try { url = path ? await resolvedLocalPath(path, thumbnail) : null; } catch {}
    if (!(globalThis.inntakeViewerCapabilities?.readOnly === true) && !url && fallback && typeof window.inntakeRemoteThumbnailUrl === 'function') {
      try { url = await window.inntakeRemoteThumbnailUrl(fallback, entryId); } catch {}
    }
    if (!(globalThis.inntakeViewerCapabilities?.readOnly === true) && !url && fallback && navigator.onLine !== false) url = fallback;
    if (image._savedImageRequest !== request) return;
    if (!url) {
      if (fallback && navigator.onLine === false) {
        for (const pending of offlineImageRetries.keys()) if (!pending.isConnected) offlineImageRetries.delete(pending);
        offlineImageRetries.set(image, start);
      }
      image.alt ||= 'Image unavailable on this device';
      return;
    }
    offlineImageRetries.delete(image);
    image.addEventListener('load', () => { image.style.aspectRatio = ''; }, {once: true});
    if (url === fallback && isProviderPreview(url)) setDirectPreview(image,url,() => image._savedImageRequest === request);
    else image.src = url;
  };
  if (lazy && lazyPreviewObserver) { pendingImageLoads.set(image, start); lazyPreviewObserver.observe(image); }
  else start();
}

// A sibling tab can receive new bytes at an existing path without changing
// the entry revision. Refresh only those images, even in an open editor.
if (browserLocalViewer && !readOnlyViewer) window.addEventListener('inntake-asset-index', ({detail: {previous, current}}) => {
  for (const image of document.images) {
    const request = image._savedImageRequest;
    if (request?.path && current[request.path] !== previous[request.path]) {
      setSavedImage(image, request.path, request);
    }
  }
});

function webLink(value) {
  if (!value) return null;
  try { const url = new URL(value); return ['https:', 'http:'].includes(url.protocol) ? url : null; }
  catch { return null; }
}

function itemData(source) {
  return {
    body: source.fullText || '', category: source.category ?? 'reference', collection: source.collection || '',
    notes: '', strengths: '', limitations: '', archived: false, trashed: false, core: false, impact: null, revision: null,
    ...annotations[source.id],
  };
}

function matchesArchive(source) {
  const mode = $('#archive-filter').value, item = itemData(source);
  if (item.trashed || mode === 'trash') return Boolean(item.trashed) && mode === 'trash';
  return mode === 'all' || Boolean(item.archived) === (mode === 'archived');
}

function actionStatus(text, timeout = 0) {
  clearTimeout(actionStatusTimer);
  const status = $('#action-status');
  status.onpointerenter = status.onpointerleave = status.onfocusin = status.onfocusout = null;
  status.textContent = text;
  status.hidden = !text;
  if (text && timeout) actionStatusTimer = setTimeout(() => actionStatus(''), timeout);
}
function successStatus(text) { actionStatus(text, 2000); }
function undoStatus(text, undoAction) {
  actionStatus(text);
  const status = $('#action-status'), undo = element('button', 'secondary-action', 'Undo'), remaining = 6500;
  const schedule = () => { clearTimeout(actionStatusTimer); if (status.contains(undo)) actionStatusTimer = setTimeout(() => actionStatus(''), remaining); };
  undo.addEventListener('click', () => { actionStatus(''); undoAction(); });
  status.append(document.createTextNode(' '), undo);
  status.onpointerenter = status.onfocusin = () => clearTimeout(actionStatusTimer);
  status.onpointerleave = status.onfocusout = schedule;
  schedule();
}

function itemCollections(source) {
  const data = itemData(source);
  return data.collections || (data.collection ? [data.collection] : []);
}

let collectionCountsCache = null, collectionNamesCacheKey = null, collectionNamesCached = [];
let collectionMetaKeyCache = null, collectionMetaSig = '', collectionMetaRevision = 0, collectionPathParentsRef = null, collectionPathMemo = new Map();

function invalidateCollectionIndexes() {
  collectionCountsCache = null;
  collectionNamesCacheKey = null;
  collectionMetaKeyCache = null;
}

function collectionPath(name) {
  if (!name) return [];
  if (collectionPathParentsRef !== collectionParents) { collectionPathParentsRef = collectionParents; collectionPathMemo = new Map(); }
  const cached = collectionPathMemo.get(name);
  if (cached) return cached;
  const path = [], seen = new Set();
  for (let cur = name; cur && !seen.has(cur); cur = collectionParents[cur]) { path.unshift(cur); seen.add(cur); }
  collectionPathMemo.set(name, path);
  return path;
}
function inCollection(name, parent) { return !parent || collectionPath(name).includes(parent); }

function collectionCountsMap() {
  const archive = $('#archive-filter')?.value || 'active';
  if (collectionCountsCache && collectionCountsCache.sources === sources && collectionCountsCache.archive === archive
      && collectionCountsCache.parents === collectionParents && collectionCountsCache.annotations === annotations) {
    return collectionCountsCache.counts;
  }
  const counts = Object.create(null);
  let total = 0;
  for (const source of sources) {
    if (!matchesArchive(source)) continue;
    total++;
    const seen = new Set();
    for (const member of itemCollections(source)) {
      for (const ancestor of collectionPath(member)) {
        if (seen.has(ancestor)) continue;
        seen.add(ancestor);
        counts[ancestor] = (counts[ancestor] || 0) + 1;
      }
    }
  }
  counts[''] = total;
  collectionCountsCache = {sources, archive, parents: collectionParents, annotations, counts};
  return counts;
}
function collectionCount(name) { return collectionCountsMap()[name || ''] || 0; }

function collectionNames() {
  const key = [sources, collectionParents, collectionIcons, annotations];
  if (collectionNamesCacheKey && key.every((v, i) => v === collectionNamesCacheKey[i])) return collectionNamesCached.slice();
  collectionNamesCacheKey = key;
  const set = new Set();
  for (const source of sources) for (const c of itemCollections(source)) if (c) set.add(c);
  for (const k of Object.keys(collectionParents)) { if (k) set.add(k); const p = collectionParents[k]; if (p) set.add(p); }
  for (const k of Object.keys(collectionIcons)) if (k) set.add(k);
  collectionNamesCached = [...set].sort();
  return collectionNamesCached.slice();
}
function sortedCollections() {
  return collectionNames().sort((a, b) => titleOrder.compare(collectionPath(a).join(' / '), collectionPath(b).join(' / ')));
}
function collectionSelect(select, selected, topLabel = null, exclude = null) {
  select.replaceChildren();
  if (topLabel !== null) { const option = element('option', '', topLabel); option.value = ''; select.append(option); }
  for (const name of sortedCollections()) {
    if (exclude && inCollection(name, exclude)) continue;
    const option = element('option', '', collectionPath(name).join(' / ')); option.value = name; select.append(option);
  }
  select.value = selected || '';
}
function collectionMetaSignature() {
  const key = [collectionParents, collectionIcons, collectionAppearance, linkedPlaylists];
  if (collectionMetaKeyCache && key.every((v, i) => v === collectionMetaKeyCache[i])) return collectionMetaRevision;
  collectionMetaKeyCache = key;
  // Share one copy of the metadata across all item keys. A playlist rename
  // or membership change also changes the badges, even with the same count.
  const signature = JSON.stringify([collectionParents, collectionIcons, collectionAppearance,
    linkedPlaylists.map(({id, title, collection, video_ids}) => [id, title, collection, video_ids])]);
  if (signature !== collectionMetaSig) {
    collectionMetaSig = signature;
    collectionMetaRevision++;
  }
  return collectionMetaRevision;
}

function membershipInView(source) {
  const selected = $('#collection-filter').value;
  return itemCollections(source).find(name => selected && inCollection(name, selected)) || itemCollections(source)[0];
}
function movePatch(source, collection, add = false) {
  const selected = $('#collection-filter').value;
  const remaining = add ? itemCollections(source) : selected ? itemCollections(source).filter(name => !inCollection(name, selected)) : collection ? itemCollections(source) : [];
  return {collections: [...new Set([...remaining, ...(collection ? [collection] : [])])]};
}
function removeFromViewPatch(source) {
  const selected = $('#collection-filter').value;
  return {collections: itemCollections(source).filter(name => !selected || !inCollection(name, selected))};
}

async function changeItem(source, patch, {undoing = false} = {}) {
  if ((globalThis.inntakeViewerCapabilities?.readOnly === true) || organizing) return false;
  if (drafts.has(source.id) && !await saveDraft(source)) return false;
  organizing = true;
  const before = Object.fromEntries(Object.keys(patch).map(key => [key, itemData(source)[key] ?? null]));
  const flight = {
    id: source.id,
    promise: (async () => {
      const response = await libraryFetch(`/api/items/${source.id}`, {
        method: 'POST', headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({revision: itemData(source).revision, ...patch}),
      });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error || 'Could not update this item.');
      annotations[source.id] = result.item;
      replaceSources(sources.map(s => s.id === source.id ? result.source : s));
      const pending = drafts.get(source.id);
      if (pending) {
        // Rebase unchanged patch fields from our acknowledged mutation while keeping active edits.
        for (const key of Object.keys(patch)) {
          if (key === 'collections' && Array.isArray(pending.collections) && Array.isArray(before.collections)) {
            const removed = before.collections.filter(name => !pending.collections.includes(name));
            const added = pending.collections.filter(name => !before.collections.includes(name));
            pending.collections = [...result.item.collections.filter(name => !removed.includes(name)), ...added.filter(name => !result.item.collections.includes(name))];
          } else if (JSON.stringify(pending[key] ?? null) === JSON.stringify(before[key])) pending[key] = result.item[key];
        }
        pending.revision = result.item.revision;
        persistDrafts();
      }
      if (editing?.id === source.id) { state.editorRevision = result.item.revision; state.editorBaseline = editorSnapshot(result.item); }
      return result;
    })(),
  };
  state.itemMutationInFlight = flight;
  try {
    const result = await flight.promise;
    if (state.itemMutationInFlight === flight) state.itemMutationInFlight = null;
    if (editing?.id === source.id && result.item.trashed) await closeEditor();
    else if (editing?.id === source.id) {
      editing = result.source;
      state.editorRevision = result.item.revision;
      renderCollectionChecks(drafts.get(source.id)?.collections || result.item.collections);
    }
    updateFilters();
    render();
    const message = 'trashed' in patch ? (patch.trashed ? 'Moved to Trash.' : 'Item restored.')
      : (patch.collections?.length ? 'Collections updated.' : 'Removed from collections. This item stays saved in All items.');
    const undoAction = () => changeItem(sources.find(s => s.id === source.id) || source, before, {undoing: true});
    if (result.warning) {
      actionStatus(result.warning);
      const undo = element('button', 'secondary-action', 'Undo');
      undo.addEventListener('click', () => { actionStatus(''); undoAction(); });
      $('#action-status').append(document.createTextNode(' '), undo);
    } else if (undoing) successStatus('Change undone.');
    else undoStatus(message, undoAction);
    return true;
  } catch (error) { actionStatus(error.message); return false; }
  finally { if (state.itemMutationInFlight === flight) state.itemMutationInFlight = null; organizing = false; }
}

function openMoveDialog(source) {
  if (globalThis.inntakeViewerCapabilities?.readOnly === true) return;
  movingSource = source;
  $('#move-item-title').textContent = source.title;
  $('#move-status').textContent = '';
  collectionSelect($('#move-collection'), itemData(source).collection, 'No collection');
  $('#move-dialog').showModal();
}
$('#move-dialog-close').addEventListener('click', () => { if (!organizing) $('#move-dialog').close(); });
$('#move-save').addEventListener('click', async () => {
  if (!movingSource) return;
  $('#move-save').disabled = true;
  const result = await changeItem(movingSource, movePatch(movingSource, $('#move-collection').value));
  $('#move-save').disabled = false;
  if (result) $('#move-dialog').close();
  else $('#move-status').textContent = $('#action-status').textContent;
});
$('#move-dialog').addEventListener('cancel', event => { if (organizing) event.preventDefault(); });

let collectionsController, dragController, editorController, captureController, settingsController,
  workspaceNavigation, playlistController, videoPlayer, imageViewer;

const render = () => viewerRenderer.render();
const updateFilters = () => viewerRenderer.updateFilters();
const showTrash = (show, returnMode) => viewerRenderer.showTrash(show, returnMode);
const showSyncState = nextState => viewerRenderer.showSyncState(nextState);
const entryProjection = source => viewerRenderer.entryProjection(source);
const showOverview = source => viewerRenderer.showOverview(source);
const openEditor = source => editorController.openEditor(source);
const saveDraft = source => editorController.saveDraft(source);
const closeEditor = () => editorController.closeEditor();
const persistDrafts = () => editorController.persistDrafts();
const showRecoveredDrafts = () => editorController.showRecoveredDrafts();
const refreshCleanEditor = source => editorController.refreshCleanEditor(source);
const renderCollectionChecks = names => editorController.renderCollectionChecks(names);
const renderSharedRepositories = repos => collectionsController.renderSharedRepositories(repos);
const updateCaptureButtons = () => captureController.updateCaptureButtons();
const updatePlaylistRefreshStatus = () => playlistController?.updatePlaylistRefreshStatus();
const checkScheduledPlaylistRefresh = () => playlistController?.checkScheduledPlaylistRefresh();
const setCsrfToken = token => { if (serverCapabilities && token) serverCapabilities.csrfToken = token; };

const themeController = createThemeController({
  stylePicker: $('#library-style'), innLightCanvas: $('body > .ambient .inn-rays'), innLightPrevious: $('body > .ambient .inn-rays-previous'),
  element, storage: localStorage, collectionPath, getCollectionAppearance: () => collectionAppearance,
  getActiveCollection: () => $('#collection-filter').value || ((globalThis.inntakeViewerCapabilities?.readOnly === true) ? window.inntakeReadOnlyRootName : ''),
  scheduleTitleFit: () => collectionsController?.scheduleTitleFit(),
});
const {selectLibraryStyle, appearanceFor, paletteFor, applyAppearance} = themeController;

const iconController = createIconController({
  $, element, paletteFor, accentOn, getCollectionIcons: () => collectionIcons,
  getPickerIcon: () => state.pickerIcon, setPickerIcon: value => { state.pickerIcon = value; },
  isReadOnly: () => globalThis.inntakeViewerCapabilities?.readOnly === true, browserLocalViewer,
  onLibraryLoaded: () => { state.iconLibraryLoaded = true; },
});
const {collectionIconNode, renderIconPicker} = iconController;

const actionMenus = createActionMenuController({editor, onEscape: () => dragController?.cancelCurrentDrag()});
const {attachMenu} = actionMenus;

const shared = {
  $, element, storage: localStorage, state, drafts, browserLocalViewer, libraryFetch, loadCatalog,
  replaceSources, itemData, itemCollections, collectionNames, sortedCollections, collectionPath,
  inCollection, collectionIconNode, updateFilters, render, actionStatus, successStatus,
};

dragController = createDragController({
  $, element, state, inCollection, movePatch, removeFromViewPatch, changeItem,
  orderedChildren: parent => collectionsController.orderedChildren(parent),
  moveCollection: (...args) => collectionsController.moveCollection(...args),
  navigationScrollerAt: point => collectionsController.navigationScrollerAt(point),
  libraryScroller: () => workspaceNavigation?.libraryScroller(),
  updateDragNavigation: event => workspaceNavigation?.updateDragNavigation(event),
});

collectionsController = createCollectionsController({
  ...shared, titleOrder, loadShareModule, getServerCapabilities: () => serverCapabilities, setCsrfToken,
  collectionCount, collectionSelect, matchesArchive, renderIconPicker,
  refreshIconPreview: () => iconController.refreshIconPreview(),
  appearanceFor, paletteFor, applyAppearance, getCurrentStyle: () => themeController.currentStyle,
  attachMenu, setupDropTarget: dragController.setupDropTarget, setupCollectionDrag: dragController.setupCollectionDrag,
  renderLinkedPlaylists: collection => playlistController?.renderLinkedPlaylists(collection),
  openPlaylistLink: name => playlistController?.openPlaylistLink(name),
  openShareDialog: name => settingsController?.openShareDialog(name),
  refreshLibrary: () => workspaceNavigation?.refresh(),
  showTrash, saveDraft, persistDrafts, undoStatus,
});

videoPlayer = createVideoPlayer({
  libraryScroller: () => workspaceNavigation?.libraryScroller(),
  cards, element, youtubeVideoId, externalButton: (...args) => viewerRenderer.externalButton(...args), render,
});

viewerRenderer = createViewerRenderer({
  ...shared, cards, rows, search, count, empty, categories, impactColors, titleOrder,
  pendingArchives, pendingImpacts, searchTextCache, cardLayoutObserver, lazyPreviewObserver,
  nativeFetch, matchesArchive, collectionCount, invalidateCollectionIndexes, collectionMetaSignature,
  localPath, resolvedLocalPath, setSavedImage, webLink, youtubeVideoId,
  membershipInView, changeItem, openMoveDialog, openEditor, saveDraft,
  editorSaveState: (...args) => editorController.editorSaveState(...args),
  openImageViewer: (...args) => imageViewer.openImageViewer(...args),
  videoPlayer, attachMenu, setupCardDrag: dragController.setupCardDrag,
  cancelCurrentDrag: () => dragController.cancelCurrentDrag(),
  chooseCollection: collectionsController.chooseCollection, drawTreeContext: collectionsController.drawTreeContext,
  renderCollectionTrash: collectionsController.renderCollectionTrash,
  renderCollectionsOverview: collectionsController.renderCollectionsOverview,
  syncPlaylistBadge: (...args) => playlistController?.syncPlaylistBadge(...args),
  openCapture: opts => captureController.openCapture(opts),
  openSettingsAt: section => settingsController.openSettingsAt(section),
  preferredVideoTitleLanguage: () => preferredVideoTitleLanguage(localStorage),
});

imageViewer = createImageViewer({
  $, resolvedLocalPath:viewerRenderer.resolveFullImage, copyImage:viewerRenderer.copyImage,
  videoThumbnail:viewerRenderer.videoThumbnail,
  applyCrop:readOnlyViewer ? null : (...args) => editorController.applyImageCrop(...args),
});

editorController = createEditorController({
  ...shared, editor, fields, paletteFor, localPath, resolvedLocalPath, setSavedImage, youtubeVideoId,
  entryProjection, activeEntryImages: viewerRenderer.activeEntryImages, showOverview, sourceLink: viewerRenderer.sourceLink,
  updateDraftPreview: viewerRenderer.updateDraftPreview, refreshSavedPreview: viewerRenderer.refreshSavedPreview,
  openImageViewer: imageViewer.openImageViewer,
  copySingleImage: viewerRenderer.copySingleImage,
  videoThumbnail: viewerRenderer.videoThumbnail,
  readCaptureImage: file => captureController.readCaptureImage(file),
  syncWorkspaceLayout: () => workspaceNavigation?.syncWorkspaceLayout(),
  updatePlaylistRefreshStatus, checkScheduledPlaylistRefresh,
});

workspaceNavigation = createWorkspaceNavigation({
  $, storage: localStorage, editor, browserLocalViewer,
  onPullRefresh: readOnlyViewer ? null : () => refreshLibrary({
    online: navigator.onLine !== false,
    sync: () => browserLocalViewer ? window.__inntakeRefreshGitHub?.() : canonicalConnectController?.refreshConnected(),
    reload: async () => {
      const loaded = await loadCatalog(true);
      if (catalogError) throw Error('Could not read the library.');
      return loaded !== false;
    },
  }),
  arrangeCollectionColumns: collectionsController.arrangeCollectionColumns,
  revealSelectedCollection: collectionsController.revealSelectedCollection,
  scheduleTitleFit: collectionsController.scheduleTitleFit,
  isDraggingItem: () => Boolean(draggingItem), isDraggingCollection: () => Boolean(draggingCollection),
  isTouchDragActive: () => dragController.touchDragActive,
  isInlineCollectionSearchOpen: () => collectionsController.isInlineCollectionSearchOpen,
  hasCancelCurrentDrag: () => dragController.hasCancelCurrentDrag,
});

playlistController = createPlaylistController({
  $, storage: localStorage, isReadOnly: () => globalThis.inntakeViewerCapabilities?.readOnly === true,
  getLinkedPlaylists: () => linkedPlaylists, itemCollections, youtubeVideoId, libraryFetch, loadCatalog,
  chooseCollection: collectionsController.chooseCollection, actionStatus, successStatus, element,
  sourceLink: viewerRenderer.sourceLink, attachMenu, enableBackdropDismiss,
});

captureController = createCaptureController({
  ...shared, search, sessionStorage, changeItem, openEditor, undoStatus,
  requestPlaylistChange: playlistController.requestPlaylistChange,
  preferredVideoTitleLanguage: () => preferredVideoTitleLanguage(localStorage), enableBackdropDismiss,
});

settingsController = createSettingsController({
  ...shared, loadShareModule, getServerCapabilities: () => serverCapabilities, setCsrfToken,
  getCanonicalConnectController: () => canonicalConnectController,
});

for (const [key, , label] of categories) {
  const option = element('option', '', label);
  option.value = key;
  fields.category.append(option);
  $('#capture-category').append(option.cloneNode(true));
}

window.addEventListener('beforeunload', event => {
  if (drafts.size || saving || pendingArchives.size || pendingImpacts.size) { event.preventDefault(); event.returnValue = ''; }
});
window.addEventListener('inntake-service-capabilities', event => {
  if (globalThis.inntakeViewerCapabilities?.readOnly === true) return;
  state.browserSharingAvailable = event.detail?.collectionSharing === true;
  if (state.browserSharingAvailable) settingsController.maybeResumePendingShare();
});

const requestedReference = browserLocalViewer ? new URLSearchParams(location.search).get('item') : null;
let requestedItem = requestedReference ? resolveEntryReference(requestedReference) || requestedReference : null;

async function loadCatalog(manual = false, {allowCollectionSave = false} = {}) {
  const busy = () => saving || captureSaving || iconSaving || (organizing && !allowCollectionSave) ||
    draggingItem || draggingCollection || document.querySelector('.collection-menu[open]') ||
    pendingArchives.size || pendingImpacts.size;
  if (loading || busy()) return false;
  loading = true;
  const sourceSnapshot = sources, annotationSnapshot = annotations, collectionSnapshot = collectionIconRevision;
  try {
    const response = await libraryFetch('/api/catalog', {cache: 'no-store'});
    if (!response.ok) throw new Error(browserLocalViewer
      ? (await response.json()).error || 'Could not read your browser library.'
      : 'Could not load the library. Keep the launcher window open and try Refresh.');
    const catalog = await response.json();
    // Ignore stale responses if a local mutation replaced sources/annotations/revision in flight.
    if (sources !== sourceSnapshot || annotations !== annotationSnapshot || collectionIconRevision !== collectionSnapshot) return false;
    if (!browserLocalViewer && catalog.syncStatus !== undefined) showSyncState(catalog.syncStatus);
    collectionRenameAvailable = catalog.capabilities?.collectionRename === true;
    libraryId = catalog.libraryId;
    updateCaptureButtons();
    if (!(globalThis.inntakeViewerCapabilities?.readOnly === true) && !draftsLoaded) {
      draftsLoaded = true;
      try {
        const saved = JSON.parse(localStorage.getItem(`personal-library-drafts-${libraryId}`) || '[]');
        for (const [id, draft] of saved) if (draft && typeof draft === 'object') drafts.set(id, draft);
        recoveredDraftNoticePending = drafts.size > 0;
      } catch { actionStatus('A saved browser draft could not be read. Existing library files are unaffected.'); }
    }
    if (busy()) return false;
    const restoreStateChanged = browserLocalViewer && !sources.length && (finishingRestore || catalogError || !catalogAvailable || deviceSnapshotPresent !== (catalog.deviceSnapshotPresent === true));
    catalogAvailable = true;
    catalogError = false;
    deviceSnapshotPresent = catalog.deviceSnapshotPresent === true;
    finishingRestore = false;
    restorePreview.catalogAccepted(catalog);
    if (catalogVersion === catalog.version && !manual) { if (restoreStateChanged) render(); return; }
    catalogVersion = catalog.version;
    addressCaptureMode = catalog.addressCaptureMode === 'instant' ? 'instant' : 'ask';
    addressCaptureCollectionId = catalog.addressCaptureCollectionId || '';
    deletedCollections = catalog.deletedCollections || [];
    collectionIds = catalog.collectionIds || {};
    publicationStates = catalog.publicationStates || {};
    const sharedRepositories = catalog.sharedRepositories || {};
    if ($('#shared-collections')._repositoriesKey !== JSON.stringify([sharedRepositories, collectionIds])) renderSharedRepositories(sharedRepositories);
    currentSharedRepositories = sharedRepositories;
    const previousEditing = editing && {...editing};
    replaceSources(catalog.sources);
    annotations = catalog.items;
    collectionParents = catalog.collectionParents || {};
    pinnedCollections = catalog.pinnedCollections || [];
    playlistCollections = catalog.playlistCollections || [];
    collectionAppearance = catalog.collectionAppearance || {};
    collectionOrder = catalog.collectionOrder || [];
    linkedPlaylists = catalog.youtubePlaylists || [];
    if (typeof updatePlaylistRefreshStatus === 'function') updatePlaylistRefreshStatus();
    if (typeof checkScheduledPlaylistRefresh === 'function') void checkScheduledPlaylistRefresh();
    collectionIcons = catalog.collectionIcons || {};
    collectionIconRevision = catalog.collectionIconsRevision ?? null;
    const warning = $('#catalog-warning');
    warning.hidden = !catalog.errors.length;
    warning.textContent = catalog.errors.map(error => `${error.path}: ${error.error}`).join('\n');
    if (editing) {
      const previous = previousEditing;
      editing = sources.find(source => source.id === editing.id) || editing;
      if (editing.title !== previous.title) $('#editor-title').textContent = entryProjection(editing).title;
      if ($('#entry-context').open && (editing.title !== previous.title || editing.summary !== previous.summary || ['title', 'description', 'image'].some(key => editing.linkPreview?.[key] !== previous.linkPreview?.[key]))) {
        showOverview(editing);
      }
      if (annotations[editing.id]) refreshCleanEditor(editing);
    }
    updateFilters();
    render();
    if (recoveredDraftNoticePending) { recoveredDraftNoticePending = false; showRecoveredDrafts(); }
    if (requestedItem) {
      const source = sources.find(item => item.id === requestedItem);
      requestedItem = null;
      if (source) await openEditor(source);
      else actionStatus('This item is unavailable in this browser.');
    }
  } catch (error) {
    catalogError = true;
    finishingRestore = false;
    if (!sources.length) render();
    if (!catalogAvailable) count.textContent = 'Library unavailable';
    actionStatus(error.message);
  } finally { loading = false; window.dispatchEvent(new Event('inntake-viewer-ready')); }
}

$('#refresh').addEventListener('click', () => loadCatalog(true));

let initialStyle;
try { initialStyle = localStorage.getItem(styleKey); } catch {}
selectLibraryStyle(initialStyle);
loadCatalog();

if (browserLocalViewer && !(globalThis.inntakeViewerCapabilities?.readOnly === true)) {
  const refresh = createCatalogRefresh(loadCatalog);
  window.addEventListener('storage', event => { if (event.key === null || event.key === 'inntake-local-library-v1') refresh.queue(); });
  window.addEventListener('inntake-metadata-saved', refresh.queue);
  window.addEventListener('inntake-library-imported', () => { refresh.imported(); settingsController.maybeResumePendingShare(); });
} else if (!(globalThis.inntakeViewerCapabilities?.readOnly === true)) {
  window.addEventListener('inntake-library-imported', () => { loadCatalog(true); settingsController.maybeResumePendingShare(); });
  setInterval(() => { if (!document.hidden) loadCatalog(); }, 3500);
  ensureServerCapabilities().then(caps => {
    if (!caps.accessServer) return;
    import('../github/github-connect.js').then(mod => mod.initCanonicalGitHubConnect({
      onSyncImported: () => loadCatalog(true),
      getCsrfToken: () => serverCapabilities?.csrfToken || null,
      setCsrfToken,
    })).then(ctrl => { canonicalConnectController = ctrl; settingsController.maybeResumePendingShare(); }).catch(() => {});
  });
}

window.addEventListener('focus', () => loadCatalog());

// Dispose plaintext and playback before BFCache/history can retain the page view.
if (globalThis.inntakeViewerCapabilities?.readOnly === true) window.inntakeDisposeReadOnlyViewer = () => {
  for (const controller of [
    videoPlayer, imageViewer, themeController, workspaceNavigation, actionMenus, playlistController,
    iconController, dragController, captureController, editorController, collectionsController,
    viewerRenderer, settingsController,
  ]) controller.dispose();
  cardLayoutObserver.disconnect();
  lazyPreviewObserver?.disconnect();
  offlineImageRetries.clear();
  sources = []; annotations = {}; drafts.clear(); editing = null;
  cards.replaceChildren(); rows.replaceChildren(); fields.body.value = '';
  $('#entry-overview').replaceChildren(); $('#entry-media').replaceChildren();
  editor.hidden = true;
};
