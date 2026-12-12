import {captureBatchLinks} from './capture-batch.js';
import {savedLinkRequest} from './save-route.js';
import {createRestorePreview} from './restore-preview.js';
import {createFloatingPlayer} from './floating-player.js';
import {readClipboardHTML,clipboardImage,validateClipboardBlocks} from './entry-clipboard.js';
import {resolveLocalEntryReference,planEntryLink,entryLinkInfo} from './entry-links.js';
import {createCollectionSearch,collectionSearchRows,matchingCollections} from './collection-search.js';
import {createEntryImageEditor} from './entry-image-editor.js';
import {entryImages, renderEntryGallery, followEntryImageAspect, imageMarker,imageMarkdown,validateEditorImageBlob} from './entry-images.js';
import {renderEntryReference,resolveEntryReference} from './entry-reference.js';
// Capabilities are selected before importing this renderer. Public shares never
// import the owner adapter, IndexedDB, authentication or synchronization modules.
const readOnlyViewer = document.documentElement.hasAttribute('data-readonly-share');
Object.defineProperty(globalThis,'inntakeViewerCapabilities',{value:Object.freeze({readOnly:readOnlyViewer,refreshPublicationBadge:updatePublicationBadge}),writable:false,configurable:false});
const memoryPreferences = () => { const values = new Map(); return {getItem:key=>values.get(key)??null,setItem:(key,value)=>values.set(key,String(value)),removeItem:key=>values.delete(key)}; };
const localStorage = (globalThis.inntakeViewerCapabilities?.readOnly === true) ? memoryPreferences() : globalThis.localStorage;
const sessionStorage = (globalThis.inntakeViewerCapabilities?.readOnly === true) ? memoryPreferences() : globalThis.sessionStorage;
const browserLocalViewer = document.documentElement.hasAttribute('data-browser-local');
const nativeFetch = window.fetch.bind(window);
let imageToolsPromise;
const imageTools = () => imageToolsPromise ||= import('./image-tools.js');
let serverCapabilities = null;
let serverCapabilitiesPromise = null;

async function ensureServerCapabilities(refreshSession = false) {
  if (browserLocalViewer) return { accessServer: false, csrfToken: null, health: null };
  if (serverCapabilities && !refreshSession) return serverCapabilities;
  if (!serverCapabilitiesPromise || refreshSession) {
    serverCapabilitiesPromise = (async () => {
      let health = null;
      let accessServer = false;
      let csrfToken = null;
      try {
        const res = await nativeFetch('/api/health', { cache: 'no-store', credentials: 'same-origin' });
        if (res.ok) {
          health = await res.json().catch(() => null);
          accessServer = health?.app === 'inntake-library-access';
        }
      } catch {}
      if (accessServer) {
        try {
          const sess = await nativeFetch('/api/auth/session', { cache: 'no-store', credentials: 'same-origin' });
          if (sess.ok) {
            const data = await sess.json().catch(() => null);
            csrfToken = data?.csrfToken || null;
          }
        } catch {}
      }
      serverCapabilities = { accessServer, csrfToken, health };
      return serverCapabilities;
    })();
  }
  return serverCapabilitiesPromise;
}

async function canonicalFetch(input, init = {}) {
  const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url, location.href);
  if (url.origin !== location.origin || !url.pathname.startsWith('/api/')) {
    return nativeFetch(input, init);
  }
  const method = (init.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase();
  const caps = await ensureServerCapabilities();
  if (!caps.accessServer) return nativeFetch(input, init);
  const headers = new Headers(init.headers || (input instanceof Request ? input.headers : undefined));
  const mutating = !['GET', 'HEAD', 'OPTIONS'].includes(method);
  if (mutating) {
    if (!caps.csrfToken) await ensureServerCapabilities(true);
    if (serverCapabilities?.csrfToken && !headers.has('X-CSRF-Token')) {
      headers.set('X-CSRF-Token', serverCapabilities.csrfToken);
    }
  }
  let response = await nativeFetch(input, { ...init, headers, credentials: 'same-origin' });
  if (mutating && response.status === 403) {
    const err = await response.clone().json().catch(() => null);
    if (err?.code === 'csrf_failed') {
      const refreshed = await ensureServerCapabilities(true);
      if (refreshed.csrfToken) {
        headers.set('X-CSRF-Token', refreshed.csrfToken);
        response = await nativeFetch(input, { ...init, headers, credentials: 'same-origin' });
      }
    }
  }
  if (mutating && response.ok && !url.pathname.startsWith('/api/github/') && !url.pathname.startsWith('/api/auth/')) {
    window.dispatchEvent(new Event('inntake-local-edit'));
  }
  return response;
}

const libraryFetch = (globalThis.inntakeViewerCapabilities?.readOnly === true) ? window.inntakeReadOnlyFetch : browserLocalViewer ? window.inntakeLocalFetch : canonicalFetch;
const categories = [
  ['idea', 'Ideas', 'Ideas'],
  ['consideration', 'Important', 'Important notes / considerations'],
  ['question', 'Questions', 'Questions'],
  ['todo', 'Todos', 'Todos'],
  ['resource', 'Resources', 'Resources'],
  ['reference', 'References', 'References'],
  ['bookmark', 'Bookmarks', 'Bookmarks'],
  ['project-log', 'Project logs', 'Project logs']
];
const $ = selector => document.querySelector(selector);
const cards = $('#cards');
// Size grid spans to each card so sorted items flow across the top, then down.
// Observe natural card heights to also handle image loads and editor resizing.
const cardLayoutObserver = new ResizeObserver(entries => {
  const updates = [];
  for (const entry of entries) {
    const { target } = entry;
    const height = entry.borderBoxSize?.[0]?.blockSize ?? target.getBoundingClientRect().height;
    if (!height) continue;
    const span = `span ${Math.ceil(height) + 16}`;
    if (target.style.gridRowEnd !== span) updates.push([target, span]);
  }
  for (const [target, span] of updates) target.style.gridRowEnd = span;
});
const rows = $('#rows');
const search = $('#search');
const count = $('#count');
const empty = $('#empty');
const restorePreview = createRestorePreview({anchor: empty, enabled: browserLocalViewer && !readOnlyViewer});
const editor = $('#editor');
const fields = Object.fromEntries(['category', 'collections', 'body', 'core', 'impact'].map(key => [key, $(`#edit-${key}`)]));
let sources = [];
let catalogAvailable = false, catalogError = false, deviceSnapshotPresent = false, finishingRestore = false;
// Keep references held by card actions current when the catalog returns new objects.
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
let annotations = {};
let collectionIds = {};
let collectionRenameAvailable = false;
let currentSharedRepositories = {};
let publicationStates={};
let activeCategory = '';
let shareModulePromise = null;
let browserSharingAvailable = !browserLocalViewer;
window.addEventListener('inntake-service-capabilities', event => {
  if ((globalThis.inntakeViewerCapabilities?.readOnly === true)) return;
  browserSharingAvailable = event.detail?.collectionSharing === true;
  if (browserSharingAvailable) maybeResumePendingShare();
});
let canonicalConnectController = null;
function loadShareModule() {
  return shareModulePromise ??= import('./shared-collections.js');
}
let view = 'cards';
let cardSize = window.matchMedia('(max-width: 700px)').matches ? 'compact' : 'medium';
let preferenceCollection = null;
let editing = null;
let activeVideo = null;
let editorRevision = null;
let editorBaseline = null;
let itemMutationInFlight = null;
let saving = false;
let autosaveTimer;
let saveInFlight = null;
let editorTransition = 0;
let catalogVersion = null;
let libraryId = null;
let collectionSelectionLoaded = false;
let loading = false;
let draftsLoaded = false;
let recoveredDraftNoticePending = false;
let actionStatusTimer;
const drafts = new Map();
const pendingArchives = new Set();
const pendingImpacts = new Set();
const impactColors = ['#fffbdc', '#fff1ad', '#ffe16a', '#ffc13d', '#ff9c35', '#ff7634', '#f35032', '#e34536'];
const titleOrder = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });

function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
}

function localPath(path) {
  if (typeof path !== 'string' || !/^(entries|sources)\//.test(path)) return null;
  if (path.split('/').some(part => !part || part === '.' || part === '..') || /[\\?#:]/.test(path)) return null;
  if (browserLocalViewer) return window.inntakeLocalMarkdownUrl(path);
  return '/files/' + path.split('/').map(encodeURIComponent).join('/');
}

async function resolvedLocalPath(path, thumbnail = false) {
  if (browserLocalViewer && typeof window.inntakeImageUrl === 'function') {
    const url = await window.inntakeImageUrl(path, {thumbnail});
    if (url) return url;
  }
  return localPath(path);
}

const pendingImageLoads = new WeakMap();
const offlineImageRetries = new Map();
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

function setSavedImage(image, path, {thumbnail = true, lazy = true, fallback = null} = {}) {
  offlineImageRetries.delete(image);
  const request = {};
  image._savedImageRequest = request;
  image.decoding = 'async';
  image.loading = lazy ? 'lazy' : 'eager';
  image.style.aspectRatio = '16 / 9';
  const start = async () => {
    pendingImageLoads.delete(image);
    let url;
    try { url = path ? await resolvedLocalPath(path, thumbnail) : null; } catch {}
    if (!(globalThis.inntakeViewerCapabilities?.readOnly === true) && !url && fallback && typeof window.inntakeRemoteThumbnailUrl === 'function') {
      try { url = await window.inntakeRemoteThumbnailUrl(fallback); } catch {}
    }
    if (!(globalThis.inntakeViewerCapabilities?.readOnly === true) && !url && fallback && navigator.onLine !== false) url = fallback;
    if (image._savedImageRequest !== request) return;
    if (!url) {
      if (fallback && navigator.onLine === false) {
        for (const pending of offlineImageRetries.keys()) if (!pending.isConnected) offlineImageRetries.delete(pending);
        offlineImageRetries.set(image, start);
      }
      image.alt ||= 'Image unavailable on this device'; return;
    }
    offlineImageRetries.delete(image);
    image.addEventListener('load', () => { image.style.aspectRatio = ''; }, {once: true});
    image.src = url;
  };
  if (lazy && lazyPreviewObserver) {
    pendingImageLoads.set(image, start);
    lazyPreviewObserver.observe(image);
  } else start();
}

function webLink(value) {
  try {
    const url = new URL(value);
    return ['https:', 'http:'].includes(url.protocol) ? url : null;
  } catch { return null; }
}

function youtubeVideoId(value) {
  const url = webLink(value);
  if (!url) return null;
  const host = url.hostname.toLowerCase().replace(/^(www\.|m\.)/, '');
  let id;
  if (host === 'youtu.be') id = url.pathname.split('/')[1];
  else if (host === 'youtube.com' || host === 'youtube-nocookie.com') {
    id = url.pathname === '/watch' ? url.searchParams.get('v') : /^\/(?:shorts|embed|live)\/([^/]+)/.exec(url.pathname)?.[1];
  }
  return typeof id === 'string' && /^[A-Za-z0-9_-]{11}$/.test(id) ? id : null;
}

function itemData(source) {
  return { body: source.fullText || '', category: source.category ?? 'reference', collection: source.collection || '', notes: '', strengths: '', limitations: '', archived: false, trashed: false, core: false, impact: null, revision: null, ...annotations[source.id] };
}

function matchesArchive(source) {
  const mode = $('#archive-filter').value;
  const item = itemData(source);
  if (item.trashed || mode === 'trash') return Boolean(item.trashed) && mode === 'trash';
  return mode === 'all' || Boolean(item.archived) === (mode === 'archived');
}

function compareSources(a, b) {
  const mode = $('#sort-by').value;
  const id = titleOrder.compare(a.id, b.id);
  const date = (Date.parse(a.addedAt) || 0) - (Date.parse(b.addedAt) || 0);
  if (mode === 'core' && itemData(a).core !== itemData(b).core) return itemData(a).core ? -1 : 1;
  if (mode === 'updated') return (Date.parse(b.updatedAt) || 0) - (Date.parse(a.updatedAt) || 0) || id;
  if (mode === 'oldest') return date || id;
  if (mode === 'az') return titleOrder.compare(a.title, b.title) || id;
  if (mode === 'za') return titleOrder.compare(b.title, a.title) || id;
  if (mode === 'category') return titleOrder.compare(itemData(a).category, itemData(b).category) || titleOrder.compare(a.title, b.title) || id;
  if (mode === 'impact-high' || mode === 'impact-low') {
    const first = itemData(a).impact ?? null;
    const second = itemData(b).impact ?? null;
    if (first === null && second !== null) return 1;
    if (second === null && first !== null) return -1;
    if (first !== second) return mode === 'impact-high' ? second - first : first - second;
  }
  return -date || -id;
}

function impactControl(source) {
  if ((globalThis.inntakeViewerCapabilities?.readOnly === true)) return element('span');
  const current = itemData(source).impact ?? null;
  const select = element('select', 'impact-score');
  select.title = 'Impact: NA or 0–7';
  select.setAttribute('aria-label', `Impact for ${source.id}`);
  select.style.backgroundColor = current === null ? '#ffffff' : impactColors[current];
  select.disabled = pendingImpacts.has(source.id);
  for (const value of [null, 0, 1, 2, 3, 4, 5, 6, 7]) {
    const option = element('option', '', value === null ? 'NA' : String(value));
    option.value = value === null ? '' : String(value);
    option.style.backgroundColor = value === null ? '#ffffff' : impactColors[value];
    option.style.color = '#171717';
    select.append(option);
  }
  select.value = current === null ? '' : String(current);
  select.addEventListener('change', async () => {
    if (drafts.has(source.id)) {
      if (!await saveDraft(source)) {
        select.value = current === null ? '' : String(current);
        await openEditor(source);
        editorSaveState('Notes could not be saved. Retry saving before changing impact.', true);
        return;
      }
    }
    const impact = select.value === '' ? null : Number(select.value);
    pendingImpacts.add(source.id);
    select.disabled = true;
    actionStatus('');
    try {
      const response = await libraryFetch(`/api/items/${source.id}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ revision: itemData(source).revision, impact }) });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error || 'Could not save impact.');
      if (result.item.impact !== impact) throw new Error('Restart the library launcher to enable impact scores, then refresh.');
      annotations[source.id] = result.item;
      if (result.source) replaceSources(sources.map(value => value.id === source.id ? result.source : value));
      pendingImpacts.delete(source.id);
      render();
      successStatus(`Impact saved: ${impact === null ? 'NA' : impact}.`);
    } catch (error) {
      select.value = current === null ? '' : String(current);
      actionStatus(error.message);
    } finally {
      pendingImpacts.delete(source.id);
      select.disabled = false;
    }
  });
  return select;
}

function actionStatus(text, timeout = 0) {
  clearTimeout(actionStatusTimer);
  const status = $('#action-status');
  status.onpointerenter=status.onpointerleave=status.onfocusin=status.onfocusout=null;
  status.textContent = text;
  status.hidden = !text;
  if (text && timeout) actionStatusTimer = setTimeout(() => actionStatus(''), timeout);
}
function isDraftEquivalentToSaved(source, draft) {
  if (!source || !annotations[source.id] || !draft || typeof draft !== 'object' || Array.isArray(draft)) return false;
  const saved = itemData(source);
  if (saved.trashed || typeof draft.body !== 'string') return false;
  const allowed = ['body', 'category', 'collections', 'collection', 'core', 'impact', 'revision'];
  const keys = Object.keys(draft);
  if (!keys.length || keys.some(key => !allowed.includes(key))) return false;
  const a = editorSnapshot(saved);
  const b = editorSnapshot(draft);
  return a.body === b.body && a.category === b.category && a.core === b.core && a.impact === b.impact
    && a.collections.length === b.collections.length && a.collections.every((name, index) => name === b.collections[index]);
}
function showRecoveredDrafts() {
  if (!drafts.size || globalThis.inntakeViewerCapabilities?.readOnly === true) return;
  let pruned = false;
  for (const [id, draft] of [...drafts]) {
    const source = sources.find(item => item.id === id);
    if (source && isDraftEquivalentToSaved(source, draft)) {
      drafts.delete(id);
      pruned = true;
    }
  }
  if (pruned && typeof localStorage?.setItem === 'function') {
    try { if (typeof persistDrafts === 'function') persistDrafts(); } catch {}
  }
  if (!drafts.size) return;
  const available = sources.filter(source => drafts.has(source.id) && !itemData(source).trashed);
  const unavailable = drafts.size - available.length;
  const title = source => source.title || 'Untitled entry';
  const message = available.length === 1 ? `Recovered an unsaved draft for “${title(available[0])}”.`
    : available.length ? `Recovered ${available.length} unsaved drafts.` : '';
  const retained = unavailable ? `${unavailable} ${unavailable === 1 ? 'draft for a missing or deleted entry is' : 'drafts for missing or deleted entries are'} still kept on this device.` : '';
  actionStatus([message, retained].filter(Boolean).join(' '));
  const status = $('#action-status');
  if (available.length) {
    let choice;
    if (available.length > 1) {
      choice = element('select'); choice.setAttribute('aria-label', 'Recovered draft entry');
      for (const source of available) { const option = element('option', '', title(source)); option.value = source.id; choice.append(option); }
      status.append(document.createTextNode(' '), choice);
    }
    const review = element('button', 'secondary-action', 'Review'); review.type = 'button';
    review.addEventListener('click', async () => {
      const id = choice ? choice.value : available[0].id;
      const source = sources.find(item => item.id === id);
      if (!source || itemData(source).trashed) { showRecoveredDrafts(); return; }
      if (await openEditor(source)) actionStatus('');
    });
    status.append(document.createTextNode(' '), review);
  }
  const dismiss = element('button', 'secondary-action', 'Dismiss'); dismiss.type = 'button';
  dismiss.addEventListener('click', () => actionStatus(''));
  status.append(document.createTextNode(' '), dismiss);
}
function successStatus(text) { actionStatus(text, 2000); }
function undoStatus(text,undoAction){actionStatus(text);const status=$('#action-status'),undo=element('button','secondary-action','Undo');const remaining=6500;
  const schedule=()=>{clearTimeout(actionStatusTimer);if(status.contains(undo))actionStatusTimer=setTimeout(()=>actionStatus(''),remaining);};
  undo.addEventListener('click',()=>{actionStatus('');undoAction();});status.append(document.createTextNode(' '),undo);status.onpointerenter=status.onfocusin=()=>clearTimeout(actionStatusTimer);status.onpointerleave=status.onfocusout=schedule;schedule();
}


function archiveButton(source) {
  const archived = itemData(source).archived;
  const button = element('button', 'edit-button', archived ? 'Restore' : 'Archive');
  button.setAttribute('aria-label', `${archived ? 'Restore' : 'Archive'} ${source.id}`);
  button.disabled = pendingArchives.has(source.id);
  button.addEventListener('click', async () => {
    if (drafts.has(source.id)) {
      if (!await saveDraft(source)) {
        await openEditor(source);
        editorSaveState('Notes could not be saved. Retry saving before archiving or restoring.', true);
        return;
      }
    }
    pendingArchives.add(source.id);
    button.disabled = true;
    actionStatus('');
    try {
      const response = await libraryFetch(`/api/items/${source.id}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ revision: itemData(source).revision, archived: !archived }) });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error || 'Could not update this item.');
      if (result.item.archived !== !archived) throw new Error('Restart the library launcher to enable archiving, then refresh this page.');
      annotations[source.id] = result.item;
      if (result.source) replaceSources(sources.map(value => value.id === source.id ? result.source : value));
      pendingArchives.delete(source.id);
      updateFilters();
      render();
      successStatus(`“${source.title}” ${archived ? 'restored' : 'archived'}.`);
    } catch (error) {
      actionStatus(error.message);
    } finally {
      pendingArchives.delete(source.id);
      button.disabled = false;
    }
  });
  return button;
}

function dot(category) {
  const node = element('span', 'dot');
  node.style.backgroundColor = `var(--${categories.some(([key]) => key === category) ? category : 'reference'})`;
  node.setAttribute('aria-hidden', 'true');
  return node;
}

function sourceLink(source, text) {
  const url = webLink(source.url);
  // A card's web link must not parse the saved library or decode an image.
  // Browser-local files are resolved only when the user opens them.
  const path = !url && !browserLocalViewer ? localPath(source.path) : null;
  const pendingPath = browserLocalViewer && typeof source.path === 'string' && /^(entries|sources)\//.test(source.path);
  const link = element(url || path || pendingPath ? 'a' : 'span', '', text);
  if (url || path || pendingPath) {
    link.href = url ? url.href : path || '#';
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    if (!url && !path && pendingPath) link.addEventListener('click', async event => {
      if (link.getAttribute('href') !== '#') return;
      event.preventDefault();
      // Open while the click gesture is active; IndexedDB resolution happens next.
      const opened = window.open('about:blank', '_blank');
      if (opened) opened.opener = null;
      try {
        const full = await resolvedLocalPath(source.path);
        if (!full) throw Error('This file has not downloaded yet.');
        link.href = full;
        if (opened) opened.location.href = full;
        else actionStatus('File ready. Tap again to open it.');
      } catch (error) { opened?.close(); actionStatus(error.message || 'Could not open this file.'); }
    });
  }
  return link;
}

function editButton(source) {
  const button = element('button', 'edit-button', (globalThis.inntakeViewerCapabilities?.readOnly === true) ? 'Read note' : 'Notes / edit');
  button.setAttribute('aria-label', `Edit ${source.id}`);
  button.addEventListener('click', () => openEditor(source));
  return button;
}

const iconPaths = {
  grid: ['All items', 'M3 3h7v7H3ZM14 3h7v7h-7ZM3 14h7v7H3ZM14 14h7v7h-7Z'],
  folder: ['Folder', 'M3 7V5h6l2 2h10v13H3Z'],
  cpu: ['Electronics', 'M7 7h10v10H7Z M10 10h4v4h-4Z M9 3v4m6-4v4m-6 10v4m6-4v4M3 9h4m-4 6h4m10-6h4m-4 6h4'],
  bolt: ['Energy', 'm13 2-9 12h7l-1 8 10-13h-8Z'],
  code: ['Programming', 'm8 6-6 6 6 6m8-12 6 6-6 6m-3-15-2 18'],
  book: ['Reading', 'M12 5v15M3 4c3-1 6-1 9 1 3-2 6-2 9-1v15c-3-1-6-1-9 1-3-2-6-2-9-1Z'],
  bulb: ['Ideas', 'M9 18h6m-6 3h6M8 14a7 7 0 1 1 8 0l-1 3H9Z'],
  film: ['Video', 'M3 3h18v18H3Zm0 6h18M3 15h18M8 3v18m8-18v18'],
  tool: ['Making', 'M14 6a5 5 0 0 0-6 6L2 18l4 4 6-6a5 5 0 0 0 6-6l-4 2-2-2Z'],
  leaf: ['Nature', 'M20 3C8 2 2 8 5 16c8 5 16-1 15-13ZM4 21l11-11'],
  heart: ['Personal', 'M20 5c-3-3-7-1-8 2-1-3-5-5-8-2-5 5 1 10 8 16C19 15 25 10 20 5Z'],
  briefcase: ['Work', 'M3 7h18v14H3ZM8 7V3h8v4M3 12c6 3 12 3 18 0m-9 0v4'],
  compass: ['Exploration', 'M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0Zm-6-3-2 5-4 1 2-5Z'],
  globe: ['Web', 'M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0ZM3 12h18M12 3c-5 5-5 13 0 18 5-5 5-13 0-18Z'],
  note: ['Notes', 'M5 3h11l4 4v14H5Zm10 0v5h5M8 12h8m-8 4h6'],
  image: ['Images', 'M3 3h18v18H3Zm0 14 6-7 5 5 3-3 4 5M16 7h1'],
  music: ['Music', 'M9 18V5l12-2v13M9 8l12-2M9 18c0 4-7 4-7 0s7-4 7 0Zm12-2c0 4-7 4-7 0s7-4 7 0Z'],
  home: ['Home', 'm2 11 10-9 10 9M5 9v12h14V9m-10 12v-8h6v8'],
  star: ['Favorites', 'm12 2 3 6 7 1-5 5 1 7-6-3-6 3 1-7-5-5 7-1Z'],
};
let lucideIcons = {}, lucideTags = {};
let iconLibraryLoaded = false;
let iconResultLimit = 80;
let collectionIcons = {};
let collectionIconRevision = null;
let pickerIcon = null;
let iconSaving = false;

function suggestedIcon(name) {
  const rules = [
    [/plc|electro|elektr|automation|otomasyon|arduino|circuit|devre/i, 'cpu'],
    [/program|code|software|yazılım|yazilim|app\b/i, 'code'],
    [/video|youtube|watch|izle/i, 'film'], [/read|book|kitap|oku/i, 'book'],
    [/idea|fikir/i, 'bulb'], [/music|müzik|muzik|mp3|audio|dac|sound/i, 'music'],
    [/design|tasarım|tasarim|image|photo|foto/i, 'image'],
    [/garden|nature|bahçe|bahce|plant/i, 'leaf'], [/home|ev\b/i, 'home'],
    [/work|business|iş\b/i, 'briefcase'], [/research|explor|araştır|tactical|map|harita|travel/i, 'compass'],
    [/note|notlar/i, 'note'], [/tool|diy|maker|repair/i, 'tool'],
  ];
  return 'icon:' + (rules.find(([test]) => test.test(name))?.[1] || 'folder');
}

function collectionIconNode(name, override = undefined) {
  const value = override === undefined ? collectionIcons[name] || suggestedIcon(name) : override || suggestedIcon(name);
  const lucide = value.startsWith('lucide:') ? lucideIcons[value.slice(7)] : null;
  const spec = value.startsWith('icon:') ? iconPaths[value.slice(5)] : value.startsWith('lucide:') && !lucide ? iconPaths.folder : null;
  if (!spec && !lucide) { const node = element('span', 'collection-icon', value); node.setAttribute('aria-hidden', 'true'); return node; }
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.dataset.icon = value;
  if (name && override === undefined) {
    const color = paletteFor(name)[3];
    svg.dataset.collectionColor = '';
    svg.style.setProperty('--icon-color', accentOn(color, '#49443f'));
    svg.style.setProperty('--paper-icon-color', accentOn(color, '#d7c4a6'));
  }
  svg.setAttribute('viewBox', '0 0 24 24'); svg.setAttribute('class', 'collection-icon');
  svg.setAttribute('fill', 'none'); svg.setAttribute('stroke', 'currentColor'); svg.setAttribute('stroke-width', '1.7');
  svg.setAttribute('stroke-linecap', 'round'); svg.setAttribute('stroke-linejoin', 'round'); svg.setAttribute('aria-hidden', 'true');
  const nodes = lucide || [['path', {d: spec[1]}]];
  for (const [tag, attributes] of nodes) {
    if (!['path', 'circle', 'rect', 'line', 'polyline', 'polygon', 'ellipse'].includes(tag)) continue;
    const node = document.createElementNS('http://www.w3.org/2000/svg', tag);
    for (const [key, value] of Object.entries(attributes)) if (['d', 'x', 'y', 'x1', 'x2', 'y1', 'y2', 'cx', 'cy', 'r', 'rx', 'ry', 'width', 'height', 'points', 'fill', 'stroke', 'stroke-width', 'stroke-linecap', 'stroke-linejoin', 'opacity', 'transform'].includes(key)) node.setAttribute(key, value);
    svg.append(node);
  }
  return svg;
}

function itemCollections(source) {
  const data = itemData(source);
  return data.collections || (data.collection ? [data.collection] : []);
}
function collectionCount(name) {
  return sources.filter(source => matchesArchive(source) && itemCollections(source).some(member => inCollection(member, name))).length;
}
function renderCollectionChecks(names) {
  const box = $('#edit-collections'), list = $('#edit-collection-options') || box;
  const choices = [...new Set([...sortedCollections(), ...names])];
  const key = JSON.stringify([choices.map(name => [name, collectionPath(name), collectionIcons[name], paletteFor(name)]), iconLibraryLoaded]);
  if (box._choicesKey === key) {
    for (const input of list.querySelectorAll('input[type="checkbox"]')) input.checked = names.includes(input.value);
    filterEditorCollections();
    updateEditorCollections(names);
    return;
  }
  box._choicesKey = key;
  box._choices = choices;
  list.replaceChildren();
  for (const name of choices) {
    const label = element('label', 'check');
    label.dataset.collection = name;
    const check = element('input'); check.type = 'checkbox'; check.value = name; check.checked = names.includes(name);
    check.addEventListener('change', () => updateEditorCollections(checkedCollections()));
    label.append(check, collectionIconNode(name), document.createTextNode(collectionPath(name).join(' / '))); list.append(label);
  }
  filterEditorCollections();
  updateEditorCollections(names);
}
function filterEditorCollections() {
  const box = $('#edit-collections'), list = $('#edit-collection-options') || box;
  const input = $('#edit-collection-search'), empty = $('#edit-collection-empty');
  const choices = box._choices || [];
  const query = input?.value?.trim() || '';
  const rowsByName = new Map();
  for (const label of list.querySelectorAll('.check[data-collection]')) rowsByName.set(label.dataset.collection, label);
  if (!query) {
    for (const name of choices) {
      const label = rowsByName.get(name);
      if (!label) continue;
      label.hidden = false;
      list.append(label);
    }
    if (empty) empty.hidden = true;
    return;
  }
  const matches = matchingCollections(collectionSearchRows(choices, collectionPath), query, Math.max(choices.length, 60));
  const matchedNames = new Set(matches.map(row => row.name));
  for (const row of matches) {
    const label = rowsByName.get(row.name);
    if (!label) continue;
    label.hidden = false;
    list.append(label);
  }
  for (const [name, label] of rowsByName) if (!matchedNames.has(name)) label.hidden = true;
  if (empty) empty.hidden = matches.length > 0;
}
function updateEditorCollections(names) {
  const value = $('#edit-collection-value');
  const label = names.length ? names.join(', ') : 'All items';
  const key = JSON.stringify([names, collectionIcons[names[0]], names.length ? paletteFor(names[0]) : null, iconLibraryLoaded]);
  if (value.dataset.memberships !== key) {
    value.textContent = label;
    if (names.length) value.prepend(collectionIconNode(names[0]));
    value.dataset.memberships = key;
  }
  value.title = names.map((name,index)=>(index?'Linked: ':'Primary: ')+collectionPath(name).join(' / ')).join('\n');
  const linked=$('#entry-membership-summary');if(linked){linked.hidden=names.length<2;linked.textContent=names.length>1?'Primary: '+names[0]+' · Also in '+names.slice(1).join(', '):'';}
}
function checkedCollections() {
  const selected = new Set([...$('#edit-collections').querySelectorAll('input[type="checkbox"]:checked')].map(input => input.value));
  const previous = drafts.get(editing?.id)?.collections || (editing ? itemCollections(editing) : []);
  return [...previous.filter(name => selected.has(name)), ...[...selected].filter(name => !previous.includes(name))];
}
function collectionNames() { return [...new Set([...sources.flatMap(source => itemCollections(source)), ...Object.keys(collectionParents), ...Object.values(collectionParents), ...Object.keys(collectionIcons)].filter(Boolean))].sort(); }

function drawCollectionShortcuts() {
  drawTreeContext();
}

let collectionParents = {};
let pinnedCollections = [];
let organizing = false;
let draggingItem = null;
let movingSource = null;
let treeRevision = null, treeSnapshot = null;
let collectionAppearance = {};
let collectionOrder = [];
let linkedPlaylists = [];
let trashReturn = null;
let draggingCollection = null;
let lastNavigatedCollection = null;
let collapsedCollections = new Set();
let collapsedLibrary = null;
function loadCollapsedCollections() {
  if (!libraryId || collapsedLibrary === libraryId) return;
  collapsedLibrary = libraryId; collapsedCollections = new Set();
  try {
    const saved = JSON.parse(localStorage.getItem(`personal-library-collapsed-${libraryId}`) || '[]');
    if (Array.isArray(saved)) collapsedCollections = new Set(saved.filter(name => typeof name === 'string'));
  } catch {}
  // A restored selection should always be reachable in its parent branches.
  for (const ancestor of collectionPath($('#collection-filter').value).slice(0, -1)) collapsedCollections.delete(ancestor);
}
function persistCollapsedCollections() {
  if (!libraryId) return;
  try { localStorage.setItem(`personal-library-collapsed-${libraryId}`, JSON.stringify([...collapsedCollections])); } catch {}
}
function toggleCollectionBranch(name) {
  if (collapsedCollections.has(name)) collapsedCollections.delete(name); else collapsedCollections.add(name);
  persistCollapsedCollections(); drawTreeContext();
}
const palettes = {
  moss: ['#141b18', '#202723', '#b9cfaa', '#345540', '#656038', '#33474c'],
  ocean: ['#131b22', '#1e2831', '#a4ccd6', '#285e72', '#354c78', '#33574e'],
  ember: ['#211917', '#2c2320', '#e0b18f', '#79442c', '#685326', '#593e55'],
  violet: ['#1a1723', '#27222e', '#c4b2e2', '#5c3d7b', '#354c73', '#68424f'],
  graphite: ['#191b1c', '#242728', '#c1c9cc', '#41484d', '#444b43', '#4a4149']
};
// Add a style here and its scoped paint rules in index.html. Palette slots are
// background, card, accent, then three ambient colours. Stored collection icons
// and colour choices stay independent of the browser's interface preference.
const libraryStyles = {
  original: {label: 'Original'},
  pixel: {label: 'Pixel inntake', palette: ['#241a16','#33261f','#f6cd8b','#7c5433','#5e462d','#44372d']},
  minimal: {label: 'Minimal', palette: ['#111214','#181a1e','#d4dbe3','#38414d','#2e3640','#28313a']},
  pasteinn: {label: 'Party Pixel', palette: ['#15201b','#202c23','#eba46e','#3b5a42','#595130','#2d473d']},
  apple: {label: 'Apple UI', palette: ['#161618','#222225','#0a84ff','#1b4f8c','#2c3f66','#1f4d57']}
};
const styleKey = 'inntake-library-style';
const stylePicker = $('#library-style');
let currentStyle = 'original';
for (const [value, style] of Object.entries(libraryStyles)) {
  const choice = element('label', 'style-choice');
  const radio = element('input');
  radio.type = 'radio'; radio.name = 'library-style'; radio.value = value;
  const sample = element('span', 'style-sample');
  sample.dataset.sample = value;
  sample.setAttribute('aria-hidden', 'true');
  choice.append(radio, sample, element('span', '', style.label));
  stylePicker.append(choice);
}
function selectLibraryStyle(value) {
  currentStyle = Object.hasOwn(libraryStyles, value) ? value : 'original';
  document.documentElement.dataset.libraryStyle = currentStyle;
  stylePicker.querySelector(`input[value="${currentStyle}"]`).checked = true;
  applyAppearance();
  scheduleTitleFit();
}
stylePicker.addEventListener('change', event => {
  selectLibraryStyle(event.target.value);
  try { localStorage.setItem(styleKey, currentStyle); } catch {}
});
window.addEventListener('storage', event => {
  if (event.key === styleKey || event.key === null) selectLibraryStyle(event.newValue);
});
function appearanceFor(name) {
  const path = collectionPath(name);
  for (const ancestor of [...path].reverse()) {
    if (collectionAppearance[ancestor]) return {...collectionAppearance[ancestor], seed: ancestor};
  }
  return {theme: name ? 'auto' : 'moss', motion: true, motionOverride: true, seed: path[0] || ''};
}
function paletteFor(name, appearance = appearanceFor(name)) {
  const index = [...(appearance.seed || name)].reduce((value, char) => ((value * 31 + char.codePointAt(0)) >>> 0), 0) % 4;
  const palette = [...(palettes[appearance.theme === 'auto' ? ['moss', 'ocean', 'ember', 'violet'][index] : appearance.theme] || palettes.moss)];
  const style = libraryStyles[currentStyle];
  if (style?.palette) {
    // Keep named collections recognisable within each style. Explicit custom
    // glows below remain exact hex colours for the collection colour picker.
    for (let i = 0; i < palette.length; i++) {
      const base = style.palette[i];
      if (!name) { palette[i] = base; continue; }
      if (i === 3) continue; // The collection colour stays consistent across library styles.
      const weight = i < 2 ? .18 : .40;
      palette[i] = '#' + [1,3,5].map(start => {
        const channel = hex => parseInt(hex.slice(start, start+2),16);
        return Math.round(channel(base)*(1-weight) + channel(palette[i])*weight).toString(16).padStart(2,'0');
      }).join('');
    }
  }
  if (appearance.colors) palette.splice(3, 3, ...appearance.colors);
  return palette;
}
const soupBayer = [0,8,2,10, 12,4,14,6, 3,11,1,9, 15,7,13,5];
function hexRgb(hex, fallback) {
  if (typeof hex !== 'string' || !/^#[0-9a-f]{6}$/i.test(hex.trim())) return fallback;
  const h = hex.trim();
  return [parseInt(h.slice(1,3),16), parseInt(h.slice(3,5),16), parseInt(h.slice(5,7),16)];
}
// Refined organic diagonal pixel-art sunrays and slow drifting fireflies for
// the Pixel theme. Varied ray widths & asymmetrical distribution, no floor
// boxes, calm 1/3-speed drift, softly adapting to the active collection palette.
function paintPixelLight(canvas, colors, time, accentHex = '#f6cd8b') {
  const ctx = canvas.getContext('2d');
  const w = canvas.width, h = canvas.height;
  if (w < 1 || h < 1) return;
  ctx.clearRect(0, 0, w, h);
  const glowCols = [
    hexRgb(colors[0], [160, 118, 72]),
    hexRgb(colors[1], [136, 108, 68]),
    hexRgb(colors[2], [116, 94, 72]),
  ];
  const ac = hexRgb(accentHex, [246, 205, 139]);
  const rgbCss = (c, a) => `rgba(${c[0]},${c[1]},${c[2]},${a.toFixed(3)})`;
  const mix = (a, b, f) => [Math.round(a[0] + (b[0] - a[0]) * f), Math.round(a[1] + (b[1] - a[1]) * f), Math.round(a[2] + (b[2] - a[2]) * f)];
  const sunWarm = mix([255, 234, 180], ac, .36);
  const t = time / 3;
  const drift = Math.sin(t * .16) * .038 + Math.sin(t * .07) * .018;
  const baseLean = .29 + Math.sin(t * .12) * .052;
  // Asymmetrical, varied-width overlaying sunrays (slender shafts + broader warm beams)
  const rays = [
    {pos: .05, spread: .048, flare: .08, lean: -.02, strength: .85, col: 0, warm: .040},
    {pos: .17, spread: .105, flare: .13, lean:  .01, strength: 1.05, col: 1, warm: .052},
    {pos: .33, spread: .034, flare: .06, lean:  .03, strength: .75, col: 2, warm: .036},
    {pos: .52, spread: .082, flare: .11, lean: -.01, strength: .92, col: 0, warm: .046},
    {pos: .67, spread: .030, flare: .05, lean:  .02, strength: .70, col: 1, warm: .032},
    {pos: .81, spread: .064, flare: .09, lean: -.02, strength: .80, col: 2, warm: .038},
  ];
  for (let i = 0; i < rays.length; i++) {
    const ray = rays[i];
    const beamCol = mix(glowCols[ray.col], sunWarm, .44);
    const shimmer = .88 + .12 * Math.sin(t * (.35 + i * .09) + i * 1.7);
    const x = w * (ray.pos + drift * (.75 + (i % 3) * .2));
    const spread = w * ray.spread;
    const lean = baseLean + ray.lean;
    for (let band = 0; band < 5; band++) {
      const half = spread * (1 - band * .18);
      ctx.fillStyle = rgbCss(beamCol, (.022 + band * .009) * ray.strength * shimmer);
      ctx.beginPath();
      ctx.moveTo(Math.round(x - half), 0);
      ctx.lineTo(Math.round(x + half), 0);
      ctx.lineTo(Math.round(x + (lean + ray.flare) * w + half * 1.35), h);
      ctx.lineTo(Math.round(x + lean * w - half * 1.35), h);
      ctx.fill();
    }
    // Delicate sunlit inner shaft
    const foot = x + lean * w;
    ctx.fillStyle = rgbCss(sunWarm, ray.warm * shimmer);
    ctx.beginPath();
    ctx.moveTo(Math.round(x - spread * .22), 0);
    ctx.lineTo(Math.round(x + spread * .16), 0);
    ctx.lineTo(Math.round(foot + spread * .36), h);
    ctx.lineTo(Math.round(foot - spread * .18), h);
    ctx.fill();
  }
  // Gentle fireflies & dust motes drifting slowly through the sunrays (1/3 speed)
  for (let i = 0; i < 28; i++) {
    const ray = rays[i % rays.length];
    const isFirefly = i % 4 === 0;
    const speed = isFirefly ? .012 + (i % 5) * .003 : .005 + (i % 4) * .002;
    const progress = (i * .381966 + t * speed) % 1;
    const y = isFirefly ? (1 - progress) : progress;
    const lean = baseLean + ray.lean;
    const beamBase = w * (ray.pos + drift) + y * lean * w;
    const sway = Math.sin(t * (isFirefly ? .85 : .42) + i * 2.3) * (isFirefly ? w * .085 : w * .045)
      + Math.cos(t * .37 + i * 5.1) * (isFirefly ? w * .038 : w * .02);
    const fx = Math.floor(beamBase + sway + ((i * 37) % 19 - 9) * (w / 140));
    const fy = Math.floor(y * h + Math.sin(t * 1.4 + i * 3.1) * (isFirefly ? 2.0 : .7));
    if (fx < 0 || fx >= w || fy < 0 || fy >= h) continue;
    const pulse = isFirefly
      ? .34 + .60 * (.5 + .5 * Math.sin(t * (1.7 + (i % 3) * .45) + i * 1.9))
      : .20 + .28 * (.5 + .5 * Math.sin(t * .9 + i * 2.7));
    const col = isFirefly ? sunWarm : (i % 3 === 1 ? ac : mix(glowCols[ray.col], sunWarm, .55));
    if (isFirefly && pulse > .52) {
      const halo = (pulse - .42) * .40;
      ctx.fillStyle = rgbCss(col, halo);
      ctx.fillRect(fx - 1, fy, 3, 1);
      ctx.fillRect(fx, fy - 1, 1, 3);
    }
    ctx.fillStyle = rgbCss(col, pulse);
    ctx.fillRect(fx, fy, 1, 1);
  }
}
// Animated primordial pixelated-soup field for Party Pixel. Uses the active
// collection's three glow colours + base surface with ordered Bayer dithering
// on a crisp fine pixel grid (~6px cells) at a calm slow drift (1/5 speed).
function paintInnLight(canvas, colors, time, bgHex = '#15201b', accentHex = '#eba46e') {
  const ctx = canvas.getContext('2d');
  const w = canvas.width, h = canvas.height;
  if (w < 1 || h < 1) return;
  const img = ctx.createImageData(w, h), data = img.data;
  const bg = hexRgb(bgHex, [21, 32, 27]);
  const c0 = hexRgb(colors[0], [59, 90, 66]);
  const c1 = hexRgb(colors[1], [89, 81, 48]);
  const c2 = hexRgb(colors[2], [45, 71, 61]);
  const ac = hexRgb(accentHex, [235, 164, 110]);
  const mix = (a, b, f) => [Math.round(a[0] + (b[0] - a[0]) * f), Math.round(a[1] + (b[1] - a[1]) * f), Math.round(a[2] + (b[2] - a[2]) * f)];
  // Gently dampen vivid/bright custom collection hues so text & cards stay calm
  const tame = (rgb, baseWeight) => {
    const lum = (rgb[0] * .299 + rgb[1] * .587 + rgb[2] * .114) / 255;
    const scale = lum > .36 ? Math.max(.42, 1 - (lum - .36) * 1.15) : 1;
    return mix(bg, rgb, Math.min(.62, baseWeight * scale));
  };
  const deep = mix(bg, [10, 14, 12], .22);
  const ramp = [
    deep,
    bg,
    tame(c2, .34),
    tame(c0, .44),
    tame(c2, .54),
    tame(c1, .50),
    mix(tame(c1, .42), tame(ac, .34), .48),
    tame(ac, .36),
  ];
  const t = time * .104;
  const ax1 = .24 + Math.sin(t * .71) * .24, ay1 = .30 + Math.cos(t * .53) * .25;
  const ax2 = .76 + Math.cos(t * .61) * .22, ay2 = .68 + Math.sin(t * .47) * .23;
  const ax3 = .50 + Math.sin(t * .39 + 1.4) * .30, ay3 = .48 + Math.cos(t * .67 + .8) * .28;
  const ax4 = .35 + Math.cos(t * .83 + 2.3) * .26, ay4 = .72 + Math.sin(t * .59 + 1.1) * .22;
  const levels = ramp.length - 1;
  let ptr = 0;
  for (let y = 0; y < h; y++) {
    const ny = y / h, rowOff = (y & 3) << 2;
    for (let x = 0; x < w; x++) {
      const nx = x / w;
      // Domain-warped organic plasma + swirling metaball currents
      const wx = nx + Math.sin(ny * 4.4 + t * .95) * .12 + Math.cos((nx + ny) * 3.3 - t * .65) * .08;
      const wy = ny + Math.cos(nx * 4.1 - t * .85) * .12 + Math.sin((nx - ny) * 3.5 + t * .75) * .08;
      const d1 = (wx - ax1) ** 2 + (wy - ay1) ** 2 + .048;
      const d2 = (wx - ax2) ** 2 + (wy - ay2) ** 2 + .052;
      const d3 = (wx - ax3) ** 2 + (wy - ay3) ** 2 + .056;
      const d4 = (wx - ax4) ** 2 + (wy - ay4) ** 2 + .062;
      const blobs = .054 / d1 + .048 / d2 + .044 / d3 + .038 / d4;
      const filament = .5 + .25 * Math.sin(wx * 6.2 + Math.cos(wy * 4.8 - t * .9) + t * 1.15)
        + .18 * Math.cos((wx * 4.9 - wy * 5.4) + t * 1.3);
      const v = Math.max(0, Math.min(1, blobs * .42 + filament * .50 - .14));
      const dither = (soupBayer[rowOff + (x & 3)] / 16 - .5) * .14;
      const idx = Math.max(0, Math.min(levels, Math.round((v + dither) * levels)));
      const rgb = ramp[idx];
      data[ptr++] = rgb[0]; data[ptr++] = rgb[1]; data[ptr++] = rgb[2]; data[ptr++] = 255;
    }
  }
  ctx.putImageData(img, 0, 0);
  // Subtle drifting bioluminescent pixel spores
  const spAc = tame(ac, .62), spC0 = tame(c0, .62);
  for (let i = 0; i < 24; i++) {
    const sx = Math.floor(((Math.sin(i * 12.7 + t * (.24 + (i % 4) * .08)) * .5 + .5) * w));
    const sy = Math.floor((((i * .618 + (1 - ((t * (.045 + (i % 3) * .02)) % 1))) % 1) * h));
    const pulse = .28 + .26 * Math.sin(t * 2.2 + i * 1.7);
    const sp = i % 3 === 0 ? spAc : spC0;
    ctx.fillStyle = `rgba(${sp[0]},${sp[1]},${sp[2]},${pulse.toFixed(2)})`;
    ctx.fillRect(sx, sy, 1, 1);
  }
}
const innLightCanvas = $('body > .ambient .inn-rays');
const innLightPrevious = $('body > .ambient .inn-rays-previous');
const innLightScratch = document.createElement('canvas');
const motionPreference = matchMedia('(prefers-reduced-motion: reduce)');
let innLightTimer, innLightKey = '';
let innLightFade, innLightColors = '', innLightActive = false;
function snapshotInnLight() {
  // Capture the current blend once when retargeted, including an interrupted
  // fade. The browser animates opacity; no extra draw loop is introduced.
  innLightScratch.width=innLightCanvas.width;innLightScratch.height=innLightCanvas.height;
  const ctx=innLightScratch.getContext('2d');
  ctx.globalAlpha=Number(getComputedStyle(innLightCanvas).opacity);ctx.drawImage(innLightCanvas,0,0);
  ctx.globalAlpha=Number(getComputedStyle(innLightPrevious).opacity);ctx.drawImage(innLightPrevious,0,0);
  innLightFade?.forEach(animation=>animation.cancel());innLightFade=null;
  innLightPrevious.width=innLightScratch.width;innLightPrevious.height=innLightScratch.height;
  innLightPrevious.getContext('2d').drawImage(innLightScratch,0,0);
}
function fadeInnLight() {
  const frames=[innLightCanvas.animate([{opacity:0},{opacity:1}],{duration:180,easing:'ease-out'}),
    innLightPrevious.animate([{opacity:1},{opacity:0}],{duration:180,easing:'ease-out'})];
  innLightFade=frames;
  frames[0].finished.then(()=>{if(innLightFade===frames){frames.forEach(animation=>animation.cancel());innLightFade=null;innLightPrevious.width=innLightScratch.width=1;innLightPrevious.height=innLightScratch.height=1;}}).catch(()=>{});
}
function updateInnLight() {
  const mode = (currentStyle === 'pixel' || currentStyle === 'pasteinn') ? currentStyle : '';
  const active = Boolean(mode) && !document.hidden;
  const root = document.documentElement.style;
  const colors = ['--glow-a','--glow-b','--glow-c'].map(key => root.getPropertyValue(key));
  const bgHex = root.getPropertyValue('--background');
  const accentHex = root.getPropertyValue('--accent');
  const moving = !document.body.classList.contains('still-background') &&
    (!motionPreference.matches || document.body.classList.contains('motion-explicit'));
  const width = mode === 'pixel'
    ? Math.max(140, Math.min(280, Math.round(innerWidth / 5)))
    : Math.max(112, Math.min(240, Math.round(innerWidth / 6)));
  const height = Math.max(48, Math.round(innerHeight * width / Math.max(innerWidth, 1)));
  const key = JSON.stringify([mode, active, moving, colors, bgHex, accentHex, width, height]);
  if (key === innLightKey) return;
  const nextColors=JSON.stringify([mode, colors, bgHex, accentHex]),fade=active&&innLightActive&&innLightPrevious&&nextColors!==innLightColors&&
    width===innLightCanvas.width&&height===innLightCanvas.height&&typeof innLightCanvas.animate==='function';
  if(fade)snapshotInnLight();
  else {innLightFade?.forEach(animation=>animation.cancel());innLightFade=null;if(innLightPrevious)innLightPrevious.width=innLightPrevious.height=1;innLightScratch.width=innLightScratch.height=1;}
  innLightActive=active;innLightColors=nextColors;
  innLightKey = key;
  clearTimeout(innLightTimer);
  if (!active) return;
  innLightCanvas.width = width; innLightCanvas.height = height;
  const frameDelay = mode === 'pixel' ? 100 : 120;
  function draw() {
    const now = moving ? performance.now() / 1000 : 1.7;
    if (mode === 'pixel') paintPixelLight(innLightCanvas, colors, now, accentHex);
    else paintInnLight(innLightCanvas, colors, now, bgHex, accentHex);
    if (moving) innLightTimer = setTimeout(draw, frameDelay);
  }
  draw();
  if(fade)fadeInnLight();
}
window.addEventListener('resize', updateInnLight);
document.addEventListener('visibilitychange', updateInnLight);
motionPreference.addEventListener('change', updateInnLight);

function glowSurface(base, color, amount) {
  return `color-mix(in srgb, ${base} ${100-amount}%, ${color})`;
}
// Keep the chosen colour when it reads clearly; otherwise move toward the
// higher-contrast endpoint just far enough for small labels on this surface.
function accentOn(hex, surface) {
  const rgb = value => [1, 3, 5].map(i => parseInt(value.slice(i, i + 2), 16));
  const luminance = values => values.reduce((sum, byte, i) => {
    const n = byte / 255;
    return sum + [0.2126, 0.7152, 0.0722][i] * (n <= 0.04045 ? n / 12.92 : ((n + 0.055) / 1.055) ** 2.4);
  }, 0);
  const bg = luminance(rgb(surface)), source = rgb(hex);
  const end = bg < 0.179 ? 255 : 0;
  for (let step = 0; step <= 20; step++) {
    const channels = source.map(byte => Math.round(byte + (end - byte) * step / 20));
    const fg = luminance(channels);
    if ((Math.max(fg, bg) + 0.05) / (Math.min(fg, bg) + 0.05) >= 4.5)
      return '#' + channels.map(byte => byte.toString(16).padStart(2, '0')).join('');
  }
  return end ? '#ffffff' : '#000000';
}
function applyAppearance() {
  const name = $('#collection-filter').value || ((globalThis.inntakeViewerCapabilities?.readOnly === true) ? window.inntakeReadOnlyRootName : '');
  const appearance = appearanceFor(name), palette = paletteFor(name, appearance);
  document.documentElement.toggleAttribute('data-collection-active', Boolean(name));
  if (name) {
    palette[2] = accentOn(palette[3], palette[1]);
    document.documentElement.style.setProperty('--paper-accent', accentOn(palette[3], '#d7c4a6'));
  }
  for (const [index, variable] of ['--background', '--card', '--accent', '--glow-a', '--glow-b', '--glow-c'].entries()) document.documentElement.style.setProperty(variable, palette[index]);
  document.documentElement.style.setProperty('--capture-ink', accentOn('#171a18', palette[2]));
  if (name && (appearance.colors || currentStyle === 'pixel' || currentStyle === 'pasteinn' || currentStyle === 'apple')) {
    const root = document.documentElement.style;
    const bgWeight = currentStyle === 'apple' ? 14 : 20;
    const cardWeight = currentStyle === 'apple' ? 9 : 14;
    root.setProperty('--background', glowSurface(glowSurface(palette[0], palette[3], bgWeight), palette[4], 7));
    root.setProperty('--card', glowSurface(palette[1], palette[3], cardWeight));
  }
  const staticStyle = currentStyle === 'minimal' || currentStyle === 'apple';
  document.body.classList.toggle('still-background', staticStyle || !appearance.motion);
  document.body.classList.toggle('motion-explicit', !staticStyle && Boolean(appearance.motionOverride));
  updateInnLight();
}

function collectionPath(name) {
  const path = [], seen = new Set();
  while (name && !seen.has(name)) { path.unshift(name); seen.add(name); name = collectionParents[name]; }
  return path;
}
function inCollection(name, parent) { return !parent || collectionPath(name).includes(parent); }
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
function chooseCollection(name) {
  collectionFinder.closeInline();
  actionStatus('');
  loadCollapsedCollections();
  for (const ancestor of collectionPath(name).slice(0, -1)) collapsedCollections.delete(ancestor);
  persistCollapsedCollections();
  $('#collection-filter').value = name;
  if ($('#archive-filter').value === 'trash') {
    $('#archive-filter').value = 'active';
    trashReturn = null;
  }
  document.querySelectorAll('.collection-menu[open]').forEach(menu => menu.open = false);
  render();
}
function setupDropTarget(node, destination) {
  if ((globalThis.inntakeViewerCapabilities?.readOnly === true)) return;
  node.dataset.dropCollection = destination;
  node.addEventListener('dragover', event => {
    if (!draggingItem) return;
    event.preventDefault(); event.dataTransfer.dropEffect = 'move'; node.classList.add('drop-target');
  });
  node.addEventListener('dragleave', event => { if (!node.contains(event.relatedTarget)) node.classList.remove('drop-target'); });
  node.addEventListener('drop', async event => {
    if (!draggingItem) return;
    event.preventDefault(); node.classList.remove('drop-target');
    const source = sources.find(s => s.id === draggingItem);
    draggingItem = null; document.body.classList.remove('dragging-card');
    if (source) await changeItem(source, movePatch(source, destination));
  });
}
// Keep the held item's identity under the pointer, with drop targets reachable underneath.
function liftDragPreview(node, name, visual, grip) {
  const preview = $('#drag-feedback');
  const label = element('strong', '', name), destination = element('small');
  const caption = element('span', 'drag-caption');
  caption.append(label, destination);
  preview.replaceChildren();
  if (visual) preview.append(visual.cloneNode(true));
  preview.append(caption);
  preview.hidden = false;
  node.classList.add('drag-source');
  const bounds = node.getBoundingClientRect();
  const offsetX = (grip.x - bounds.left) / Math.max(1, bounds.width) * preview.offsetWidth;
  const offsetY = (grip.y - bounds.top) / Math.max(1, bounds.height) * preview.offsetHeight;
  return {
    move(event, hint) {
      preview.style.transform = `translate3d(${event.clientX - offsetX}px,${event.clientY - offsetY}px,0)`;
      if (destination.textContent !== hint) destination.textContent = hint;
    },
    close() {
      node.classList.remove('drag-source');
      node.dataset.skipClick = 'true';
      setTimeout(() => delete node.dataset.skipClick, 300);
      preview.hidden = true;
      preview.replaceChildren();
    }
  };
}
// A swipe belongs to the browser. A stationary hold can lift an item before
// its first move, when touchmove can still cancel native panning on iOS.
function createTouchDragController() {
  let gesture = null;
  const cancel = () => {
    const held = gesture;
    gesture = null;
    if (!held) return;
    clearTimeout(held.timer);
    if (held.active) held.callbacks.cancel();
    if (cancelCurrentDrag === cancel) cancelCurrentDrag = null;
  };
  const point = (touch, event) => ({clientX: touch.clientX, clientY: touch.clientY,
    pointerType: 'touch', pointerId: `touch:${touch.identifier}`, altKey: Boolean(event.altKey)});
  document.addEventListener('touchstart', event => {
    if (gesture && event.touches.length !== 1) cancel();
  }, {capture: true, passive: true});
  document.addEventListener('touchmove', event => {
    const held = gesture;
    if (!held) return;
    const touch = [...event.touches].find(value => value.identifier === held.id);
    if (event.touches.length !== 1 || !touch || !event.cancelable || !held.node.isConnected) {
      cancel();
      return;
    }
    if (!held.active) {
      // Tiny finger jitter can precede a hold. Never cancel native scrolling
      // until the hold has lifted; a swipe or browser scroll disarms it.
      held.point = point(touch, event);
      if (Math.hypot(touch.clientX - held.x, touch.clientY - held.y) > 6) cancel();
      return;
    }
    event.preventDefault();
    held.callbacks.move(point(touch, event));
  }, {capture: true, passive: false});
  document.addEventListener('touchend', event => {
    const held = gesture;
    if (!held) return;
    const touch = [...event.changedTouches].find(value => value.identifier === held.id);
    if (!touch) {
      if (![...event.touches].some(value => value.identifier === held.id)) cancel();
      return;
    }
    if (!held.node.isConnected || event.touches.length) { cancel(); return; }
    gesture = null;
    clearTimeout(held.timer);
    if (cancelCurrentDrag === cancel) cancelCurrentDrag = null;
    if (held.active) {
      if (event.cancelable) event.preventDefault();
      held.callbacks.drop(point(touch, event));
    }
  }, {capture: true, passive: false});
  document.addEventListener('touchcancel', cancel, {capture: true, passive: true});
  document.addEventListener('pointercancel', event => {
    if (event.pointerType === 'touch' && gesture && !gesture.active) cancel();
  }, {capture: true, passive: true});
  document.addEventListener('scroll', () => { if (gesture && !gesture.active) cancel(); }, {capture: true, passive: true});
  for (const type of ['selectstart', 'contextmenu']) document.addEventListener(type, event => {
    if (gesture?.active || gesture?.node.contains(event.target) && gesture.callbacks.canStart(event.target)) event.preventDefault();
  }, {capture: true});
  document.addEventListener('visibilitychange', () => { if (document.hidden) cancel(); });
  window.addEventListener('blur', cancel);
  return {
    get active() { return Boolean(gesture?.active); },
    bind(node, callbacks) {
      node.addEventListener('touchstart', event => {
        if (event.touches.length !== 1 || !callbacks.canStart(event.target)) return;
        cancelCurrentDrag?.();
        const touch = event.touches[0];
        const held = {node, callbacks, id: touch.identifier, active: false, timer: 0,
          x: touch.clientX, y: touch.clientY, point: point(touch, event)};
        gesture = held;
        cancelCurrentDrag = cancel;
        held.timer = setTimeout(() => {
          if (gesture !== held) return;
          if (!node.isConnected || document.hidden || callbacks.lift(held.point) === false) { cancel(); return; }
          held.active = true;
          cancelCurrentDrag = cancel;
        }, 360);
      }, {passive: true});
    }
  };
}
let touchDragController = null;
function setupTouchDrag(node, callbacks) {
  if ((globalThis.inntakeViewerCapabilities?.readOnly === true)) return;
  (touchDragController ||= createTouchDragController()).bind(node, callbacks);
}
let updateDragNavigation = () => {};
function setupCardDrag(card, source) {
  if ((globalThis.inntakeViewerCapabilities?.readOnly === true)) return;
  let start = null, target = null;
  let preview = null, lastPoint = null, scrollFrame = 0;
  const targetAt = event => document.elementFromPoint(event.clientX, event.clientY)?.closest('[data-drop-collection], [data-drop-remove]');
  function updateTarget(point) {
    const next = targetAt(point);
    if (target !== next) { target?.classList.remove('drop-target'); target = next; target?.classList.add('drop-target'); }
    preview.move(point, next?.dataset.dropRemove ? 'Remove from this collection' : next ? `${point.altKey || !$('#collection-filter').value ? 'Add' : 'Move'} to ${next.dataset.dropCollection}` : '');
  }
  function scrollWhileHeld() {
    scrollFrame = 0;
    const scroller = navigationScrollerAt(lastPoint) || document.scrollingElement;
    const bounds = scroller === document.scrollingElement ? {top: 0, bottom: window.innerHeight} : scroller.getBoundingClientRect();
    const delta = lastPoint.clientY < bounds.top + 30 ? -7 : lastPoint.clientY > bounds.bottom - 30 ? 7 : 0;
    const before = scroller.scrollTop;
    if (delta) scroller.scrollTop += delta;
    if (before !== scroller.scrollTop) {
      updateDragNavigation(lastPoint);
      updateTarget(lastPoint);
      scrollFrame = requestAnimationFrame(scrollWhileHeld);
    }
  }
  const clear = () => {
    cancelAnimationFrame(scrollFrame); scrollFrame = 0; lastPoint = null;
    document.body.classList.remove('dragging-card');
    document.querySelectorAll('.drop-target').forEach(node => node.classList.remove('drop-target'));
    preview?.close(); preview = null; $('#remove-drop').hidden = true;
    if (start?.capture?.hasPointerCapture(start.pointerId)) start.capture.releasePointerCapture(start.pointerId);
    start = target = null; draggingItem = null;
    cancelCurrentDrag = null;
    updateDragNavigation(null);
  };
  function lift() {
    const latest = sources.find(value => value.id === source.id);
    if (!latest) return false;
    draggingItem = latest.id; document.body.classList.add('dragging-card');
    preview = liftDragPreview(card, latest.title || card.querySelector('.card-title')?.textContent || 'Untitled', card.querySelector('.card-media img:not([hidden])'), start);
  }
  function move(event) {
    if (!preview && lift() === false) return;
    $('#remove-drop').hidden = !$('#collection-filter').value;
    lastPoint = event;
    updateDragNavigation(event);
    updateTarget(event);
    if (!scrollFrame) scrollFrame = requestAnimationFrame(scrollWhileHeld);
  }
  async function drop(event) {
    const wasDragging = draggingItem === source.id;
    const destination = wasDragging ? targetAt(event) : null;
    const latest = sources.find(value => value.id === source.id);
    const patch = latest && destination ? (destination.dataset.dropRemove ? removeFromViewPatch(latest) : movePatch(latest, destination.dataset.dropCollection, event.altKey)) : null;
    clear();
    if (patch) await changeItem(latest, patch);
  }
  const targetElement = target => target?.nodeType === 1 ? target : target?.parentElement || null;
  const canStart = target => {
    const node = targetElement(target);
    return Boolean(node)
      && !card.classList.contains('floating-video')
      && !node.closest('.card-media.playing, .viewport-player, a, input, textarea, select, iframe, audio, video, summary, details, [contenteditable], [role="textbox"]')
      && (!node.closest('button') || Boolean(node.closest('.drag-handle, .card-title, .entry-gallery-item, .media-play')));
  };
  setupTouchDrag(card, {
    canStart: target => canStart(target) && !targetElement(target)?.closest('.drag-handle'),
    lift(event) {
      start = {x: event.clientX, y: event.clientY};
      if (lift() === false) { clear(); return false; }
      move(event);
    },
    move, drop, cancel: clear
  });
  card.addEventListener('click', event => {
    if (card.dataset.skipClick) { event.preventDefault(); event.stopImmediatePropagation(); }
  }, true);
  card.addEventListener('dragstart', event => event.preventDefault());
  card.addEventListener('pointerdown', event => {
    const node = targetElement(event.target);
    if (!event.isPrimary || event.button !== 0 || !canStart(node)) return;
    if (event.pointerType === 'touch' && !node.closest('.drag-handle')) return;
    const capture = node.closest('button') || card;
    start = {x: event.clientX, y: event.clientY, pointerId: event.pointerId, capture};
    cancelCurrentDrag = clear;
    capture.setPointerCapture(event.pointerId);
  });
  card.addEventListener('pointermove', event => {
    if (!start || event.pointerId !== start.pointerId) return;
    if (!draggingItem && Math.hypot(event.clientX - start.x, event.clientY - start.y) < 8) return;
    move(event);
    event.preventDefault();
  });
  card.addEventListener('pointerup', async event => {
    if (!start || event.pointerId !== start.pointerId) return;
    await drop(event);
  });
  for (const type of ['pointercancel', 'lostpointercapture']) card.addEventListener(type, event => {
    if (start?.pointerId === event.pointerId) clear();
  });
}
let cancelCurrentDrag = null;
const openActionMenus = '.collection-menu[open], .card-actions-menu[open]';
const openBrowseMenus = openActionMenus + ', #browse-options[open]';
const actionMenuLayouts = new WeakMap();
// The native toggle event is deferred. Observe open before the next paint so
// a freshly opened menu cannot show at its unpositioned fallback coordinates.
new MutationObserver(changes => {
  for (const menu of new Set(changes.map(change => change.target))) {
    if (menu.isConnected) actionMenuLayouts.get(menu)?.();
  }
}).observe($('.library-layout'), {subtree: true, attributes: true, attributeFilter: ['open']});
document.addEventListener('keydown', event => {
  if (event.key === 'Escape') {
    cancelCurrentDrag?.();
    const cardMenu = $('.card-actions-menu[open]');
    if (cardMenu && !document.querySelector('dialog[open]')) {
      const restoreFocus = cardMenu.contains(document.activeElement);
      cardMenu.open = false;
      if (restoreFocus) cardMenu.querySelector('summary').focus({preventScroll: true});
      event.preventDefault();
      event.stopImmediatePropagation();
      return;
    }
    document.querySelectorAll(openBrowseMenus).forEach(menu => menu.open = false);
  }
});
function collectionButton(name, label = name) {
  const button = element('button', 'collection-chip');
  const labelBox = element('span', 'collection-label');
  labelBox.append(element('span', 'collection-name', label));
  const children = orderedChildren(name).length;
  if (children) labelBox.append(element('span', 'collection-children', `${children} subcollection${children === 1 ? '' : 's'}`));
  button.append(collectionIconNode(name), labelBox);
  if (pinnedCollections.includes(name)) { const pin = element('span', 'collection-pin', '★'); pin.title = 'Pinned'; button.append(pin); }
  button.append(element('span', 'collection-count', String(collectionCount(name)))); button.dataset.collection = name;
  button.title = collectionPath(name).join(' / ');
  button.setAttribute('aria-description', 'Drag to reorder or nest. Alt with Up or Down reorders; Left moves out; Right nests under the previous sibling.');
  button.setAttribute('aria-pressed', String($('#collection-filter').value === name));
  button.addEventListener('click', () => {
    if(inlineCollectionSearchOpen){chooseCollection(name);return;}
    if (children && $('#collection-filter').value === name) toggleCollectionBranch(name);
    else { if (children) collapsedCollections.delete(name); chooseCollection(name); }
  });
  setupDropTarget(button, name);
  return button;
}
function attachMenu(menu, summary, options, above = false) {
  menu.append(summary, options);
  actionMenuLayouts.set(menu, () => {
    delete options.dataset.menuPositioned;
    if (!menu.open) return;
    document.querySelectorAll(openActionMenus).forEach(other => { if (other !== menu) other.open = false; });

    const inset = 8, gap = 5;
    const viewport = window.visualViewport;
    const left = viewport?.offsetLeft ?? 0, top = viewport?.offsetTop ?? 0;
    let right = left + (viewport?.width ?? window.innerWidth);
    const bottom = top + (viewport?.height ?? window.innerHeight);
    if (!editor.hidden && window.innerWidth > 700) right = Math.min(right, editor.getBoundingClientRect().left);
    const width = right - left - 2 * inset;
    if (width <= 0) {
      menu.open = false;
      return;
    }
    const box = summary.getBoundingClientRect();
    options.style.setProperty('--action-menu-space', width + 'px');
    options.style.maxHeight = '';
    const height = options.offsetHeight;
    const roomAbove = box.top - top - inset - gap, roomBelow = bottom - box.bottom - inset - gap;
    const preferredRoom = above ? roomAbove : roomBelow;
    const otherRoom = above ? roomBelow : roomAbove;
    const placeAbove = preferredRoom >= height || preferredRoom >= otherRoom ? above : !above;
    options.style.maxHeight = Math.max(0, placeAbove ? roomAbove : roomBelow) + 'px';

    const anchorX = above ? box.right - options.offsetWidth : box.left;
    const anchorY = placeAbove ? box.top - gap - options.offsetHeight : box.bottom + gap;
    options.style.left = Math.max(left + inset, Math.min(anchorX, right - options.offsetWidth - inset)) + 'px';
    options.style.top = Math.max(top + inset, Math.min(anchorY, bottom - options.offsetHeight - inset)) + 'px';
    options.dataset.menuPositioned = '';
  });
}

let deletedCollections = [];
async function verifyCollectionLifecycleAccess(name, recovery) {
  if (!browserLocalViewer) return; // Native mutations check the on-disk registry.
  if (new URL(location.href).searchParams.has('library')) throw Error('Open your own library to change collections.');
  const affected = new Set([name]);
  for (const candidate of Object.keys(collectionParents)) if (collectionPath(candidate).includes(name)) affected.add(candidate);
  for (const ancestor of collectionPath(name)) affected.add(ancestor);
  if (recovery) {
    const parent = recovery.parentId ? Object.keys(collectionIds).find(value => collectionIds[value] === recovery.parentId) : recovery.parent;
    for (const ancestor of parent ? collectionPath(parent) : []) affected.add(ancestor);
    for (const [previous, id] of Object.entries(recovery.childIds || {})) {
      const child = id ? Object.keys(collectionIds).find(value => collectionIds[value] === id) : previous;
      if (child) for (const ancestor of collectionPath(child)) affected.add(ancestor);
    }
  }
  const ids = new Set([...affected].map(value => collectionIds[value]).filter(Boolean));
  if (recovery?.collectionId) ids.add(recovery.collectionId);
  let mounts;
  try { mounts = JSON.parse(globalThis.localStorage?.getItem('inntake-collection-mounts-v1') || '[]'); }
  catch { throw Error('Could not verify collection sharing access.'); }
  if (!Array.isArray(mounts) || mounts.some(row => !row || typeof row !== 'object' || typeof row.collection_id !== 'string' || typeof row.collection_name !== 'string')) throw Error('Could not verify collection sharing access.');
  const marked = [...affected].some(value => currentSharedRepositories[value]) || mounts.some(row => ids.has(row.collection_id) || ids.has(row.local_parent_id) || affected.has(row.collection_name));
  // Stable UUIDs identify ordinary private collections too; they are not grants.
  if (!browserSharingAvailable) {
    if (marked) throw Error('Connect to the sharing service before changing this shared collection.');
    return;
  }
  const module = await loadShareModule();
  const client = module.createShareClient();
  const listed = await client.listOwnerCollections();
  if (!Array.isArray(listed?.collections) || listed.collections.some(row => !row || typeof row.collection_id !== 'string' || !row.collection_id || typeof row.name !== 'string' || !row.name)) throw Error('Could not verify collection sharing access.');
  const registered = listed.collections.filter(row => ids.has(row.collection_id) || affected.has(row.name));
  if (marked && !registered.length) throw Error('Could not verify collection sharing access.');
  for (const row of registered) {
    const check = await client.checkOwnerCollectionDeletion(row.collection_id);
    if (check.safe !== true) throw Error('Close sharing for this collection and its subcollections before changing it.');
  }
}
async function changeCollectionLifecycle(action, name, recoveryId) {
  if ((globalThis.inntakeViewerCapabilities?.readOnly === true)) return;
  if (organizing) return;
  const parent = collectionParents[name] || '';
  if (action === 'delete' && !confirm(`Delete “${name}”?\n\nItems stay saved. Subcollections move to ${parent || 'the top level'}. Restore this collection and its memberships from Trash.`)) return;
  organizing = true;
  let result;
  try {
    const recovery = deletedCollections.find(row => row.recoveryId === recoveryId);
    await verifyCollectionLifecycleAccess(name, recovery);
    const response = await libraryFetch('/api/collections', {method: 'POST', headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({action, name, revision: collectionIconRevision, ...(recoveryId ? {recoveryId} : {})})});
    result = await response.json();
    if (!response.ok) throw Error(result.error || 'Could not change this collection.');
  } catch (error) { actionStatus(error.message); return; }
  finally { organizing = false; }
  if (action === 'delete' && $('#collection-filter').value === name) $('#collection-filter').value = parent;
  await loadCatalog(true);
  actionStatus(action === 'delete' ? 'Collection moved to Trash. Items kept.' : 'Collection restored.', 4000);
  if (action === 'delete') {
    const recovery = deletedCollections.findLast(row => row.name === name);
    const undo = element('button', 'secondary-action', 'Undo');
    undo.addEventListener('click', () => changeCollectionLifecycle('restore', name, recovery?.recoveryId));
    $('#action-status').append(document.createTextNode(' '), undo);
  }
}
function renderCollectionTrash() {
  const section = $('#trash-collections');
  const trash = $('#archive-filter').value === 'trash';
  section.hidden = !trash || !deletedCollections.length;
  $('#trash-items-heading').hidden = !trash;
  const list = $('#trash-collection-list'); list.replaceChildren();
  if (!trash) return;
  for (const recovery of deletedCollections) {
    const row = element('div', 'trash-collection-row');
    const title = element('span', '', recovery.name);
    title.prepend(collectionIconNode(recovery.name, recovery.icon));
    if (recovery.count) title.append(element('small', 'hint', ` · ${recovery.count}`));
    const restore = element('button', 'secondary-action', 'Restore');
    restore.setAttribute('aria-label', `Restore collection ${recovery.name}`);
    restore.addEventListener('click', () => changeCollectionLifecycle('restore', recovery.name, recovery.recoveryId));
    row.append(title, restore); list.append(row);
  }
}

function collectionMenu(name, inHeader = false) {
  if ((globalThis.inntakeViewerCapabilities?.readOnly === true)) return document.createDocumentFragment();
  const menu = element('details', 'collection-menu');
  const summary = element('summary', '', '⋯'); summary.setAttribute('aria-label', name ? `Collection actions for ${name}` : 'Library actions');
  const options = element('div', 'collection-menu-options');
  const actions = name ? [
    ['New subcollection', () => openCollectionDialog(true, name)],
    ['Edit collection', () => openCollectionDialog(false, null, name)],
    ...((browserLocalViewer || browserSharingAvailable) ? [['Share…', () => openShareDialog(name)]] : []),
  ] : [];
  if (name) actions.push(['Link playlist…', () => openPlaylistLink(name)], ['Delete collection…', () => changeCollectionLifecycle('delete', name)]);
  if (inHeader) {
    const show = $('#archive-filter').value !== 'trash';
    actions.push([show ? 'Go to trash' : 'Back to items', () => showTrash(show)]);
  }
  for (const [label, action] of actions) {
    const button = element('button', label === 'Delete collection…' ? 'delete-action' : '', label);
    button.addEventListener('click', () => { menu.open = false; action(); });
    options.append(button);
  }
  attachMenu(menu, summary, options);
  return menu;
}
function orderedChildren(parent) {
  const rank = name => { const index = collectionOrder.indexOf(name); return index < 0 ? Infinity : index; };
  return collectionNames().filter(name => (collectionParents[name] || null) === parent).sort((a, b) => {
    if (rank(a) !== rank(b)) return rank(a) < rank(b) ? -1 : 1;
    return Number(pinnedCollections.includes(b)) - Number(pinnedCollections.includes(a)) || titleOrder.compare(a, b);
  });
}
function flattenedCollections(parent = null) {
  return orderedChildren(parent).flatMap(name => [name, ...flattenedCollections(name)]);
}
function placedOrder(name, target, position) {
  const order = flattenedCollections().filter(n => n !== name);
  const parent = position === 'inside' ? target || null : collectionParents[target] || null;
  const siblings = orderedChildren(parent).filter(n => n !== name);
  const anchor = position === 'before' ? target : position === 'after' ? siblings[siblings.indexOf(target) + 1] : null;
  const index = anchor ? order.indexOf(anchor) : order.length;
  order.splice(index < 0 ? order.length : index, 0, name);
  return {parent, order};
}
function applyCollectionSettings(result) {
  collectionParents = result.settings.parents; pinnedCollections = result.settings.pinned;
  collectionAppearance = result.settings.appearance || {}; collectionOrder = result.settings.order || [];
  collectionIcons = result.settings.icons; collectionIconRevision = result.revision;
  updateFilters(); render();
}
async function maybeConfirmServiceReparent(name, oldParent, newParent) {
  if ((oldParent || null) === (newParent || null)) return {handled: false, proceed: true};
  if (!browserSharingAvailable) return {handled: false, proceed: true};
  try {
    const mod = await loadShareModule();
    const client = mod.createShareClient({
      getOwnerCsrfToken: () => serverCapabilities?.csrfToken || null,
      setOwnerCsrfToken: token => { if (serverCapabilities && token) serverCapabilities.csrfToken = token; },
    });
    const health = await client.probeHealth();
    if (!health.available) return {handled: false, proceed: true};
    const status = await client.getOwnerStatus();
    if (browserLocalViewer && (!status?.binding?.bound || !status?.binding?.verified)) return {handled: false, proceed: true};
    const listed = await client.listOwnerCollections();
    const cols = listed?.collections || [];
    const col = (collectionIds[name] && cols.find(c => c.collection_id === collectionIds[name])) || cols.find(c => c.name === name);
    if (!col) return {handled: false, proceed: true};
    const newParentObj = newParent ? ((collectionIds[newParent] && cols.find(c => c.collection_id === collectionIds[newParent])) || cols.find(c => c.name === newParent)) : null;
    if (newParent && !newParentObj) return {handled: false, proceed: true};
    const res = await mod.confirmOwnerReparent({
      collectionId: col.collection_id,
      collectionName: name,
      oldParentName: oldParent || null,
      newParentId: newParentObj ? newParentObj.collection_id : null,
      newParentName: newParent || null,
      shareClient: client,
    });
    return {handled: true, proceed: !res.cancelled};
  } catch (err) {
    actionStatus(err.message || 'Could not preview collection move.');
    return {handled: true, proceed: false};
  }
}

async function moveCollection(name, target, position, restore = null) {
  if ((globalThis.inntakeViewerCapabilities?.readOnly === true)) return;
  if (organizing || name === target || (target && inCollection(target, name))) return;
  organizing = true;
  try {
    const before = {parent: collectionParents[name] || null, order: flattenedCollections()};
    const placement = restore || placedOrder(name, target, position);
    const revision = collectionIconRevision;
    const reparentCheck = await maybeConfirmServiceReparent(name, before.parent, placement.parent);
    if (!reparentCheck.proceed) return;
    actionStatus('Moving collection…');
    if (reparentCheck.handled && !browserLocalViewer) {
      await loadCatalog(true, {allowCollectionSave: true});
      successStatus(restore ? 'Collection move undone.' : 'Collection moved.');
      return;
    }
    const response = await libraryFetch('/api/collections', {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify({name, parent: placement.parent, order: placement.order, pinned: pinnedCollections.includes(name), create: false, revision})});
    const result = await response.json();
    if (!response.ok) throw Object.assign(new Error(result.error || 'Could not move this collection.'), {status: response.status});
    if (target && position === 'inside') { collapsedCollections.delete(target); persistCollapsedCollections(); }
    applyCollectionSettings(result);
    if (reparentCheck.handled && browserLocalViewer) {
      await window.__inntakeSyncBoundWorkspace?.().catch(() => {});
    }
    if(restore)successStatus('Collection move undone.');
    else undoStatus('Collection moved.',()=>moveCollection(name,null,'inside',before));
  } catch (error) {
    if (error.status === 409) {
      await loadCatalog(true, {allowCollectionSave: true});
      actionStatus(error.message + ' Collections refreshed. Try the move again.');
    } else actionStatus(error.message);
  }
  finally { organizing = false; }
}
function setupCollectionDrag(row, name) {
  if ((globalThis.inntakeViewerCapabilities?.readOnly === true)) return;
  let start = null, destination = null, scrollFrame = null, lastPoint = null;
  let preview = null;
  function targetAt(event) {
    const target = document.elementFromPoint(event.clientX, event.clientY)?.closest('[data-folder], [data-folder-root]');
    if (!target) return null;
    if (target.dataset.folderRoot) return {row: target, name: null, position: 'inside'};
    const targetName = target.dataset.folder;
    if (name === targetName || inCollection(targetName, name)) return null;
    const rect = target.getBoundingClientRect(), ratio = (event.clientY - rect.top) / rect.height;
    return {row: target, name: targetName, position: ratio < .25 ? 'before' : ratio > .75 ? 'after' : 'inside'};
  }
  function clear() {
    if (start?.capture?.hasPointerCapture(start.id)) start.capture.releasePointerCapture(start.id);
    start = null; draggingCollection = null; lastPoint = null;
    cancelAnimationFrame(scrollFrame); scrollFrame = null;
    preview?.close(); preview = null; document.body.classList.remove('dragging-collection');
    document.querySelectorAll('.folder-before, .folder-after, .folder-inside').forEach(node => node.classList.remove('folder-before', 'folder-after', 'folder-inside'));
    destination = null; cancelCurrentDrag = null;
    updateDragNavigation(null);
  }
  function updateTarget(event) {
    document.querySelectorAll('.folder-before, .folder-after, .folder-inside').forEach(node => node.classList.remove('folder-before', 'folder-after', 'folder-inside'));
    destination = targetAt(event); destination?.row.classList.add('folder-' + destination.position);
    preview.move(event, !destination ? '' : !destination.name ? 'Move to top level' : `${destination.position === 'inside' ? 'Nest inside' : destination.position === 'before' ? 'Place before' : 'Place after'} ${destination.name}`);
  }
  function autoscroll() {
    if (!draggingCollection || !lastPoint) return;
    const p = lastPoint, scroller = navigationScrollerAt(p), bounds = scroller?.getBoundingClientRect();
    if (scroller && p.clientX >= bounds.left && p.clientX <= bounds.right && p.clientY >= bounds.top && p.clientY <= bounds.bottom) {
      const delta = p.clientY < bounds.top + 28 ? -7 : p.clientY > bounds.bottom - 28 ? 7 : 0;
      if (delta) { scroller.scrollTop += delta; updateDragNavigation(p); updateTarget(p); }
    }
    scrollFrame = requestAnimationFrame(autoscroll);
  }
  function lift() {
    draggingCollection = name; document.body.classList.add('dragging-collection');
    preview = liftDragPreview(row, name, row.querySelector('.collection-icon'), start);
    document.querySelectorAll('.collection-menu[open]').forEach(menu => menu.open = false);
    scrollFrame = requestAnimationFrame(autoscroll);
  }
  function move(event) {
    if (!preview) lift();
    lastPoint = event;
    updateDragNavigation(event);
    updateTarget(event);
  }
  async function drop(event) {
    const wasDragging = draggingCollection === name, destination = wasDragging ? targetAt(event) : null;
    clear();
    if (destination) await moveCollection(name, destination.name, destination.position);
  }
  const canStart = target => !organizing && !target.closest('.collection-menu, .collection-toggle, a, input, textarea, select, iframe, audio, video, summary, details, [contenteditable], [role="textbox"]');
  setupTouchDrag(row, {
    canStart: target => canStart(target) && !target.closest('.collection-icon'),
    lift(event) {
      if (organizing) return false;
      start = {x: event.clientX, y: event.clientY};
      lift(); move(event);
    },
    move, drop, cancel: clear
  });
  row.addEventListener('dragstart', event => event.preventDefault());
  row.addEventListener('pointerdown', event => {
    if (!event.isPrimary || event.button !== 0 || !canStart(event.target)) return;
    if (event.pointerType === 'touch' && !event.target.closest('.collection-icon')) return;
    const capture = event.target.closest('.collection-chip') || row;
    start = {x: event.clientX, y: event.clientY, id: event.pointerId, capture};
    capture.setPointerCapture(event.pointerId); cancelCurrentDrag = clear;
  });
  row.addEventListener('pointermove', event => {
    if (!start || event.pointerId !== start.id) return;
    if (!draggingCollection && Math.hypot(event.clientX - start.x, event.clientY - start.y) < 8) return;
    move(event); event.preventDefault();
  });
  row.addEventListener('pointerup', async event => {
    if (!start || event.pointerId !== start.id) return;
    await drop(event);
  });
  row.addEventListener('click', event => {
    if (row.dataset.skipClick) { event.preventDefault(); event.stopImmediatePropagation(); }
  }, true);
  for (const type of ['pointercancel', 'lostpointercapture']) row.addEventListener(type, event => {
    if (start?.id === event.pointerId) clear();
  });
  row.addEventListener('keydown', event => {
    if (!event.altKey || !['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'].includes(event.key) || event.target.closest('.collection-menu, .collection-toggle')) return;
    event.preventDefault();
    const parent = collectionParents[name] || null, siblings = orderedChildren(parent), index = siblings.indexOf(name);
    if (event.key === 'ArrowUp' && index > 0) moveCollection(name, siblings[index - 1], 'before');
    if (event.key === 'ArrowDown' && index < siblings.length - 1) moveCollection(name, siblings[index + 1], 'after');
    if (event.key === 'ArrowLeft' && parent) moveCollection(name, parent, 'after');
    if (event.key === 'ArrowRight' && index > 0) moveCollection(name, siblings[index - 1], 'inside');
  });
}

let navigationColumnScroll = [0, 0];
function rememberNavigationScroll() {
  for (const [index, column] of [...$('#collection-tree').querySelectorAll(':scope > .collection-column')].entries()) navigationColumnScroll[index] = column.scrollTop;
}
function arrangeCollectionColumns() {
  const tree = $('#collection-tree');
  const directList = tree.querySelector(':scope > ul');
  const items = directList ? [...directList.children] : [...tree.querySelectorAll(':scope > .collection-column > ul > li')];
  if (!items.length) return false;
  const count = document.body.classList.contains('compact-navigation') && items.length > 1 ? 2 : 1;
  if (!directList && tree.children.length === count) return false;
  if (!directList) rememberNavigationScroll();
  let split = items.length;
  if (count === 2) {
    // Keep every parent branch together. Use all descendants so folding a branch
    // does not move unrelated collections between the two columns.
    const names = collectionNames();
    const weights = items.map(item => names.filter(name => inCollection(name, item.querySelector(':scope > .collection-row').dataset.folder)).length);
    const half = weights.reduce((sum, weight) => sum + weight, 0) / 2;
    let sum = 0, difference = Infinity;
    for (let i = 1; i < items.length; i++) {
      sum += weights[i - 1];
      if (Math.abs(sum - half) < difference) { difference = Math.abs(sum - half); split = i; }
    }
  }
  const columns = [];
  for (let index = 0; index < count; index++) {
    const column = element('div', 'collection-column'), list = element('ul');
    column.dataset.column = index; column.setAttribute('role', 'group'); column.setAttribute('aria-label', count === 1 ? 'Collection list' : `Collections column ${index + 1}`);
    if (count === 2) column.tabIndex = inlineCollectionSearchOpen ? -1 : 0;
    list.append(...(index === 0 ? items.slice(0, split) : items.slice(split))); column.append(list); columns.push(column);
  }
  tree.style.setProperty('--navigation-columns', String(count)); tree.replaceChildren(...columns);
  columns.forEach((column, index) => { column.scrollTop = navigationColumnScroll[index] || 0; });
  return true;
}
function revealSelectedCollection() {
  const row = $('#collection-tree .selected'), column = row?.closest('.collection-column');
  if (!column) return;
  const bounds = column.getBoundingClientRect(), active = row.getBoundingClientRect();
  if (active.bottom > bounds.bottom) column.scrollTop += active.bottom - bounds.bottom + 8;
  else if (active.top < bounds.top) column.scrollTop -= bounds.top - active.top + 8;
}
function navigationScrollerAt(point) {
  return document.elementFromPoint(point.clientX, point.clientY)?.closest('#collection-tree .collection-column') || null;
}

let titleFitFrame = 0;
function scheduleTitleFit() {
  if (titleFitFrame) return;
  titleFitFrame = requestAnimationFrame(() => {
    titleFitFrame = 0;
    const name = $('#view-title .view-name');
    if (!name) return;
    name.style.fontSize = '';
    if (name.closest('main').classList.contains('narrow-content')) return;

    const available = name.getBoundingClientRect().width;
    const range = document.createRange();
    range.selectNodeContents(name);
    const required = range.getBoundingClientRect().width;
    if (!available || required <= available) return;

    const minimumSize = 18;
    const baseSize = parseFloat(getComputedStyle(name).fontSize);
    let size = Math.max(minimumSize, Math.floor(baseSize * available / required * 4) / 4);
    name.style.fontSize = `${size}px`;
    // Fixed letter spacing can keep a label slightly wider than the estimated size.
    while (size > minimumSize && range.getBoundingClientRect().width > available) {
      size = Math.max(minimumSize, size - .5);
      name.style.fontSize = `${size}px`;
    }
  });
}
document.fonts?.addEventListener('loadingdone', scheduleTitleFit);

let drawnTreeKey = null;
let inlineCollectionSearchOpen=false,inlineCollectionQuery='',inlineCollectionMatches=new Set(),inlineCollectionVisible=new Set(),inlineCollectionScroll=null;
function setInlineCollectionSearch(open){
  inlineCollectionSearchOpen=open;
  if(open){rememberNavigationScroll();inlineCollectionScroll=[...navigationColumnScroll];drawTreeContext();return;}
  inlineCollectionQuery='';inlineCollectionMatches=new Set();inlineCollectionVisible=new Set();drawTreeContext();
  if(inlineCollectionScroll){navigationColumnScroll=[...inlineCollectionScroll];for(const[index,column]of [...$('#collection-tree').querySelectorAll(':scope > .collection-column')].entries())column.scrollTop=navigationColumnScroll[index]||0;}
  inlineCollectionScroll=null;
}
function filterInlineCollections(query,matches){
  inlineCollectionQuery=query.trim();inlineCollectionMatches=new Set(matches.map(row=>row.name));inlineCollectionVisible=new Set();
  for(const name of inlineCollectionMatches)for(const ancestor of collectionPath(name))inlineCollectionVisible.add(ancestor);
  drawTreeContext();
}

function drawTreeContext() {
  loadCollapsedCollections();
  const selected = $('#collection-filter').value;
  const tree = $('#collection-tree');
  const key = JSON.stringify([selected, $('#archive-filter').value, collectionNames(), collectionParents,
    pinnedCollections, collectionOrder, collectionAppearance, collectionIcons, iconLibraryLoaded,
    [...collapsedCollections], trashReturn, browserSharingAvailable,inlineCollectionSearchOpen,inlineCollectionQuery,[...inlineCollectionMatches]]);
  if (key === drawnTreeKey) {
    // Counts change independently of the collection tree, menus and scroll positions.
    for (const button of document.querySelectorAll('#collection-tree [data-collection], #collection-all [data-collection]')) {
      const count = button.querySelector('.collection-count');
      const value = String(button.dataset.collection ? collectionCount(button.dataset.collection) : sources.filter(matchesArchive).length);
      if (count && count.textContent !== value) count.textContent = value;
    }
    renderLinkedPlaylists($('#archive-filter').value === 'trash' ? '' : selected);
    return;
  }
  drawnTreeKey = key;
  rememberNavigationScroll();
  const focusedName = tree.contains(document.activeElement) ? document.activeElement.dataset.collection ?? null : null;
  const focusedBranch = tree.contains(document.activeElement) ? document.activeElement.dataset.branch ?? null : null;
  tree.replaceChildren();
  const allContainer = $('#collection-all'); allContainer.replaceChildren();
  const allRow = element('div', 'collection-row all-items-row' + (!selected ? ' selected' : ''));
  const all = element('button', 'collection-chip');
  all.append(collectionIconNode('', 'icon:grid'), element('span', 'collection-name', (globalThis.inntakeViewerCapabilities?.readOnly === true) ? 'All shared items' : 'All items'), element('span', 'collection-count', String(sources.filter(matchesArchive).length)));
  if(inlineCollectionSearchOpen)all.tabIndex=-1;
  all.dataset.collection = ''; all.setAttribute('aria-pressed', String(!selected)); all.addEventListener('click', () => chooseCollection(''));
  if (selected && !(globalThis.inntakeViewerCapabilities?.readOnly === true)) { all.dataset.dropRemove = 'true'; all.title = 'Drop here to remove from this collection. The item stays saved.'; }
  allRow.append(all); allRow.dataset.folderRoot = 'true'; allContainer.append(allRow);
  const names = collectionNames();
  $('#collection-list-title').textContent = `Collections · ${names.length}`;
  function childrenOf(parent, container, seen = new Set()) {
    const list = element('ul');
    const children = orderedChildren(parent);
    for (const name of children) {
      if(inlineCollectionQuery&&!inlineCollectionVisible.has(name))continue;
      if (seen.has(name)) continue;
      seen.add(name);
      const item = element('li'), row = element('div', 'collection-row' + (name === selected ? ' selected' : ''));
      row.dataset.folder = name;
      const childCount = orderedChildren(name).length;
      if (childCount) {
        row.classList.add('has-children');
        const toggle = element('button', 'collection-toggle');
        toggle.dataset.branch = name;
        if(inlineCollectionSearchOpen)toggle.tabIndex=-1;
        if(inlineCollectionQuery)toggle.disabled=true;
        toggle.setAttribute('aria-label', `${collapsedCollections.has(name)&&!inlineCollectionQuery ? 'Expand' : 'Collapse'} ${name} (${childCount} subcollection${childCount === 1 ? '' : 's'})`);
        toggle.setAttribute('aria-expanded', String(Boolean(inlineCollectionQuery)||!collapsedCollections.has(name)));
        const icon = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
        icon.setAttribute('viewBox', '0 0 12 12'); icon.setAttribute('aria-hidden', 'true');
        const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
        path.setAttribute('d', 'm4 2 4 4-4 4'); path.setAttribute('stroke', 'currentColor'); path.setAttribute('stroke-width', '1.5'); path.setAttribute('fill', 'none');
        icon.append(path); toggle.append(icon); toggle.addEventListener('click', () => toggleCollectionBranch(name)); row.append(toggle);
      } else row.append(element('span', 'collection-spacer'));
      const chip=collectionButton(name);if(inlineCollectionSearchOpen){chip.dataset.searchMatch=String(!inlineCollectionQuery||inlineCollectionMatches.has(name));if(chip.dataset.searchMatch==='false')chip.tabIndex=-1;}row.append(chip);
      if (!(globalThis.inntakeViewerCapabilities?.readOnly === true)){const menu=collectionMenu(name);if(inlineCollectionSearchOpen)menu.querySelector('summary').tabIndex=-1;row.append(menu);}
      if(!inlineCollectionQuery)setupCollectionDrag(row,name);item.append(row);list.append(item);
      if (!collapsedCollections.has(name)||inlineCollectionQuery) childrenOf(name, item, seen);
    }
    if (children.length) container.append(list);
  }
  childrenOf(null, tree);arrangeCollectionColumns();tree.dataset.searching=String(inlineCollectionSearchOpen);
  if(inlineCollectionQuery&&!inlineCollectionMatches.size)tree.append(element('p','collection-search-empty','No collections')); 
  if (selected !== lastNavigatedCollection) {
    revealSelectedCollection();
    lastNavigatedCollection = selected;
  }
  if (focusedName !== null) [...tree.querySelectorAll('[data-collection]')].find(button => button.dataset.collection === focusedName)?.focus({preventScroll: true});
  else if (focusedBranch !== null) [...tree.querySelectorAll('[data-branch]')].find(button => button.dataset.branch === focusedBranch)?.focus({preventScroll: true});
  const crumbs = $('#collection-breadcrumbs'); crumbs.replaceChildren();
  for (const name of collectionPath(selected).slice(0, -1)) {
    if (crumbs.childElementCount) crumbs.append(element('span', '', '/'));
    const button = element('button', '', name);
    button.addEventListener('click', () => chooseCollection(name));
    crumbs.append(button);
  }
  const title = $('#view-title');
  const trash = $('#archive-filter').value === 'trash';
  const label = selected || ((globalThis.inntakeViewerCapabilities?.readOnly === true) ? window.inntakeReadOnlyRootName : trash ? 'Trash' : 'All items');
  const previousName = title.querySelector('.view-name');
  const viewName = previousName?.textContent === label ? previousName : element('span', 'view-name', label);
  const trashBack = $('#trash-back');
  const titleWidthChanged = viewName !== previousName
    || Boolean(title.querySelector('.collection-icon')) !== Boolean(selected)
    || trashBack.hidden !== !trash;
  viewName.title = selected;
  title.replaceChildren(...(selected ? [collectionIconNode(selected), viewName] : [viewName]));
  $('#current-collection-menu').replaceChildren(collectionMenu(selected, true));
  trashBack.hidden = !trash;
  const returnTo = trashReturn?.collection || 'All items';
  trashBack.setAttribute('aria-label', `Back to ${returnTo}`);
  trashBack.title = `Back to ${returnTo}`;
  renderLinkedPlaylists(trash ? '' : selected);
  applyAppearance();
  if (titleWidthChanged) scheduleTitleFit();
}
document.addEventListener('click', event => {
  document.querySelectorAll(openBrowseMenus).forEach(menu => { if (!menu.contains(event.target)) menu.open = false; });
});
$('#collection-tree').addEventListener('scroll', () => { rememberNavigationScroll(); document.querySelectorAll('.collection-menu[open]').forEach(menu => menu.open = false); }, true);
window.addEventListener('resize', () => document.querySelectorAll(openBrowseMenus).forEach(menu => menu.open = false));
const closeCardMenu = () => { const menu = $('.card-actions-menu[open]'); if (menu) menu.open = false; };
window.addEventListener('scroll', closeCardMenu, {passive: true});
window.visualViewport?.addEventListener('resize', closeCardMenu);
window.visualViewport?.addEventListener('scroll', closeCardMenu, {passive: true});
$('#browse-options').addEventListener('toggle', () => {
  if (!$('#browse-options').open) return;
  const panel = $('#browse-options .filter-panel'), summary = $('#filter-summary').getBoundingClientRect();
  panel.style.left = Math.max(12, Math.min(summary.left, window.innerWidth - panel.offsetWidth - 12)) + 'px';
  panel.style.top = Math.max(12, Math.min(summary.bottom + 8, window.innerHeight - panel.offsetHeight - 12)) + 'px';
});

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

async function changeItem(source, patch, {undoing=false} = {}) {
  if ((globalThis.inntakeViewerCapabilities?.readOnly === true)) return false;
  if (organizing) return false;
  if (drafts.has(source.id) && !await saveDraft(source)) return false;
  organizing = true;
  const before = Object.fromEntries(Object.keys(patch).map(key => [key, itemData(source)[key] ?? null]));
  const flight = {id: source.id, promise: (async () => {
    const response = await libraryFetch(`/api/items/${source.id}`, {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify({revision: itemData(source).revision, ...patch})});
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || 'Could not update this item.');
    annotations[source.id] = result.item;
    replaceSources(sources.map(s => s.id === source.id ? result.source : s));
    const pending = drafts.get(source.id);
    if (pending) {
      // This is our acknowledged mutation, not an external revision. Rebase
      // unchanged patch fields, retaining anything typed/selected while waiting.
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
    if (editing?.id === source.id) { editorRevision = result.item.revision; editorBaseline = editorSnapshot(result.item); }
    return result;
  })()};
  itemMutationInFlight = flight;
  try {
    const result = await flight.promise;
    if (itemMutationInFlight === flight) itemMutationInFlight = null;
    if (editing?.id === source.id && result.item.trashed) await closeEditor();
    else if (editing?.id === source.id) {
      editing = result.source; editorRevision = result.item.revision;
      renderCollectionChecks(drafts.get(source.id)?.collections || result.item.collections);
    }
    updateFilters(); render();
    const message = 'trashed' in patch ? (patch.trashed ? 'Moved to Trash.' : 'Item restored.') :
      (patch.collections?.length ? 'Collections updated.' : 'Removed from collections. This item stays saved in All items.');
    const undoAction=()=>changeItem(sources.find(s=>s.id===source.id)||source,before,{undoing:true});
    if(result.warning){actionStatus(result.warning);const undo=element('button','secondary-action','Undo');undo.addEventListener('click',()=>{actionStatus('');undoAction();});$('#action-status').append(document.createTextNode(' '),undo);}
    else if(undoing)successStatus('Change undone.');
    else undoStatus(message,undoAction);
    return true;
  } catch (error) { actionStatus(error.message); return false; }
  finally { if (itemMutationInFlight === flight) itemMutationInFlight = null; organizing = false; }
}
function trashButton(source, menu) {
  const trashed = itemData(source).trashed;
  const button = element('button', trashed ? 'edit-button' : 'delete-action', trashed ? 'Restore' : 'Delete');
  button.addEventListener('click', () => {
    if (menu) menu.open = false;
    changeItem(source, {trashed: !trashed});
  });
  return button;
}
function openMoveDialog(source) {
  if ((globalThis.inntakeViewerCapabilities?.readOnly === true)) return;
  movingSource = source; $('#move-item-title').textContent = source.title; $('#move-status').textContent = '';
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
function collectionSettingsState() {
  const entries = value => Object.entries(value || {}).sort(([a], [b]) => a.localeCompare(b));
  return JSON.stringify([entries(collectionParents), [...pinnedCollections].sort(), entries(collectionAppearance),
    collectionOrder, entries(collectionIcons), entries(collectionIds), deletedCollections]);
}
function openCollectionDialog(create = false, parent = null, selectedName = null) {
  if ((globalThis.inntakeViewerCapabilities?.readOnly === true)) return;
  const select = $('#organize-collection'); select.replaceChildren();
  const option = element('option', '', '+ New collection'); option.value = ''; select.append(option);
  for (const name of sortedCollections()) { const option = element('option', '', collectionPath(name).join(' / ')); option.value = name; select.append(option); }
  select.value = create ? '' : selectedName || $('#collection-filter').value || '';
  treeRevision = collectionIconRevision;
  treeSnapshot = collectionSettingsState();
  $('#new-collection-name').value = ''; $('#collection-save-status').textContent = '';
  $('#collection-dialog-title').textContent = create ? (parent ? 'New subcollection' : 'New collection') : 'Edit collection';
  loadCollectionForm(parent);
  $('#collection-dialog').showModal();
}
function loadCollectionForm(parent = null) {
  const name = $('#organize-collection').value;
  $('#new-collection-label').hidden = false;
  $('#collection-name-label').textContent = name ? 'Name' : 'New collection name';
  $('#new-collection-name').value = name;
  $('#new-collection-name').disabled = Boolean(name && !collectionRenameAvailable);
  if (name && !collectionRenameAvailable) $('#collection-save-status').textContent = 'Reload the app or restart the local library server to rename collections.';
  collectionSelect($('#collection-parent'), name ? collectionParents[name] : parent, 'Top level', name);
  $('#collection-pinned').checked = name ? pinnedCollections.includes(name) : false;
  const appearance = collectionAppearance[name];
  $('#collection-theme').value = appearance?.theme || '';
  $('#collection-motion').value = appearance ? !appearance.motion ? 'off' : appearance.motionOverride ? 'on' : 'system' : 'on';
  pickerIcon = collectionIcons[name] || null;
  $('#icon-custom').value = pickerIcon && !pickerIcon.startsWith('icon:') && !pickerIcon.startsWith('lucide:') ? pickerIcon : '';
  $('#icon-search').value = ''; iconResultLimit = 80; renderIconPicker();
  refreshIconPreview();
  refreshThemePreview(true);
}
$('#collection-new').addEventListener('click', () => openCollectionDialog(true));
let glowEdited = false;
function refreshThemePreview(resetColors = false) {
  const name = $('#organize-collection').value || $('#new-collection-name').value;
  const theme = $('#collection-theme').value;
  const parent = $('#collection-parent').value;
  const inherited = parent ? appearanceFor(parent) : {theme: name ? 'auto' : 'moss', motion: true, motionOverride: true, seed: name};
  const saved = collectionAppearance[name];
  const appearance = theme ? {theme, seed: name} : inherited;
  const palette = paletteFor(name, appearance);
  if (resetColors) {
    const colors = theme && saved?.theme === theme && saved.colors ? saved.colors : palette.slice(3);
    glowEdited = false;
    colors.forEach((color, i) => {
      $('#theme-color-' + i).value = color;
      $('#glow-hex-' + i).value = color;
    });
  }
  for (let i = 0; i < 3; i++) {
    palette[3 + i] = $('#theme-color-' + i).value;
  }
  $('#collection-motion').disabled = !theme;
  const preview = $('#theme-preview'); preview.style.background = glowSurface(glowSurface(palette[0],palette[3],22),palette[4],9);
  ['--glow-a', '--glow-b', '--glow-c'].forEach((key, i) => preview.style.setProperty(key, palette[i + 3]));
  const sample = $('#theme-preview-name');
  sample.textContent = name || 'Collection';
  sample.style.color = accentOn(palette[3], '#49443f');
  if (currentStyle === 'pixel') {
    paintPixelLight(preview.querySelector('.inn-rays'), palette.slice(3), 1.7, palette[2]);
  } else if (currentStyle === 'pasteinn') {
    paintInnLight(preview.querySelector('.inn-rays'), palette.slice(3), 1.7, palette[0], palette[2]);
  }
  const motion = theme ? $('#collection-motion').value !== 'off' : inherited.motion;
  const explicit = theme ? $('#collection-motion').value === 'on' : inherited.motionOverride;
  preview.classList.toggle('motion-explicit', Boolean(explicit));
  for (const blob of preview.querySelectorAll('.ambient div')) blob.style.animationPlayState = motion ? 'running' : 'paused';
  $('#motion-note').textContent = window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'Reduce Motion is enabled on this device. Choose Animated to allow motion here.' : 'Preview updates as you choose. Save to apply to this collection.';
}
$('#collection-theme').addEventListener('change', () => refreshThemePreview(true));
$('#collection-parent').addEventListener('change', () => refreshThemePreview(!glowEdited));
$('#collection-motion').addEventListener('change', () => refreshThemePreview());
function editGlow(index, hex) {
  const theme = $('#collection-theme');
  if (!theme.value) {
    const parent = $('#collection-parent').value;
    const inherited = appearanceFor(parent);
    theme.value = parent ? inherited.theme : 'auto';
    $('#collection-motion').value = !inherited.motion ? 'off' : inherited.motionOverride ? 'on' : 'system';
  }
  glowEdited = true;
  $('#theme-color-' + index).value = hex;
  refreshThemePreview();
}
for (let i = 0; i < 3; i++) {
  const swatch = $('#theme-color-' + i), hex = $('#glow-hex-' + i);
  const fromSwatch = () => {
    hex.value = swatch.value;
    editGlow(i, swatch.value);
  };
  swatch.addEventListener('input', fromSwatch);
  swatch.addEventListener('change', fromSwatch);
  hex.addEventListener('input', () => {
    if (/^#?[0-9a-f]{6}$/i.test(hex.value)) editGlow(i, '#' + hex.value.replace('#',''));
  });
}
$('#new-collection-name').addEventListener('input', () => refreshThemePreview(!glowEdited));
$('#organize-collection').addEventListener('change', () => loadCollectionForm());
$('#collection-dialog-close').addEventListener('click', () => { if (!organizing) $('#collection-dialog').close(); });
$('#collection-dialog').addEventListener('cancel', event => { if (organizing) event.preventDefault(); });
$('#collection-save').addEventListener('click', async () => {
  if (organizing) return;
  const selected = $('#organize-collection').value;
  const name = $('#new-collection-name').value.trim();
  if (selected && name !== selected && !collectionRenameAvailable) { $('#collection-save-status').textContent = 'Reload the app or restart the local library server to rename collections.'; return; }
  if (!name) { $('#collection-save-status').textContent = 'Enter a collection name.'; $('#new-collection-name').focus(); return; }
  if (name.length > 100 || /[\u0000-\u001f\u007f]/.test(name)) { $('#collection-save-status').textContent = 'Use a collection name up to 100 characters.'; return; }
  for (const field of document.querySelectorAll('.theme-colors input[type=text]')) {
    if (!/^#?[0-9a-f]{6}$/i.test(field.value)) {
      $('#collection-save-status').textContent = 'Enter a six-digit hex colour.';
      field.focus();
      return;
    }
  }
  organizing = true; $('#collection-save').disabled = true;
  try {
    const nextParent = $('#collection-parent').value || null;
    const oldParent = selected ? (collectionParents[selected] || null) : null;
    if (selected && name !== selected && nextParent !== oldParent) throw Error('Rename the collection first, then move it.');
    if (selected && name !== selected && editing && !await saveDraft(editing)) { $('#collection-save-status').textContent = 'Save or recover the open item before renaming its collection.'; return; }
    let reparentHandled = false;
    if (selected && nextParent !== oldParent) {
      const check = await maybeConfirmServiceReparent(selected, oldParent, nextParent);
      if (!check.proceed) { organizing = false; $('#collection-save').disabled = false; return; }
      reparentHandled = check.handled;
    }
    const appearance = $('#collection-theme').value ? {theme: $('#collection-theme').value, motion: $('#collection-motion').value !== 'off', motionOverride: $('#collection-motion').value === 'on', colors: [0, 1, 2].map(i => $('#theme-color-' + i).value)} : null;
    if (reparentHandled && !browserLocalViewer) {
      await loadCatalog(true, {allowCollectionSave: true});
      updateFilters(); $('#collection-filter').value = name; render(); $('#collection-dialog').close();
      successStatus('Collection saved.');
      return;
    }
    const response = await libraryFetch('/api/collections', {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify({ name, ...(selected && name !== selected ? {previousName: selected} : {}), parent: nextParent, pinned: $('#collection-pinned').checked, appearance, icon: pickerIcon, create: !selected, revision: treeRevision })});
    const result = await response.json();
    if (!response.ok) throw Object.assign(new Error(result.error || 'Could not save this collection.'), {status: response.status});
    collectionParents = result.settings.parents; pinnedCollections = result.settings.pinned;
    collectionAppearance = result.settings.appearance || {};
    collectionOrder = result.settings.order || [];
    collectionIcons = result.settings.icons; collectionIconRevision = result.revision;
    if (result.settings.collectionIds) collectionIds = result.settings.collectionIds;
    if (selected && name !== selected) {
      if (collapsedCollections.delete(selected)) { collapsedCollections.add(name); persistCollapsedCollections(); }
      for (const draft of drafts.values()) if (draft.collections?.includes(selected)) draft.collections = draft.collections.map(value => value === selected ? name : value);
      persistDrafts();
      await loadCatalog(true, {allowCollectionSave: true});
    }
    if (reparentHandled && browserLocalViewer) {
      await window.__inntakeSyncBoundWorkspace?.().catch(() => {});
    }
    updateFilters(); $('#collection-filter').value = name; render(); $('#collection-dialog').close();
    successStatus('Collection saved.');
  } catch (error) {
    if (error.status === 409) {
      const refreshed = await loadCatalog(true, {allowCollectionSave: true});
      if (refreshed !== false && !catalogError && treeSnapshot === collectionSettingsState()) {
        treeRevision = collectionIconRevision;
        $('#collection-save-status').textContent = error.message + ' Collections refreshed. Your details are kept; press Save to retry.';
      } else $('#collection-save-status').textContent = error.message + ' Your details are kept. Close and reopen the collection to review the saved settings.';
    } else $('#collection-save-status').textContent = error.message;
  }
  finally { organizing = false; $('#collection-save').disabled = false; }
});

function refreshIconPreview() {
  const name = $('#organize-collection').value || $('#new-collection-name').value;
  $('#icon-preview').replaceChildren(collectionIconNode(name, pickerIcon));
  for (const button of $('#icon-options').children) button.setAttribute('aria-pressed', String(button.dataset.icon === (pickerIcon || suggestedIcon(name))));
}
const popularIconNames = ['folder', 'lightbulb', 'bookmark', 'book-open', 'wrench', 'cpu', 'circuit-board', 'bot', 'code', 'terminal', 'database', 'server', 'house', 'camera', 'image', 'video', 'youtube', 'music', 'headphones', 'coffee', 'sprout', 'microscope', 'flask-conical', 'atom', 'rocket', 'plane', 'bike', 'car', 'map', 'compass', 'palette', 'brush', 'pencil', 'notebook', 'list-todo', 'calendar', 'heart', 'star', 'archive', 'package', 'layers', 'network', 'shield', 'key', 'gamepad-2', 'lamp', 'sun', 'moon'];
function renderIconPicker() {
  const words = $('#icon-search').value.toLowerCase().trim().split(/\s+/).filter(Boolean);
  const legacy = Object.entries(iconPaths).map(([name, [label]]) => ({value: 'icon:' + name, label, search: `${name} ${label}`.toLowerCase()}));
  const names = [...new Set([...popularIconNames.filter(name => lucideIcons[name]), ...Object.keys(lucideIcons).sort()])];
  const all = [...legacy, ...names.map(name => ({value: 'lucide:' + name, label: name.replace(/-/g, ' '), search: `${name.replace(/-/g, ' ')} ${(lucideTags[name] || []).join(' ')}`}))];
  const matches = all.filter(icon => words.every(word => icon.search.includes(word)));
  if (words.length) matches.sort((a, b) => Number(b.label.toLowerCase() === words.join(' ')) - Number(a.label.toLowerCase() === words.join(' ')));
  const box = $('#icon-options'), scroll = box.scrollTop; box.replaceChildren();
  for (const item of matches.slice(0, iconResultLimit)) {
    const button = element('button'); button.type = 'button'; button.dataset.icon = item.value; button.title = item.label;
    button.setAttribute('aria-label', item.label + ' icon'); button.append(collectionIconNode('', item.value), element('span', 'icon-label', item.label));
    button.addEventListener('click', () => { pickerIcon = item.value; $('#icon-custom').value = ''; refreshIconPreview(); }); box.append(button);
  }
  box.scrollTop = scroll;
  $('#icon-more').hidden = matches.length <= iconResultLimit;
  $('#icon-results').textContent = iconLibraryLoaded ? `${matches.length.toLocaleString()} ${words.length ? 'matching icons' : 'icons'}${matches.length > iconResultLimit ? ` · showing ${iconResultLimit}` : ''}` : 'Built-in icons · loading Lucide…';
  refreshIconPreview();
}
$('#icon-search').addEventListener('input', () => { iconResultLimit = 80; $('#icon-options').scrollTop = 0; renderIconPicker(); });
$('#icon-more').addEventListener('click', () => { iconResultLimit += 80; renderIconPicker(); });
async function loadIconLibrary() {
  try {
    const response = await fetch((globalThis.inntakeViewerCapabilities?.readOnly === true) ? '/app/lucide-icons.json' : browserLocalViewer ? './lucide-icons.json' : '/lucide-icons.json'); if (!response.ok) throw new Error('Icon library unavailable');
    const data = await response.json(); lucideIcons = data.icons; lucideTags = data.tags || {}; iconLibraryLoaded = true;
    renderIconPicker();
    const refresh = () => {
      if (organizing || draggingItem || draggingCollection) { setTimeout(refresh, 150); return; }
      if (sources.length) render();
    }; refresh();
  } catch { $('#icon-results').textContent = 'Built-in icons available. Reload this page to retry loading Lucide.'; }
}
renderIconPicker();
$('#icon-custom').addEventListener('input', () => { pickerIcon = $('#icon-custom').value.trim() || null; refreshIconPreview(); });
$('#icon-reset').addEventListener('click', () => { pickerIcon = null; $('#icon-custom').value = ''; refreshIconPreview(); });
function renderSharedRepositories(repositories) {
  if ((globalThis.inntakeViewerCapabilities?.readOnly === true)) { $('#shared-collections').replaceChildren(); $('#shared-collections').hidden=true; return; }
  const nav = $('#shared-collections');
  nav._repositoriesKey = JSON.stringify([repositories, collectionIds]);
  nav.replaceChildren();
  const here = browserLocalViewer && new URL(location.href).searchParams.get('library')?.toLowerCase();
  if (here) {
    const home = element('a', '', '← My library');
    home.href = new URL(location.pathname, location.origin).href;
    nav.append(home);
  }
  for (const [name, repo] of Object.entries(repositories || {})) {
    if (typeof repo !== 'string' || !/^[a-z0-9][a-z0-9-]{0,38}\/[a-z0-9_.-]{1,100}$/i.test(repo) || repo.split('/')[1].match(/^\.{1,2}$/) || repo.toLowerCase() === here) continue;
    const url = browserLocalViewer ? new URL(location.pathname, location.origin) : new URL('https://inntake.app/app/');
    url.searchParams.set('library', repo.toLowerCase());
    url.searchParams.set('collection', name);
    const link = element('a', '', name);
    link.href = url.href;
    link.title = 'Shared collection · ' + repo;
    const marker = element('span', '', '↗');
    marker.setAttribute('aria-hidden', 'true');
    link.prepend(marker);
    nav.append(link);
  }
  loadShareModule().then(mod => {
    const mounts = mod.readLocalMounts();
    for (const mount of mounts) {
      const targetBase = new URL('./shared.html', location.href).href;
      const link = element('a', '', mount.collection_name);
      link.href = mod.buildMountOpenUrl(targetBase, mount.collection_id, mount.source_endpoint);
      const parentName = mount.local_parent_id
        ? (Object.entries(collectionIds).find(([, cid]) => cid === mount.local_parent_id)?.[0] || mount.local_parent_id)
        : '';
      link.title = `Mounted shared collection (${mount.collection_id})${parentName ? ` · under ${parentName}` : ''}`;
      const marker = element('span', '', '↗');
      marker.setAttribute('aria-hidden', 'true');
      link.prepend(marker);
      nav.append(link);
    }
    nav.hidden = !nav.childElementCount;
  }).catch(() => {});
  nav.hidden = !nav.childElementCount;
}
let requestedCollection = (globalThis.inntakeViewerCapabilities?.readOnly === true) ? window.inntakeReadOnlyRootName : browserLocalViewer && new URLSearchParams(location.search).get('library')
  ? new URLSearchParams(location.search).get('collection') : null;
function updateFilters() {
  const nav = $('#categories');
  if (!nav.childElementCount) for (const [key, label] of [['', 'All'], ...categories]) {
    const button = element('button');
    button.append(element('span', '', label), element('span', 'category-count'));
    button.dataset.category = key;
    if (key) button.prepend(dot(key));
    button.setAttribute('aria-pressed', String(key === activeCategory));
    button.addEventListener('click', () => { activeCategory = key; render(); });
    nav.append(button);
  }
  const select = $('#collection-filter');
  let previous = select.value;
  if (libraryId && !collectionSelectionLoaded) {
    collectionSelectionLoaded = true;
    try { previous = localStorage.getItem(`personal-library-collection-${libraryId}`) ?? previous; } catch {}
  }
  const collections = sortedCollections();
  if (requestedCollection && collections.includes(requestedCollection)) {
    previous = requestedCollection;
    requestedCollection = null;
  }
  const choices = ['', ...collections];
  const existing = new Map([...select.children].map(option => [option.value, option]));
  for (const option of [...select.children]) if (!choices.includes(option.value)) option.remove();
  for (const [index, name] of choices.entries()) {
    const option = existing.get(name) || element('option');
    option.value = name;
    const label = name ? collectionPath(name).join(' / ') + ' (' + collectionCount(name) + ')' : 'All items';
    if (option.textContent !== label) option.textContent = label;
    if (select.children[index] !== option) select.insertBefore(option, select.children[index] || null);
  }
  select.value = collections.includes(previous) ? previous : '';
  drawCollectionShortcuts();

}

function videoStart(value) {
  const url = webLink(value);
  if (!url) return 0;
  const raw = url.searchParams.get('t') || url.searchParams.get('start') || new URLSearchParams(url.hash.slice(1)).get('t') || '';
  if (/^\d+$/.test(raw)) return Math.min(Number(raw), 2147483647);
  const units = /^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?$/.exec(raw);
  if (units && raw) return Math.min(Number(units[1] || 0) * 3600 + Number(units[2] || 0) * 60 + Number(units[3] || 0), 2147483647);
  const clock = /^(\d+):(\d{1,2})(?::(\d{1,2}))?$/.exec(raw);
  return clock ? Number(clock[1]) * (clock[3] ? 3600 : 60) + Number(clock[2]) * (clock[3] ? 60 : 1) + Number(clock[3] || 0) : 0;
}

function timeLabel(seconds) {
  return [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60]
    .slice(seconds >= 3600 ? 0 : 1).map((value, index) => index ? String(value).padStart(2, '0') : String(value)).join(':');
}

function externalButton(source, className = '') {
  const link = sourceLink(source, '↗');
  link.className = 'external-link ' + className;
  link.setAttribute('aria-label', `Open original: ${source.title}`);
  link.title = 'Open original in a new tab';
  return link;
}


function appendInline(node, text, source) {
  const pattern = /\[([^\]]+)\]\(([^)]+)\)|\*\*([^*]+)\*\*|`([^`]+)`/g;
  let last = 0;
  for (const match of text.matchAll(pattern)) {
    node.append(document.createTextNode(text.slice(last, match.index)));
    if (match[1]) {
      const target = match[2];
      const related = sources.find(s => target === s.id + '.md' || target === 'entries/' + s.id + '.md');
      if (related) {
        const link = element('button', 'inline-entry-link', match[1]);
        link.addEventListener('click', () => openEditor(related));
        node.append(link);
      } else {
        try {
          const url = webLink(target) || new URL(target, location.origin + localPath(source.path));
          if (['http:', 'https:'].includes(url.protocol) && (url.origin !== location.origin || url.pathname.startsWith('/files/'))) node.append(sourceLink({ url: url.href }, match[1]));
          else node.append(document.createTextNode(match[1]));
        } catch { node.append(document.createTextNode(match[1])); }
      }
    } else node.append(element(match[3] ? 'strong' : 'code', '', match[3] || match[4]));
    last = match.index + match[0].length;
  }
  node.append(document.createTextNode(text.slice(last)));
}

function renderFullNote(source, overview) {
  const body = (source.fullText || source.summary || '').trim().replace(/^# [^\n]*\n?/, '').trim();
  let paragraph = null, list = null;
  for (const line of body.split('\n')) {
    if (/^\s*!\[[^\]]*\]\([^)]+\)\s*$/.test(line)) continue;
    const heading = /^(#{1,6})\s+(.+)$/.exec(line);
    const bullet = /^\s*[-*]\s+(.+)$/.exec(line);
    if (heading) {
      paragraph = list = null;
      const node = element('h3'); appendInline(node, heading[2], source); overview.append(node);
    } else if (bullet) {
      paragraph = null;
      if (!list) { list = element('ul'); overview.append(list); }
      const node = element('li'); appendInline(node, bullet[1], source); list.append(node);
    } else if (!line.trim()) paragraph = list = null;
    else {
      list = null;
      if (!paragraph) { paragraph = element('p'); overview.append(paragraph); }
      else paragraph.append(document.createTextNode('\n'));
      appendInline(paragraph, line, source);
    }
  }
  const links = element('section', 'source-links');
  links.append(element('h3', '', 'Originals & attachments'));
  links.append(sourceLink({path: source.path}, 'Open Markdown entry ↗'));
  const copy = contextCopyButton({...source, url: null, images: []}); copy.textContent = 'Copy full note'; links.append(copy);
  for (const url of source.urls || []) links.append(sourceLink({ url }, url));
  for (const attachment of [...source.images || [], ...source.attachments || []]) links.append(sourceLink(attachment, attachment.title));
  overview.append(links);
}

function genericLinkPreview(source) {
  const preview = source.linkPreview;
  if (!preview || !webLink(source.url) || youtubeVideoId(source.url) || source.images?.length) return null;
  const path = typeof preview.image === 'string' ? preview.image.replace(/^\/files\//, '') : '';
  return {
    title: typeof preview.title === 'string' ? preview.title.trim() : '',
    description: typeof preview.description === 'string' ? preview.description.trim() : '',
    image: path.startsWith('sources/') ? path : null
  };
}

function linkPreviewImage(url) {
  const image = element('img', 'link-preview-image');
  image.alt = '';
  image.loading = 'lazy';
  image.addEventListener('error', () => image.hidden = true, { once: true });
  if (url.startsWith('sources/')) setSavedImage(image, url);
  else image.src = url;
  return image;
}

function showOverview(source) {
  const projection = entryProjection(source);
  source = {...source, title: projection.title, fullText: projection.body};
  const overview = $('#entry-overview'); overview.replaceChildren();
  const images = source.images || [];
  const linkPreview = genericLinkPreview(source);
  if (images.length) {
    const preview = element('div', 'image-preview');
    const open = element('button'), image = element('img');
    let selected = 0;
    image.alt = source.title; setSavedImage(image, images[0].path, {thumbnail: false, lazy: false});
    open.setAttribute('aria-label', `View image: ${source.title}`);
    open.append(image); open.addEventListener('click', () => openImageViewer(source, selected));
    const caption = element('div', 'preview-caption'); caption.append(element('span', '', 'Click to zoom & pan'));
    const expand = element('button', '', '⛶'); expand.title = 'Open image viewer'; expand.setAttribute('aria-label', 'Open image viewer'); expand.addEventListener('click', () => openImageViewer(source, selected));
    caption.append(expand); preview.append(open, caption); overview.append(preview);
    const actions = element('div', 'panel-actions');
    let original = sourceLink(images[0], 'Open image ↗');
    const copySlot = element('span');
    function updateImageActions() {
      const copy = contextCopyButton({...source, url: null, images: [images[selected]]}); copy.textContent = 'Copy image'; copySlot.replaceChildren(copy);
      const next = sourceLink(images[selected], 'Open image ↗');
      original.replaceWith(next); original = next;
    }
    updateImageActions(); actions.append(original, copySlot); overview.append(actions);
    if (images.length > 1) {
      const thumbnails = element('div', 'preview-thumbnails');
      images.forEach((attachment, index) => {
        const button = element('button'), thumb = element('img'); thumb.alt = `Image ${index + 1}`; setSavedImage(thumb, attachment.path, {lazy: false});
        button.setAttribute('aria-label', `Preview image ${index + 1} of ${images.length}`); button.setAttribute('aria-pressed', String(index === selected));
        button.append(thumb); button.addEventListener('click', () => {
          selected = index; setSavedImage(image, attachment.path, {thumbnail: false, lazy: false}); updateImageActions();
          for (const [i, sibling] of [...thumbnails.children].entries()) sibling.setAttribute('aria-pressed', String(i === selected));
        }); thumbnails.append(button);
      }); overview.append(thumbnails);
    }
  } else {
    if (linkPreview?.image) overview.append(linkPreviewImage(linkPreview.image));
    const actions = element('div', 'panel-actions');
    if (webLink(source.url)) actions.append(sourceLink(source, 'Open source ↗'));
    const copy = contextCopyButton(source); copy.textContent = copyKind(source) === 'link' ? 'Copy link' : 'Copy text'; actions.append(copy); overview.append(actions);
  }
  const summary = projection.excerpt;
  const notes = projection.notes;
  if (summary && (!linkPreview || summary !== notes)) { const text = element('p', 'preview-summary'); appendInline(text, summary.length > 550 ? summary.slice(0, 547) + '…' : summary, source); overview.append(text); }
  if (linkPreview) {
    const title = linkPreview.title !== source.title ? linkPreview.title : '';
    const description = linkPreview.description !== summary && linkPreview.description !== notes ? linkPreview.description : '';
    if (title || description) {
      const details = element('div', 'entry-link-preview');
      if (title) details.append(element('p', 'entry-link-preview-title', title));
      if (description) details.append(element('p', 'preview-summary', description));
      overview.append(details);
    }
  }
  if (!images.length && notes && (linkPreview || (notes !== summary && !summary.includes(notes)))) overview.append(element('div', 'preview-note', notes.length > 650 ? notes.slice(0, 647) + '…' : notes));
  const fullNote = element('details', 'full-note');
  fullNote.append(element('summary', '', 'Full note & sources'));
  const content = element('div', 'full-note-body'); renderFullNote(source, content); fullNote.append(content); overview.append(fullNote);
}

function fitVideoCard(card) {
  if(card.classList.contains('floating-video'))return;
  // An old span can create implicit tracks when the grid narrows. Release it
  // before reading CSSOM, which includes those tracks in gridTemplateColumns.
  card.style.gridColumnEnd = '';
  const grid = getComputedStyle(cards);
  const columns = grid.gridTemplateColumns.split(/\s+/).map(Number.parseFloat).filter(width => Number.isFinite(width) && width > 0);
  const gap = Number.parseFloat(grid.columnGap) || 0;
  const style = getComputedStyle(card);
  const padding = (Number.parseFloat(style.paddingLeft) || 0) + (Number.parseFloat(style.paddingRight) || 0);
  // Give YouTube's own controls room without creating extra grid columns on a
  // narrow phone. Keep the chosen card-size preference for every other card.
  let span = 0, width = -gap;
  do { width += (columns[span] || 0) + gap; span++; }
  while (span < columns.length && width - padding < 480);
  const value = `span ${span}`;
  if (card.style.gridColumnEnd !== value) card.style.gridColumnEnd = value;
}

function clearPlayer() {
  if (!activeVideo) return;
  activeVideo.layoutObserver.disconnect();
  activeVideo.floating.dispose();
  activeVideo.exitViewport(false);
  activeVideo.media.replaceChildren();
  activeVideo.card.style.gridColumnEnd = '';
  activeVideo.card._renderKey = null;
  activeVideo = null;
}

function stopVideo() {
  clearPlayer();
  render();
}

document.addEventListener('keydown', event => {
  if (event.key === 'Escape' && activeVideo?.media.classList.contains('viewport-player')) {
    event.stopImmediatePropagation();
    activeVideo.exitViewport(true);
  }
}, true);
document.addEventListener('fullscreenchange', () => activeVideo?.updateFullscreen());

function playVideo(source, media, card) {
  const id = youtubeVideoId(source.url);
  if (!id) return;
  clearPlayer();
  const frame = element('iframe', 'inline-video');
  const url = new URL(`https://www.youtube.com/embed/${id}`);
  url.searchParams.set('autoplay', '1');
  url.searchParams.set('playsinline', '1');
  url.searchParams.set('controls', '1');
  url.searchParams.set('fs', '1');
  url.searchParams.set('start', String(videoStart(source.url)));
  frame.src = url.href;
  frame.title = `Play ${source.title}`;
  frame.allow = 'autoplay; encrypted-media; picture-in-picture; fullscreen';
  frame.allowFullscreen = true;
  frame.referrerPolicy = 'strict-origin-when-cross-origin';
  const stop = element('button', 'player-stop', '×');
  stop.setAttribute('aria-label', `Stop ${source.title}`);
  stop.title = 'Stop video'; stop.addEventListener('click', stopVideo);
  const fullscreen = element('button', 'player-fullscreen', '⛶');
  const handle=element('button','player-move',source.title||'Video');handle.type='button';handle.hidden=true;handle.title='Move video';handle.setAttribute('aria-label','Move video (arrow keys also work)');
  const resize=element('button','player-resize','◢');resize.type='button';resize.hidden=true;resize.title='Resize video';resize.setAttribute('aria-label','Resize video (arrow keys also work)');
  const floating=createFloatingPlayer({card,handle,resize});
  let placeholder, previousScroll;
  function updateFullscreen() {
    const expanded = !!placeholder || document.fullscreenElement === media;
    fullscreen.setAttribute('aria-label', expanded ? 'Exit fullscreen' : `Fullscreen ${source.title}`);
    fullscreen.title = expanded ? 'Exit fullscreen' : 'Fullscreen';
    fullscreen.textContent = placeholder ? 'Done' : '⛶';
  }
  function exitViewport(restoreFocus) {
    if (!placeholder) return;
    if (media.hasAttribute('popover')) {
      media.hidePopover();
      media.removeAttribute('popover');
    }
    media.classList.remove('viewport-player');
    document.documentElement.classList.remove('video-expanded');
    placeholder.remove();
    placeholder = null;
    updateFullscreen();
    window.scrollTo(previousScroll.x, previousScroll.y);
    if (restoreFocus) fullscreen.focus({preventScroll:true});
  }
  function enterViewport() {
    previousScroll = {x:window.scrollX, y:window.scrollY};
    placeholder = element('div');
    placeholder.style.height = media.getBoundingClientRect().height + 'px';
    placeholder.style.marginBottom = getComputedStyle(media).marginBottom;
    media.before(placeholder);
    media.classList.add('viewport-player');
    document.documentElement.classList.add('video-expanded');
    // Promote the existing iframe to the top layer without restarting playback.
    if (typeof media.showPopover === 'function') {
      media.setAttribute('popover', 'manual');
      try { media.showPopover(); } catch { media.removeAttribute('popover'); }
    }
    updateFullscreen();
    fullscreen.focus({preventScroll:true});
  }
  updateFullscreen();
  fullscreen.addEventListener('click', async () => {
    if (placeholder) return exitViewport(true);
    if (document.fullscreenElement === media) return document.exitFullscreen();
    if (document.fullscreenEnabled && typeof media.requestFullscreen === 'function') {
      try { await media.requestFullscreen(); return; } catch { /* Embedded browsers may deny fullscreen. */ }
    }
    if (activeVideo?.media === media && !placeholder) enterViewport();
  });
  media.classList.add('playing');
  media.replaceChildren(frame, externalButton(source, 'media-external'), stop, handle, resize, fullscreen);
  const sizePlayer = () => fitVideoCard(card);
  const layoutObserver = new ResizeObserver(sizePlayer);
  layoutObserver.observe(cards);
  const previousTop = media.getBoundingClientRect().top;
  activeVideo = { id: source.id, media, card, floating, exitViewport, updateFullscreen, sizePlayer, layoutObserver };
  // Keep the playing card connected during catalog refreshes and note saves.
  render();
  requestAnimationFrame(() => {
    if (activeVideo?.media === media && !placeholder && !floating.floating) window.scrollBy(0, media.getBoundingClientRect().top - previousTop);
  });
}

function copyKind(source) {
  if (youtubeVideoId(source.url)) return 'link';
  if (source.images?.length) return 'image';
  return webLink(source.url) ? 'link' : 'text';
}

function contextCopyButton(source, className = '') {
  const kind = copyKind(source);
  const button = element('button', 'context-copy ' + className, '⧉');
  button.type = 'button';
  button.title = `Copy ${kind}`;
  button.setAttribute('aria-label', `Copy ${kind} for ${source.title}`);
  button.addEventListener('click', async () => {
    try {
      if (kind === 'image') {
        if (typeof ClipboardItem === 'undefined') throw new Error('Image clipboard unavailable');
        // Supply the promise immediately so clipboard permission retains the click gesture.
        const png = (async () => {
          const path = await resolvedLocalPath(source.images[0].path);
          if (!path) throw new Error('Image unavailable');
          const response = await fetch(path);
          if (!response.ok) throw new Error('Image unavailable');
          const blob = await response.blob();
          if (blob.type === 'image/png') return blob;
          const bitmap = await createImageBitmap(blob);
          const canvas = document.createElement('canvas'); canvas.width = bitmap.width; canvas.height = bitmap.height;
          canvas.getContext('2d').drawImage(bitmap, 0, 0); bitmap.close();
          return new Promise((resolve, reject) => canvas.toBlob(result => result ? resolve(result) : reject(new Error('Image conversion failed')), 'image/png'));
        })();
        await navigator.clipboard.write([new ClipboardItem({'image/png': png})]);
      } else await navigator.clipboard.writeText(kind === 'link' ? source.url : source.fullText || itemData(source).notes || source.summary || source.title);
      const previousLabel = button.textContent;
      button.textContent = previousLabel.length > 2 ? 'Copied' : '✓';
      button.title = `${kind[0].toUpperCase() + kind.slice(1)} copied`;
      successStatus(`${kind[0].toUpperCase() + kind.slice(1)} copied.`);
      setTimeout(() => { button.textContent = previousLabel; button.title = `Copy ${kind}`; }, 1500);
    } catch { actionStatus(`Could not copy this ${kind}. Check browser clipboard access and try again.`); }
  });
  return button;
}

// Cache only the scalar inputs consumed by projectEntry. Catalog reconciliation
// deliberately keeps source object identities, and draft records can be mutated.
const entryProjectionCache = new WeakMap();
function entryProjection(source) {
  const saved = itemData(source), draft = drafts.get(source.id), cached = entryProjectionCache.get(source);
  if (cached && cached.title === source.title && cached.url === source.url && cached.fullText === source.fullText
      && cached.savedBody === saved.body && cached.savedRevision === saved.revision
      && cached.hasDraft === Boolean(draft) && cached.draftBody === draft?.body && cached.draftRevision === draft?.revision) return cached.value;
  const value = globalThis.inntakeEntryText.projectEntry(source, saved, draft);
  entryProjectionCache.set(source, {title:source.title, url:source.url, fullText:source.fullText,
    savedBody:saved.body, savedRevision:saved.revision, hasDraft:Boolean(draft), draftBody:draft?.body, draftRevision:draft?.revision, value});
  return value;
}

function entryTableNotes(source) {
  const projected = entryProjection(source);
  const visible = value => String(value || '').replace(/<!--\s*inntake:images\s*-->/g, '').replace(/!\[[^\]\r\n]{0,200}\]\([^\r\n)]{0,1000}\)/g, '').trim();
  const original = (source.userNotes || []).map(note => visible(note.text)).join('\n');
  return [...new Set([original, visible(projected.excerpt), visible(projected.notes)].filter(Boolean))].join('\n\n');
}

function refreshCardControls(card,source,projected){
  const liveImages=activeEntryImages(source),video=youtubeVideoId(source.url),media=Boolean(video||liveImages.length);
  const meta=card.querySelector(':scope > .source');
  if(media){card.querySelector('.card-copy')?.remove();meta?.querySelector('.external-link')?.remove();}
  else {
    let ext=meta?.querySelector('.external-link');
    if(meta&&!ext){ext=externalButton({...source,title:projected.title});meta.append(ext);}
    const current=card.querySelector('.card-copy'),key=JSON.stringify([projected.title,projected.body,source.url]);
    if(card._textCopyKey!==key){
      const fresh=contextCopyButton({...source,title:projected.title,fullText:projected.body,images:[]},'card-copy');
      if(current)current.replaceWith(fresh);
      else if(meta){if(ext)ext.before(fresh);else meta.append(fresh);}
      else card.append(fresh);
      card._textCopyKey=key;
    } else if(current&&meta&&current.parentElement!==meta){
      if(ext)ext.before(current);else meta.append(current);
    }
  }
  const sourceLabel=meta?.querySelector('.source-label');if(sourceLabel)sourceLabel.textContent=video?'YouTube':webLink(source.url)?.hostname.replace(/^www\./,'')||(liveImages.length?'Image':'Note');
  const actions=card.querySelector(':scope > .content-actions'),actionKey=JSON.stringify([source.url,liveImages.length,projected.title,projected.body]);
  if(actions&&card._contentActionsKey!==actionKey){actions.replaceWith(contentActions(source));card._contentActionsKey=actionKey;}
}

function cardNotes(source,projected){
  const text=projected.notes?.trim()||'';if(source.url||source.sourceType!=='note')return text;
  const lines=text.split('\n');if(lines[0]?.trim()===(projected.title||'').trim())lines.shift();return lines.join('\n').trim();
}

function updateCardText(card, source) {
  const projected = entryProjection(source);
  const heading = card.querySelector('h2');
  const title = card.querySelector('.card-title');
  const label = projected.title || source.linkPreview?.title || '';
  if (title && title.textContent !== label) title.textContent = label;
  else if (!title && heading && heading.textContent !== label) heading.textContent = label;
  if (!heading || itemData(source).trashed) return;
  refreshCardImages(card, source);
  refreshCardControls(card,source,projected);
  let anchor = heading;
  const summaryText = projected.excerpt?.trim() || '';
  const notesText = cardNotes(source,projected);
  let summary = card.querySelector(':scope > .summary');
  if (summaryText && summaryText !== notesText) {
    summary ||= element('p', 'summary');
    if (summary.textContent !== summaryText) summary.textContent = summaryText;
    if (anchor.nextSibling !== summary) anchor.after(summary);
    anchor = summary;
  } else summary?.remove();
  let notes = card.querySelector(':scope > .attached-note');
  if (notesText && notesText !== summaryText) {
    notes ||= element('p', 'attached-note compact-note');
    if (notes.dataset.noteText !== notesText) {
      notes.replaceChildren(...(source.url||source.sourceType!=='note'?[element('span','note-label','Your notes')]:[]),document.createTextNode(notesText));
      notes.dataset.noteText = notesText;
    }
    if (anchor.nextSibling !== notes) anchor.after(notes);
  } else notes?.remove();
  const drag = card.querySelector('.drag-handle');
  if (drag) drag.setAttribute('aria-label', `Drag ${projected.title}`);
  const actions = card.querySelector('.card-actions-menu > summary');
  if (actions) actions.setAttribute('aria-label', `Actions for ${label}`);
  const play = card.querySelector('.media-play');
  if (play) { const start = videoStart(source.url); play.setAttribute('aria-label', `Play ${label}${start ? ' from ' + timeLabel(start) : ''}`); }
  const image = card.querySelector('.photo');
  if (image) image.alt = youtubeVideoId(source.url) ? `YouTube video: ${label}` : source.images?.[0]?.title || label;
  for(const copy of card.querySelectorAll('.context-copy'))copy.setAttribute('aria-label', `Copy ${copy.classList.contains('content-copy')?'text':copy.classList.contains('media-copy')&&activeEntryImages(source).length&&!youtubeVideoId(source.url)?'image':copyKind(source)} for ${label}`);
  if (youtubeVideoId(source.url) || !source.images?.length) for (const link of card.querySelectorAll('a.external-link')) link.setAttribute('aria-label', `Open original: ${label}`);
}

function updateDraftPreview(source) {
  const latest = sources.find(item => item.id === source.id) || source;
  // Patch only text nodes; the playing iframe, focused textarea and other cards stay put.
  const card = [...cards.children].find(card => card.dataset.sourceId === source.id);
  if (card) updateCardText(card, latest);
  const row = [...rows.children].find(row => row.dataset.sourceId === source.id);
  if (row) updateRowText(row, latest);
  if (editing?.id === source.id) $('#editor-title').textContent = entryProjection(latest).title;
}

function updateRowText(row, source) {
  if (!itemData(source).trashed) refreshRowImages(row, source);
  const title = row.querySelector('.row-source-title');
  const label = entryProjection(source).title;
  if (title && title.textContent !== label) title.textContent = label;
  for (const [key, text] of [['Entry', entryTableNotes(source)]]) {
    const cell = row.querySelector(`[data-label="${key}"]`);
    if (!cell) continue;
    const value = text || '—';
    const preview = cell.querySelector('.table-entry-text');
    if (preview && preview.textContent !== value) preview.textContent = value;
    cell.toggleAttribute('data-empty', !text);
  }
}

function activeEntryImages(source) { return entryImages(source, entryProjection(source).body); }
function cardMediaKey(source) { return JSON.stringify([source.url, entryProjection(source).body.includes(imageMarker), activeEntryImages(source).map(({path,title})=>[path,title])]); }
function refreshCardImages(card, source) {
  if (card._skipMedia || activeVideo?.card === card) return;
  const key = cardMediaKey(source); if (card._mediaPreviewKey === key) return;
  const previous = card.querySelector(':scope > .card-media');
  if (previous) { for (const image of previous.querySelectorAll('img')) lazyPreviewObserver?.unobserve(image); previous.remove(); }
  card._mediaPreviewKey = key;
  const images = activeEntryImages(source), video = youtubeVideoId(source.url), managed = entryProjection(source).body.includes(imageMarker);
  const allowProvider = !managed && !readOnlyViewer;
  if (!images.length && (!video || !allowProvider)) {
    if (!video) return;
  }
  const media = element('div', 'card-media' + (!images.length && !allowProvider ? ' media-without-image' : ''));
  if (video) {
    if (images.length || allowProvider) {
      const image = element('img', 'photo video-thumbnail'); image.alt = `YouTube video: ${entryProjection(source).title}`; image.referrerPolicy = 'no-referrer'; image.draggable = false;
      setSavedImage(image, images[0]?.path || null, {fallback:allowProvider ? `https://i.ytimg.com/vi/${video}/hqdefault.jpg` : null});
      if(images.length)followEntryImageAspect(image,media);
      image.addEventListener('error', () => image.hidden = true, {once:true}); media.append(image);
    }
    const start = videoStart(source.url), play = element('button', 'media-play', '▶' + (start ? ' ' + timeLabel(start) : ' Play'));
    play.setAttribute('aria-label', `Play ${entryProjection(source).title}${start ? ' from ' + timeLabel(start) : ''}`);
    play.addEventListener('click', () => playVideo(source, media, card)); media.append(play);
  } else if (images.length) {
    media.append(renderEntryGallery(source, {images, frame:media, onOpen:index=>openImageViewer({...source, images},index), setImage:(image,path)=>setSavedImage(image,path)}));
  }
  const copySource = {...source, images};
  // The entry's web target is distinct from its saved thumbnail/image file.
  const target = webLink(source.url) ? source : webLink(images[0]?.url) ? {...images[0], title:source.title} : null;
  const open = target ? externalButton(target, 'media-external') : element('button', 'external-link media-external', '⛶');
  if (!target) {
    open.type = 'button'; open.title = 'Open image viewer'; open.setAttribute('aria-label', `Open image viewer: ${source.title}`);
    open.addEventListener('click', event => { event.preventDefault(); event.stopPropagation(); openImageViewer({...source, images}); });
  }
  media.append(open, contextCopyButton(copySource, 'media-copy'));
  card.insertBefore(media, card.firstChild);
}
function refreshRowImages(row, source) {
  const images = activeEntryImages(source), managed = entryProjection(source).body.includes(imageMarker), video = youtubeVideoId(source.url);
  const key = JSON.stringify([cardSize, images[0]?.path, managed, video]); if (row._tableImagesKey === key) return;
  row._tableImagesKey = key; const cell = row.querySelector('.table-title'), previous = cell?.querySelector('.table-thumbnail');
  if (previous) { for (const image of previous.querySelectorAll('img')) lazyPreviewObserver?.unobserve(image); previous.remove(); }
  if (!cell || cardSize === 'compact' || !images.length && (!video || managed || readOnlyViewer)) return;
  const button = element('button', 'table-thumbnail'); button.type = 'button'; button.setAttribute('aria-label', `Open ${source.title}`);
  const image = element('img'); image.alt = ''; image.referrerPolicy = 'no-referrer';
  setSavedImage(image, images[0]?.path || null, {fallback:video && !managed && !readOnlyViewer ? `https://i.ytimg.com/vi/${video}/hqdefault.jpg` : null});
  image.addEventListener('error', () => button.hidden = true, {once:true});
  button.append(image); button.addEventListener('click', () => openEditor(source)); cell.insertBefore(button,cell.firstChild);
}

function contentActions(source) {
  const actions=element('div','content-actions');
  if(youtubeVideoId(source.url)||activeEntryImages(source).length){actions.hidden=true;return actions;}
  actions.append(contextCopyButton({...source,title:entryProjection(source).title,url:null,urls:[],fullText:entryProjection(source).body,images:[]},'content-copy'));
  if(webLink(source.url))actions.append(externalButton(source,'content-open'));
  return actions;
}

function itemActionsMenu(source) {
  const menu = element('details', 'card-actions-menu'); const more = element('summary', '', '⋯'); more.setAttribute('aria-label', `Actions for ${source.title}`);
  const options = element('div');
  const edit = editButton(source); edit.className = ''; edit.textContent = 'Edit note'; options.append(edit);
  edit.addEventListener('click', () => { menu.open = false; });
  if (browserLocalViewer && youtubeVideoId(source.url)) {
    const refreshTitle = element('button', '', 'Refresh video title');
    refreshTitle.disabled = refreshingVideoTitles.has(source.id);
    refreshTitle.addEventListener('click', () => { menu.open = false; void refreshSavedVideoTitle(source, refreshTitle); });
    options.append(refreshTitle);
  }
  const move = element('button', '', 'Move to collection…'); move.addEventListener('click', () => { menu.open = false; openMoveDialog(source); }); options.append(move);
  const membership = membershipInView(source);
  if (membership) {
    const remove = element('button', '', `Remove from ${membership}`);
    remove.addEventListener('click', () => { menu.open = false; changeItem(source, {collections: itemCollections(source).filter(name => name !== membership)}); }); options.append(remove);
  }

  options.append(archiveButton(source), trashButton(source, menu));
  attachMenu(menu, more, options, true);
  return menu;
}

function renderCard(source, skipMedia = false) {
  const item = itemData(source);
  const videoId = youtubeVideoId(source.url);
  const linkPreview = genericLinkPreview(source);
  const card = element('article', 'card');
  card._skipMedia = skipMedia;
  card.dataset.sourceId = source.id;
  card.dataset.keepsake = ({idea:'vial', consideration:'jar', question:'jar', todo:'box',
    resource:'book', reference:'book', bookmark:'canister', 'project-log':'journal'})[item.category] || 'journal';
  if (item.trashed) {
    card.append(element('h2', '', source.title), trashButton(source));
    return card;
  }
  setupCardDrag(card, source);
  const open = () => openEditor(source);
  card.addEventListener('click', event => {
    if (card.dataset.skipClick) return;
    if (!event.target.closest('button, a, select, input, textarea, iframe, summary, details')) open();
  });
  const meta = element('div', 'source');
  const host = webLink(source.url)?.hostname.replace(/^www\./, '');
  const drag = element('button', 'drag-handle', '⠿'); drag.setAttribute('aria-label', `Drag ${source.title}`); drag.title = 'Drag to a collection';
  if (!(globalThis.inntakeViewerCapabilities?.readOnly === true)) meta.append(drag);
  meta.append(element('span', 'source-label', videoId ? 'YouTube' : host || (source.images?.length ? 'Image' : 'Note')));
  if (item.core) meta.append(element('span', 'core-badge', 'Core'));
  if (!videoId && !source.images?.length) meta.append(externalButton(source));
  const heading = element('h2');
  const title = element('button', 'card-title', source.title || linkPreview?.title);
  title.addEventListener('click', () => { if (!card.dataset.skipClick) open(); });
  heading.append(title);
  card.append(meta, heading);
  updateCardText(card, source);
  card.append(contentActions(source));
  const tags = element('div', 'tags');
  for (const tag of (source.tags || []).filter(tag => !itemCollections(source).includes(tag)).slice(0, 3)) tags.append(element('span', 'tag', tag));
  if (tags.childElementCount) card.append(tags);
  const footer = element('div', 'card-footer');
  const footerStart = element('div', 'card-footer-start');
  const collections = element('div', 'card-collections');
  for (const name of itemCollections(source)) {
    const tag = element('button', 'collection-tag'); tag.title = `Open ${collectionPath(name).join(' / ')}`;
    tag.append(collectionIconNode(name), element('span', 'collection-tag-name', name));
    tag.addEventListener('click', () => chooseCollection(name)); collections.append(tag);
  }
  const linkInfo=entryLinkInfo({...source,collections:itemCollections(source)},membershipInView(source)||'');
  if(linkInfo.linkedCount){const linked=element('span','entry-linked-badge',linkInfo.isLinked?'↗ '+linkInfo.primary:'↗ '+linkInfo.linkedCount);linked.title=linkInfo.isLinked?'Original collection: '+linkInfo.primary:'Also linked in '+linkInfo.linkedCount+' collection'+(linkInfo.linkedCount===1?'':'s');collections.append(linked);}
  if (collections.childElementCount) footerStart.append(collections);
  if (item.category) {
    const categoryName = categories.find(([key]) => key === item.category)?.[1] || item.category;
    const label = element('span', 'category-label'); label.title = categoryName;
    label.append(dot(item.category), element('span', 'category-name', categoryName));
    footerStart.append(label);
  }
  
  if ((globalThis.inntakeViewerCapabilities?.readOnly === true)) { footer.append(footerStart); card.append(footer); return card; }
  const actions = element('span', 'item-actions');
  const menu = itemActionsMenu(source);
  actions.append(menu, impactControl(source));
  footer.append(footerStart, actions);
  card.append(footer);
  return card;
}

const refreshingVideoTitles = new Set();
async function refreshSavedVideoTitle(source, button) {
  if ((globalThis.inntakeViewerCapabilities?.readOnly === true)) return;
  if (!browserLocalViewer || refreshingVideoTitles.has(source.id)) return;
  const expected = {revision: itemData(source).revision, url: source.url, previousTitle: source.title};
  refreshingVideoTitles.add(source.id); button.disabled = true;
  actionStatus('Retrieving video title…');
  try {
    const {fetchYouTubeMetadata} = await import('./link-metadata.js');
    const result = await fetchYouTubeMetadata(source.url, {fetch: nativeFetch, language: preferredVideoTitleLanguage()});
    if (result.title === expected.previousTitle) { successStatus('Video title is up to date.'); return; }
    if (!window.confirm(`Replace saved title with:\n\n${result.title}`)) { actionStatus(''); return; }
    const response = await libraryFetch(`/api/items/${source.id}/video-title`, {
      method: 'POST', headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({...expected, title: result.title}),
    });
    const saved = await response.json();
    if (!response.ok) throw Error(saved.error || 'Could not save the video title.');
    refreshingVideoTitles.delete(source.id);
    await loadCatalog(true);
    successStatus('Video title updated.');
  } catch (error) { actionStatus(error.message || 'Could not retrieve the video title.'); }
  finally { refreshingVideoTitles.delete(source.id); button.disabled = false; }
}

function copyLinkButton(source) {
  const button = element('button', 'copy-link-button');
  button.type = 'button';
  button.title = 'Copy link';
  button.setAttribute('aria-label', `Copy link for ${source.title}`);
  const icon = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  icon.setAttribute('viewBox', '0 0 24 24');
  icon.setAttribute('aria-hidden', 'true');
  const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  path.setAttribute('d', 'M10 13a5 5 0 0 0 7.07 0l3-3A5 5 0 0 0 13 2.93l-1.72 1.72m2.72 6.35a5 5 0 0 0-7.07 0l-3 3A5 5 0 0 0 11 21.07l1.72-1.72');
  path.setAttribute('fill', 'none');
  path.setAttribute('stroke', 'currentColor');
  path.setAttribute('stroke-width', '2');
  path.setAttribute('stroke-linecap', 'round');
  path.setAttribute('stroke-linejoin', 'round');
  icon.append(path);
  button.append(icon);
  const url = webLink(source.url);
  const pathValue = !url && !browserLocalViewer ? localPath(source.path) : null;
  const target = url?.href || (pathValue ? new URL(pathValue, location.href).href : null);
  const pendingPath = browserLocalViewer && typeof source.path === 'string' && /^(entries|sources)\//.test(source.path);
  button.disabled = !target && !pendingPath;
  button.addEventListener('click', async () => {
    try {
      if (target) await navigator.clipboard.writeText(target);
      else if (typeof ClipboardItem !== 'undefined' && navigator.clipboard.write) {
        const ready = resolvedLocalPath(source.path).then(value => {
          if (!value) throw Error('File unavailable');
          return new Blob([value], {type: 'text/plain'});
        });
        await navigator.clipboard.write([new ClipboardItem({'text/plain': ready})]);
      } else {
        const ready = await resolvedLocalPath(source.path);
        if (!ready) throw Error('File unavailable');
        await navigator.clipboard.writeText(ready);
      }
      button.title = 'Link copied';
      button.setAttribute('aria-label', `Link copied for ${source.title}`);
      setTimeout(() => {
        button.title = 'Copy link';
        button.setAttribute('aria-label', `Copy link for ${source.title}`);
      }, 1200);
    } catch {
      actionStatus('Could not copy this link. Check clipboard access and try again.');
    }
  });
  return button;
}

function renderRow(source) {
  const item = itemData(source), row = element('tr'); row.dataset.sourceId = source.id;
  const name = element('td', 'table-title'); name.dataset.label = 'Name';
  if (item.trashed) { name.colSpan = 5; name.append(element('span', '', source.title), trashButton(source)); row.append(name); return row; }
  const entry = element('div', 'table-name-content');
  const title = element('button', 'row-source-title', entryProjection(source).title); title.type = 'button';
  title.addEventListener('click', () => openEditor(source)); entry.append(title);
  const host = webLink(source.url)?.hostname.replace(/^www\./, '');
  if (host) { const link = sourceLink(source, host); link.classList.add('table-source-link'); entry.append(link); }
  name.append(entry);
  const body = element('td', 'table-body'); body.dataset.label = 'Entry'; body.append(element('div', 'table-entry-text', entryTableNotes(source) || '—'));
  if (!entryTableNotes(source)) body.dataset.empty = '';
  const collections = element('td', 'table-collections'); collections.dataset.label = 'Collections';
  for (const collection of itemCollections(source)) {
    const button = element('button', 'collection-tag'); button.type = 'button'; button.title = collectionPath(collection).join(' / ');
    button.append(collectionIconNode(collection), element('span', '', collection)); button.addEventListener('click', () => chooseCollection(collection)); collections.append(button);
  }
  const linkInfo=entryLinkInfo({...source,collections:itemCollections(source)},membershipInView(source)||'');if(linkInfo.linkedCount){const hint=element('span','entry-linked-badge',linkInfo.isLinked?'↗ '+linkInfo.primary:'↗ '+linkInfo.linkedCount);hint.title=linkInfo.isLinked?'Original collection: '+linkInfo.primary:'Additional collection links';collections.append(hint);}
  if (!collections.childElementCount) collections.dataset.empty = '';
  const impact = element('td', 'table-impact'); impact.dataset.label = 'Impact';
  const actions = element('td', 'table-actions'); actions.dataset.label = 'Actions';
  if (!(globalThis.inntakeViewerCapabilities?.readOnly === true)) { impact.append(impactControl(source)); actions.append(itemActionsMenu(source)); }
  row.append(name, body, collections, impact, actions);
  refreshRowImages(row, source);
  return row;
}

function viewPreferenceKey() { return `personal-library-view-${libraryId}-${JSON.stringify($('#collection-filter').value)}`; }
function saveViewPreference() {
  if (!libraryId) return;
  try { localStorage.setItem(viewPreferenceKey(), JSON.stringify({view, size: cardSize})); } catch {}
}
function restoreViewPreference() {
  const collection = $('#collection-filter').value;
  if (!libraryId || preferenceCollection === collection) return;
  preferenceCollection = collection;
  view = 'cards'; cardSize = window.matchMedia('(max-width: 700px)').matches ? 'compact' : 'medium';
  try {
    const pref = JSON.parse(localStorage.getItem(viewPreferenceKey()) || '{}');
    if (['cards', 'content', 'table'].includes(pref.view)) view = pref.view;
    if (['compact', 'medium', 'large'].includes(pref.size)) cardSize = pref.size;
  } catch {}
}
function itemRenderKey(source) {
  const item = itemData(source);
  // Writing and metadata timestamps only need text patches. Media/organization
  // changes still rebuild the affected card so its controls match the saved item.
  return JSON.stringify([source.url, source.urls, source.path, source.sourceType,
    source.images?.map(({title, ...image}) => image), source.attachments, source.tags, source.linkPreview?.image,
    view === 'table' ? cardSize : null, item.category, item.collections, item.collection, item.core, item.impact, item.archived, item.trashed,
    $('#collection-filter').value, collectionParents, collectionIcons, collectionAppearance, iconLibraryLoaded]);
}

function refreshPlayingCard(card, source) {
  const fresh = renderCard(source, true);
  card.dataset.keepsake = fresh.dataset.keepsake;
  for (const selector of ['.source', '.tags', '.card-footer']) {
    const previous = card.querySelector(':scope > ' + selector);
    const next = fresh.querySelector(':scope > ' + selector);
    if (previous && next) previous.replaceWith(next);
    else if (previous) previous.remove();
    else if (next) card.insertBefore(next, card.querySelector(':scope > .card-footer'));
  }
}

function reconcileItemNodes(container, visible, table = false, browseKey = null) {
  const existing = new Map([...container.children].map(node => [node.dataset.sourceId, node]));
  const byId = new Map(visible.map(source => [source.id, source]));
  if (editing && browseKey !== null && container._browseKey === browseKey && visible.length === existing.size
      && [...existing].every(([id, node]) => byId.has(id) && node._renderKey === itemRenderKey(byId.get(id)))) {
    // Hold position while writing under A–Z/Recently updated. Closing the editor
    // or choosing different browse controls applies the current sort normally.
    visible = [...existing.keys()].map(id => byId.get(id));
  }
  container._browseKey = browseKey;
  const next = visible.map(source => {
    let node = existing.get(source.id);
    const key = itemRenderKey(source);
    if (node && node === activeVideo?.card && node._mediaUrl !== source.url) clearPlayer();
    if (!node || node !== activeVideo?.card && node._renderKey !== key) {
      if (node) {
        cardLayoutObserver.unobserve(node);
        for (const image of node.querySelectorAll('img')) lazyPreviewObserver?.unobserve(image);
        node.remove();
      }
      node = table ? renderRow(source) : renderCard(source);
    }
    if (node === activeVideo?.card && node._renderKey !== key) refreshPlayingCard(node, source);
    // The structural key excludes writing and metadata titles. Patch those only
    // when their projection/labels change; keep focused controls and media in place.
    const projected = entryProjection(source);
    const textKey = JSON.stringify([source.userNotes, source.images?.map(image => image.title), source.linkPreview?.title]);
    if (node._textProjection !== projected || node._textKey !== textKey || node._renderKey !== key) {
      if (table) updateRowText(node, source); else updateCardText(node, source);
      node._textProjection = projected; node._textKey = textKey;
    }
    node._renderKey = key;
    node._mediaUrl = source.url;
    return node;
  });
  const retained = new Set(next);
  if(container===cards&&activeVideo)retained.add(activeVideo.card);
  for (const node of [...container.children]) if (!retained.has(node)) {
    cardLayoutObserver.unobserve(node);
    for (const image of node.querySelectorAll('img')) lazyPreviewObserver?.unobserve(image);
    node.remove();
  }
  // Position other cards around the player: moving an iframe restarts playback.
  let anchor = null;
  for (const node of next.reverse()) {
    if (node !== activeVideo?.card && (node.parentNode !== container || node.nextSibling !== anchor)) container.insertBefore(node, anchor);
    anchor = node;
  }
}

function updatePublicationBadge() {
  const badge=$('#publication-status');if(!badge)return;
  const name=$('#collection-filter').value;
  const root=!(globalThis.inntakeViewerCapabilities?.readOnly === true) && name && collectionPath(name).find(ancestor=>publicationStates[collectionIds[ancestor]]==='published');
  badge.hidden=!root;
  if(!root){badge.replaceChildren();return;}
  const rootId=collectionIds[root];if(badge.dataset.root===rootId&&badge.childElementCount)return;
  badge.dataset.root=rootId;
  const link=element('button');link.type='button';link.title='Copy shared link';link.setAttribute('aria-label','Copy shared link for '+root);
  const arrow=element('span','','↗');arrow.setAttribute('aria-hidden','true');link.append(arrow,element('span','','Shared'));
  link.addEventListener('click',async()=>{if(await window.__inntakeCopyPublicationLink?.(rootId))successStatus('Shared link copied.');});
  badge.replaceChildren(link);
}
function sourceSearchText(source, item = itemData(source)) {
  const cached = searchTextCache.get(source.id);
  if (cached && cached.revision === item.revision && cached.title === source.title && cached.url === source.url
      && cached.fullText === source.fullText && cached.notes === item.notes && cached.collection === item.collection) {
    return cached.text;
  }
  const text = [source.id, source.title, source.summary, source.linkPreview?.title, source.linkPreview?.description, source.url, ...source.tags || [], ...(source.userNotes || []).map(note => note.text), item.notes, item.collection, item.strengths, item.limitations, source.fullText, ...source.urls || []].join(' ').toLowerCase();
  searchTextCache.set(source.id, {revision: item.revision, title: source.title, url: source.url, fullText: source.fullText, notes: item.notes, collection: item.collection, text});
  return text;
}
function render() {
  cancelCurrentDrag?.();
  restoreViewPreference();
  document.body.dataset.cardSize = cardSize;
  document.body.dataset.view = view;
  $('#card-size').value = cardSize; $('#card-size').disabled = false;
  $('#card-size').setAttribute('aria-label', view === 'table' ? 'Table size' : 'Card size');
  drawTreeContext();
  globalThis.inntakeViewerCapabilities?.refreshPublicationBadge?.();
  const searchedEntryId = resolveEntryReference(search.value);
  const words = searchedEntryId ? [] : search.value.toLowerCase().trim().split(/\s+/).filter(Boolean);
  const collection = $('#collection-filter').value;
  const archiveFilter = $('#archive-filter').value;
  if (libraryId && archiveFilter !== 'trash') {
    try { localStorage.setItem(`personal-library-collection-${libraryId}`, collection); } catch {}
  }
  // Category badges and the total use the same archive/collection scope. Build it
  // once instead of rescanning every source for every badge and again for results.
  const scoped = sources.filter(source => matchesArchive(source) && (!collection || itemCollections(source).some(name => inCollection(name, collection))));
  const categoryCounts = new Map();
  for (const source of scoped) {
    const category = itemData(source).category;
    categoryCounts.set(category, (categoryCounts.get(category) || 0) + 1);
  }
  for (const button of $('#categories').querySelectorAll('button')) {
    button.setAttribute('aria-pressed', String(button.dataset.category === activeCategory));
    button.querySelector('.category-count').textContent = button.dataset.category ? categoryCounts.get(button.dataset.category) || 0 : scoped.length;
  }
  const filterCount = Number(Boolean(activeCategory)) + Number($('#core-only').checked) + Number(archiveFilter !== 'active');
  $('#filter-summary').textContent = 'Filters' + (filterCount ? ` · ${filterCount}` : '');
  const coreOnly = $('#core-only').checked;
  const visible = scoped.filter(source => {
    const item = itemData(source);
    if (coreOnly && !item.core || activeCategory && item.category !== activeCategory || searchedEntryId && source.id !== searchedEntryId) return false;
    if (!words.length) return true;
    const text = sourceSearchText(source, item);
    return words.every(word => text.includes(word));
  }).sort(compareSources);
  if(activeVideo){
    const current=sources.find(source=>source.id===activeVideo.id);
    if(!current||itemData(current).trashed||current.url!==activeVideo.card._mediaUrl)clearPlayer();
    else activeVideo.floating.setFloating(view==='table'||!visible.some(source=>source.id===activeVideo.id));
  }
  const total = scoped.length;
  count.textContent = `${visible.length}${visible.length !== total ? ` of ${total}` : ''} ${archiveFilter === 'archived' ? 'archived ' : archiveFilter === 'trash' ? 'deleted ' : ''}${total === 1 ? 'item' : 'items'}`;
  renderCollectionTrash();
  if (archiveFilter === 'trash' && deletedCollections.length) count.textContent += ` · ${deletedCollections.length} ${deletedCollections.length === 1 ? 'collection' : 'collections'}`;
  empty.hidden = visible.length > 0 || archiveFilter === 'trash' && deletedCollections.length > 0;
  const emptyCollection = collection && !sources.some(s => itemCollections(s).some(name => inCollection(name, collection)));
  const deviceEmpty = browserLocalViewer && !readOnlyViewer && !sources.length && archiveFilter !== 'trash' && !collection;
  const restoring = finishingRestore || ['syncing', 'checking'].includes(visibleSyncState);
  const needsRestore = deviceEmpty && (catalogError || !catalogAvailable || restoring || !deviceSnapshotPresent && ['waiting', 'offline', 'pending', 'paused', 'auth', 'conflict'].includes(visibleSyncState));
  const restoreTitle = catalogError ? 'Could not read this device library.' : !catalogAvailable ? 'Opening this device library…'
    : finishingRestore ? 'Finishing restore…' : restoring ? 'Restoring your library…' : visibleSyncState === 'offline' ? 'Offline · library not downloaded yet.'
    : visibleSyncState === 'auth' ? 'Reconnect to restore your library.' : 'Library restore is waiting.';
  empty.replaceChildren(element('h2', '', needsRestore ? restoreTitle
    : archiveFilter === 'trash' && !total ? 'Trash is empty.' : emptyCollection ? 'This collection is ready.' : sources.length ? 'Nothing here matches yet.' : 'A little room for your next big idea.'));
  if (needsRestore) {
    const hint = element('p', '', catalogError ? 'Try reading local storage again. Your saved library and drafts have not been replaced.' : !catalogAvailable ? 'Reading local storage…'
      : restoring ? restoreProgressText() : 'No library is saved in this browser yet. Retry sync or restore a backup in Settings.');
    if (restoring) hint.dataset.restoreProgress = '';
    empty.append(hint);
    if (catalogError) {
      const retryRead = element('button', 'secondary-action', 'Retry reading library');
      retryRead.addEventListener('click', () => loadCatalog(true)); empty.append(retryRead);
    } else if (catalogAvailable && !restoring) {
      if (['waiting', 'pending', 'paused'].includes(visibleSyncState)) {
        const retry = element('button', 'secondary-action', 'Retry sync');
        retry.addEventListener('click', () => window.dispatchEvent(new Event('inntake-sync-retry'))); empty.append(retry);
      }
      const settings = element('button', 'secondary-action', 'Open sync settings');
      settings.addEventListener('click', () => $('#settings-open').click()); empty.append(settings);
    }
  } else if (archiveFilter !== 'trash') {
    let hint = browserLocalViewer ? 'Paste text, a link or images here, or type above and choose Add.' : 'Drop a note, link, or photo in Intake. Your saved ideas and references will appear here automatically.';
    if (sources.length) hint = 'Try another search or change the filters.';
    if (emptyCollection) hint = browserLocalViewer ? 'Paste here or choose Add to save in this collection.' : 'Drag cards here, use Move in a card’s menu, or save something here with Intake.';
    empty.append(element('p', '', (globalThis.inntakeViewerCapabilities?.readOnly === true) ? 'There are no shared items matching this view.' : hint));
  }
  if (sources.length && (search.value || activeCategory || $('#core-only').checked || $('#archive-filter').value !== 'active')) {
    const reset = element('button', 'secondary-action', 'Clear search and filters');
    reset.addEventListener('click', () => { search.value = ''; resetBrowseFilters(); }); empty.append(reset);
  }
  cards.hidden = view === 'table' && !activeVideo;
  $('#table-wrap').hidden = view !== 'table';
  $('#cards-view').setAttribute('aria-pressed', String(view === 'cards'));
  $('#table-view').setAttribute('aria-pressed', String(view === 'table'));
  $('#content-view').setAttribute('aria-pressed', String(view === 'content'));
  const browseKey = JSON.stringify([view, cardSize, search.value, activeCategory, collection, archiveFilter, $('#core-only').checked, $('#sort-by').value]);
  reconcileItemNodes(cards, view !== 'table' ? visible : [], false, browseKey);
  reconcileItemNodes(rows, view === 'table' ? visible : [], true, browseKey);
  activeVideo?.sizePlayer();
  if (view !== 'table') for (const card of cards.children) cardLayoutObserver.observe(card);
}

const imageDialog = $('#image-viewer');
const imageStage = $('#image-stage');
const viewerImage = $('#viewer-image');
let viewerSource = null, viewerIndex = 0, imageScale = 1, imageOffset = {x: 0, y: 0}, imageFits = true;
const imagePointers = new Map();
let imageGesture = null, imageBackdropTap = null;
function outsideViewerImage(event) {
  if (viewerImage.hidden || !viewerImage.naturalWidth) return true;
  const bounds = viewerImage.getBoundingClientRect();
  return event.clientX < bounds.left || event.clientX > bounds.right || event.clientY < bounds.top || event.clientY > bounds.bottom;
}
function imageFitScale() {
  if (!viewerImage.naturalWidth) return 1;
  return Math.min(1, Math.max(1, imageStage.clientWidth - 36) / viewerImage.naturalWidth, Math.max(1, imageStage.clientHeight - 36) / viewerImage.naturalHeight);
}
function clampImageOffset() {
  const maxX = Math.max(0, (viewerImage.naturalWidth * imageScale - imageStage.clientWidth) / 2 + 18);
  const maxY = Math.max(0, (viewerImage.naturalHeight * imageScale - imageStage.clientHeight) / 2 + 18);
  imageOffset.x = Math.max(-maxX, Math.min(maxX, imageOffset.x)); imageOffset.y = Math.max(-maxY, Math.min(maxY, imageOffset.y));
}
function drawViewerImage() {
  clampImageOffset();
  viewerImage.style.width = viewerImage.naturalWidth + 'px'; viewerImage.style.height = viewerImage.naturalHeight + 'px';
  viewerImage.style.marginLeft = -viewerImage.naturalWidth / 2 + 'px'; viewerImage.style.marginTop = -viewerImage.naturalHeight / 2 + 'px';
  viewerImage.style.transform = `translate(${imageOffset.x}px, ${imageOffset.y}px) scale(${imageScale})`;
  $('#viewer-scale').textContent = Math.round(imageScale * 100) + '%';
}
function fitViewerImage() { imageScale = imageFitScale(); imageOffset = {x: 0, y: 0}; imageFits = true; drawViewerImage(); }
function zoomViewerImage(scale, clientX = null, clientY = null) {
  if (!viewerImage.naturalWidth) return;
  const bounds = imageStage.getBoundingClientRect();
  const point = {x: clientX === null ? 0 : clientX - bounds.left - bounds.width / 2, y: clientY === null ? 0 : clientY - bounds.top - bounds.height / 2};
  const next = Math.max(Math.min(.05, imageFitScale() / 2), Math.min(8, scale)), ratio = next / imageScale;
  imageOffset = {x: point.x - (point.x - imageOffset.x) * ratio, y: point.y - (point.y - imageOffset.y) * ratio};
  imageScale = next; imageFits = false; drawViewerImage();
}
let viewerImageRequest = 0;
async function showViewerImage(index) {
  const request = ++viewerImageRequest, source = viewerSource;
  if (!source) return;
  viewerIndex = index; imagePointers.clear(); imageGesture = imageBackdropTap = null; imageStage.classList.remove('panning');
  const attachment = viewerSource.images[index];
  viewerImage.onload = null; viewerImage.onerror = null; viewerImage.removeAttribute('src');
  viewerImage.hidden = true; viewerImage.alt = viewerSource.title;
  $('#viewer-caption').textContent = `${viewerSource.images.length > 1 ? `${index + 1} / ${viewerSource.images.length} · ` : ''}${viewerSource.title}`;
  $('#viewer-original').removeAttribute('href');
  const copy = contextCopyButton({...viewerSource, url: null, images: [attachment]}); copy.textContent = 'Copy image'; $('#viewer-copy-slot').replaceChildren(copy);
  $('#viewer-previous').hidden = $('#viewer-next').hidden = viewerSource.images.length < 2;
  $('#viewer-previous').disabled = index === 0; $('#viewer-next').disabled = index === viewerSource.images.length - 1;
  try {
    const url = await resolvedLocalPath(attachment.path);
    if (viewerSource !== source || request !== viewerImageRequest) return;
    if (!url) throw Error('This image has not downloaded yet.');
    $('#viewer-original').href = url;
    viewerImage.onload = () => {
      if (viewerSource === source && request === viewerImageRequest) { viewerImage.hidden = false; fitViewerImage(); }
    };
    viewerImage.onerror = () => {
      if (viewerSource === source && request === viewerImageRequest) $('#viewer-caption').textContent = 'This image could not be loaded. Open the original file to check it.';
    };
    viewerImage.src = url;
  } catch (error) {
    if (viewerSource === source && request === viewerImageRequest) $('#viewer-caption').textContent = error.message || 'This image could not be loaded.';
  }
}
function openImageViewer(source, index = 0) {
  if (!source.images?.length) return;
  viewerSource = source;
  if (!imageDialog.open) imageDialog.showModal();
  showViewerImage(index); imageStage.focus({preventScroll: true});
}
$('#viewer-close').addEventListener('click', () => imageDialog.close());
imageDialog.addEventListener('click', event => { if (event.target === imageDialog) { event.stopPropagation(); imageDialog.close(); } });
imageDialog.addEventListener('close', () => {
  for (const id of imagePointers.keys()) if (imageStage.hasPointerCapture(id)) imageStage.releasePointerCapture(id);
  imagePointers.clear(); imageGesture = imageBackdropTap = null; viewerSource = null; viewerImageRequest++;
  viewerImage.onload = viewerImage.onerror = null; viewerImage.removeAttribute('src'); imageStage.classList.remove('panning');
});
$('#viewer-zoom-in').addEventListener('click', () => zoomViewerImage(imageScale * 1.35));
$('#viewer-zoom-out').addEventListener('click', () => zoomViewerImage(imageScale / 1.35));
$('#viewer-fit').addEventListener('click', fitViewerImage);
$('#viewer-actual').addEventListener('click', () => zoomViewerImage(1));
$('#viewer-previous').addEventListener('click', () => { if (viewerSource && viewerIndex > 0) showViewerImage(viewerIndex - 1); });
$('#viewer-next').addEventListener('click', () => { if (viewerSource && viewerIndex < viewerSource.images.length - 1) showViewerImage(viewerIndex + 1); });
imageStage.addEventListener('wheel', event => { event.preventDefault(); zoomViewerImage(imageScale * Math.exp(-event.deltaY * .002), event.clientX, event.clientY); }, {passive: false});
imageStage.addEventListener('dblclick', event => { if (imageFits) zoomViewerImage(Math.max(1, imageScale * 2), event.clientX, event.clientY); else fitViewerImage(); });
function startImageGesture() {
  const points = [...imagePointers.values()];
  if (points.length === 1) imageGesture = {kind: 'pan', point: points[0], offset: {...imageOffset}};
  else if (points.length >= 2) imageGesture = {kind: 'pinch', distance: Math.max(1, Math.hypot(points[1].x - points[0].x, points[1].y - points[0].y)), midpoint: {x: (points[0].x + points[1].x) / 2, y: (points[0].y + points[1].y) / 2}, offset: {...imageOffset}, scale: imageScale};
  else imageGesture = null;
}
imageStage.addEventListener('pointerdown', event => {
  if (event.button !== 0) return;
  imageBackdropTap = !imagePointers.size && outsideViewerImage(event) ? {id:event.pointerId, x:event.clientX, y:event.clientY} : null;
  if (!viewerImage.naturalWidth) return;
  imagePointers.set(event.pointerId, {x: event.clientX, y: event.clientY}); imageStage.setPointerCapture(event.pointerId); imageStage.classList.add('panning'); startImageGesture(); event.preventDefault();
});
imageStage.addEventListener('pointermove', event => {
  if (imageBackdropTap && Math.hypot(event.clientX - imageBackdropTap.x, event.clientY - imageBackdropTap.y) > 8) imageBackdropTap = null;
  if (!imagePointers.has(event.pointerId) || !imageGesture) return;
  imagePointers.set(event.pointerId, {x: event.clientX, y: event.clientY});
  const points = [...imagePointers.values()];
  if (imageGesture.kind === 'pinch' && points.length >= 2) {
    const bounds = imageStage.getBoundingClientRect(), center = {x: bounds.left + bounds.width / 2, y: bounds.top + bounds.height / 2};
    const mid = {x: (points[0].x + points[1].x) / 2, y: (points[0].y + points[1].y) / 2};
    imageScale = Math.max(Math.min(.05, imageFitScale() / 2), Math.min(8, imageGesture.scale * Math.hypot(points[1].x - points[0].x, points[1].y - points[0].y) / imageGesture.distance));
    const ratio = imageScale / imageGesture.scale;
    imageOffset = {x: mid.x - center.x - (imageGesture.midpoint.x - center.x - imageGesture.offset.x) * ratio, y: mid.y - center.y - (imageGesture.midpoint.y - center.y - imageGesture.offset.y) * ratio};
  } else imageOffset = {x: imageGesture.offset.x + event.clientX - imageGesture.point.x, y: imageGesture.offset.y + event.clientY - imageGesture.point.y};
  imageFits = false; drawViewerImage();
});
function finishImagePointer(event) {
  const dismiss = event.type === 'pointerup' && imageBackdropTap?.id === event.pointerId
    && Math.hypot(event.clientX - imageBackdropTap.x, event.clientY - imageBackdropTap.y) <= 8 && outsideViewerImage(event);
  imageBackdropTap = null;
  imagePointers.delete(event.pointerId);
  if (imageStage.hasPointerCapture(event.pointerId)) imageStage.releasePointerCapture(event.pointerId);
  if (!imagePointers.size) imageStage.classList.remove('panning'); startImageGesture();
  if (dismiss) { event.preventDefault(); event.stopPropagation(); imageDialog.close(); }
}
imageStage.addEventListener('pointerup', finishImagePointer); imageStage.addEventListener('pointercancel', finishImagePointer);
imageStage.addEventListener('keydown', event => {
  if (['+', '='].includes(event.key)) zoomViewerImage(imageScale * 1.35);
  else if (event.key === '-') zoomViewerImage(imageScale / 1.35);
  else if (event.key === '0' || event.key.toLowerCase() === 'f') fitViewerImage();
  else if (event.key.startsWith('Arrow')) {
    const move = event.shiftKey ? 100 : 40;
    if (event.key === 'ArrowLeft') imageOffset.x += move;
    if (event.key === 'ArrowRight') imageOffset.x -= move;
    if (event.key === 'ArrowUp') imageOffset.y += move;
    if (event.key === 'ArrowDown') imageOffset.y -= move;
    imageFits = false; drawViewerImage();
  } else return;
  event.preventDefault();
});
const viewerLayoutObserver = new ResizeObserver(() => { if (imageDialog.open && viewerImage.naturalWidth) { if (imageFits) fitViewerImage(); else drawViewerImage(); } }); viewerLayoutObserver.observe(imageStage);
const viewerToolbarObserver = new ResizeObserver(() => {
  const toolbar = $('#image-viewer .viewer-toolbar');
  imageStage.style.top = toolbar.offsetTop + Math.max(toolbar.offsetHeight, 44) + 16 + 'px';
}); viewerToolbarObserver.observe($('#image-viewer .viewer-toolbar'));

const richEntry = createEntryImageEditor({container:$('#entry-rich'), input:fields.body,
  readOnly:()=>globalThis.inntakeViewerCapabilities?.readOnly === true,
  onChange:()=>captureDraft(), onError:error=>editorSaveState(error.message || 'Image editing failed. Your note is still here.',true),
  previewImage(source) {
    const path=source.linkPreview?.image?.replace(/^\/files\//,'');
    if(path?.startsWith('sources/'))return {path,title:source.title||'Link preview'};
    if(globalThis.inntakeViewerCapabilities?.readOnly === true)return null;
    const video=youtubeVideoId(source.url);return video?{path:`https://i.ytimg.com/vi/${video}/hqdefault.jpg`,title:source.title||'Video preview'}:null;
  },
  async resolveImage(image,path) {
    const remote=/^https:\/\/i\.ytimg\.com\/vi\/[A-Za-z0-9_-]{11}\/hqdefault\.jpg$/.test(path);
    if(image){setSavedImage(image,remote?null:path,{thumbnail:false,lazy:!image.closest('.entry-image-focus'),fallback:remote?path:null});return;}
    if(remote){const url=await window.inntakeRemoteThumbnailUrl?.(path);if(!url)throw Error('This preview is not cached on this device. Reconnect or add an image file to crop it.');return url;}
    return resolvedLocalPath(path);
  },
  async upload(file,id) {
    if (!editing || editing.id!==id) throw Error('Reopen the original entry to add this image.');
    if (!await saveDraft(editing)) throw Error('Save or resolve the current draft before adding an image.');
    editorSaveState('Adding image…');
    const image=await readCaptureImage(file);
    const response=await libraryFetch(`/api/items/${id}/images`,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({revision:editorRevision,image})});
    const result=await response.json();if(!response.ok)throw Error(result.error||'Could not add this image.');
    annotations[id]=result.item;
    if(result.source)replaceSources(sources.map(value=>value.id===id?result.source:value));
    if(editing?.id===id)editorRevision=result.item.revision;
    if(drafts.has(id))drafts.get(id).revision=result.item.revision;
    return result.path;
  },
});
$('#entry-add-image').addEventListener('click',()=>$('#entry-image-file').click());
$('#entry-image-file').addEventListener('change',event=>{richEntry.addFiles([...event.target.files||[]]);event.target.value='';});

function editorSnapshot(data) {
  return {body: data.body ?? '', category: data.category ?? '', collections: [...(data.collections || (data.collection ? [data.collection] : []))],
    core: Boolean(data.core), impact: data.impact ?? null, trashed: Boolean(data.trashed)};
}

async function openEditor(source) {
  source = sources.find(item => item.id === source.id) || source;
  const transition = ++editorTransition;
  if (editing && editing.id !== source.id && !await prepareEditorNavigation(editing)) return false;
  if (transition !== editorTransition) return false;
  if (editing?.id !== source.id) { editor.scrollTop = 0; $('#entry-media').replaceChildren(); $('#entry-media').hidden = true; $('#entry-context').open = false; $('#edit-collection-picker').open = false; }
  editing = source;
  renderEntryReference($('#entry-reference'), source, {onStatus:message=>successStatus(message)});
  if ($('#entry-context').open) showOverview(source);
  const data = drafts.get(source.id) || itemData(source);
  if (data.body === undefined) data.body = (source.fullText || '') + (data.notes ? '\n\n## Recovered unsaved notes\n' + data.notes : '');
  editorRevision = data.revision;
  editorBaseline = data.revision === itemData(source).revision ? editorSnapshot(itemData(source)) : null;
  for (const [key, input] of Object.entries(fields)) {
    if (key === 'collections') { if (!(globalThis.inntakeViewerCapabilities?.readOnly === true)) renderCollectionChecks(data.collections || itemCollections(source)); }
    else if (key === 'core') input.checked = Boolean(data[key]);
    else input.value = key === 'impact' ? data[key] ?? '' : data[key] || '';
  }
  richEntry.load(source, data.body);
  $('#entry-add-image').hidden = globalThis.inntakeViewerCapabilities?.readOnly === true;
  $('#entry-link').href = localPath(source.path);
  $('#editor-title').textContent = entryProjection(source).title;
  fields.body.readOnly = (globalThis.inntakeViewerCapabilities?.readOnly === true);
  editorSaveState((globalThis.inntakeViewerCapabilities?.readOnly === true) ? 'Read only' : drafts.has(source.id) ? 'Recovered unsaved changes.' : 'Autosave on', !(globalThis.inntakeViewerCapabilities?.readOnly === true) && drafts.has(source.id));
  editor.hidden = false;
  document.body.classList.add('editor-open');
  syncWorkspaceLayout();
  return true;
}

function refreshCleanEditor(source) {
  const latest = itemData(source);
  if (latest.revision === editorRevision) return;
  if (drafts.has(source.id)) {
    if (editorBaseline && JSON.stringify(editorSnapshot(latest)) === JSON.stringify(editorSnapshot(editorBaseline))) {
      drafts.get(source.id).revision = latest.revision;
      editorRevision = latest.revision;
      editorBaseline = editorSnapshot(latest);
      persistDrafts();
      editorSaveState('Waiting to save…');
      return;
    }
    editorSaveState('Entry changed elsewhere. Copy any draft, then load the latest entry to merge changes.', true);
    return;
  }
  const input = fields.body, before = input.value, scrollTop = input.scrollTop, scrollLeft = input.scrollLeft;
  const selected = document.activeElement === input ? [input.selectionStart, input.selectionEnd, input.selectionDirection] : null;
  for (const [key, field] of Object.entries(fields)) {
    if (key === 'collections') renderCollectionChecks(latest.collections || itemCollections(source));
    else if (key === 'core') field.checked = Boolean(latest[key]);
    else if (field.value !== String(key === 'impact' ? latest[key] ?? '' : latest[key] || '')) field.value = key === 'impact' ? latest[key] ?? '' : latest[key] || '';
  }
  if (selected) input.setSelectionRange(globalThis.inntakeEntryText.mapSelection(before, input.value, selected[0]), globalThis.inntakeEntryText.mapSelection(before, input.value, selected[1]), selected[2]);
  input.scrollTop = scrollTop; input.scrollLeft = scrollLeft;
  editorRevision = latest.revision;
  editorBaseline = editorSnapshot(latest);
  richEntry.refresh(source);
  editorSaveState('Autosave on');
}

function editorSaveState(message, recover = false) {
  $('#save-status').textContent = message;
  $('#editor-recovery').hidden = !recover;
}

function captureDraft() {
  if ((globalThis.inntakeViewerCapabilities?.readOnly === true)) return;
  if (!editing) return;
  const data = Object.fromEntries(Object.entries(fields).map(([key, input]) => [key, key === 'core' ? input.checked : key === 'collections' ? checkedCollections() : key === 'impact' ? (input.value === '' ? null : Number(input.value)) : input.value]));
  data.revision = drafts.get(editing.id)?.revision ?? editorRevision;
  if (!saving && data.revision === itemData(editing).revision && isDraftEquivalentToSaved(editing, data)) {
    drafts.delete(editing.id);
    clearTimeout(autosaveTimer);
    persistDrafts();
    updateDraftPreview(editing);
    editorSaveState('Autosave on');
    return;
  }
  drafts.set(editing.id, data);
  updateDraftPreview(editing);
  persistDrafts();
  editorSaveState('Waiting to save…');
  clearTimeout(autosaveTimer);
  const source = editing;
  autosaveTimer = setTimeout(() => saveDraft(source), 500);
}

async function saveDraft(source) {
  if ((globalThis.inntakeViewerCapabilities?.readOnly === true)) return true;
  clearTimeout(autosaveTimer);
  while (itemMutationInFlight?.id === source.id) {
    const flight = itemMutationInFlight;
    try { await flight.promise; } catch { return false; }
    if (itemMutationInFlight === flight) itemMutationInFlight = null;
  }
  while (saveInFlight) {
    if (!await saveInFlight) return false;
  }
  const draft = drafts.get(source.id);
  if (!draft) return true;
  saving = true;
  $('#save-item').disabled = true;
  if (editing?.id === source.id) editorSaveState('Saving…');
  const request = (async () => {
    try {
      const response = await libraryFetch(`/api/items/${source.id}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(draft) });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error || 'Could not save. Your draft is still here.');
      annotations[source.id] = result.item;
      if (result.source) replaceSources(sources.map(value => value.id === source.id ? result.source : value));
      if (drafts.get(source.id) === draft) drafts.delete(source.id);
      else drafts.get(source.id).revision = result.item.revision;
      if (editing?.id === source.id) { editorRevision = result.item.revision; editorBaseline = editorSnapshot(result.item); }
      persistDrafts();
      if (editing?.id === source.id) editorSaveState(drafts.has(source.id) ? 'Waiting to save…' : 'Saved');
      actionStatus(result.warning || '');
      updateFilters();
      render();
      return true;
    } catch (error) {
      if (editing?.id === source.id) editorSaveState(`${error.message} Retry saving, or copy your draft before loading the latest entry.`, true);
      actionStatus('Changes are not saved yet. Your draft is retained; use Copy draft if you need to merge changes.');
      return false;
    }
  })();
  saveInFlight = request;
  const success = await request;
  if (saveInFlight === request) {
    saveInFlight = null;
    saving = false;
    $('#save-item').disabled = false;
  }
  if (!success) return false;
  return drafts.has(source.id) ? saveDraft(source) : true;
}

async function prepareEditorNavigation(source) {
  await richEntry.flush();
  if (await saveDraft(source)) return true;
  // Image paths enter the Markdown only after their upload/staging has committed.
  // Keep the unresolved text/metadata draft durably before allowing navigation.
  if (drafts.has(source.id) && persistDrafts()) {
    actionStatus('Unsaved draft kept on this device. Reopen this entry to review it.');
    return true;
  }
  editorSaveState('Could not save or back up this draft. Keep this entry open or copy the draft before leaving.', true);
  return false;
}

async function closeEditor() {
  const transition = ++editorTransition;
  if (editing && !await prepareEditorNavigation(editing)) return false;
  if (transition !== editorTransition) return false;
  editor.hidden = true;
  document.body.classList.remove('editor-open');
  syncWorkspaceLayout();
  editing = null;
  editorBaseline = null;
  richEntry.reset();
  render();
  $('#entry-media').replaceChildren();
  $('#entry-media').hidden = true;
  return true;
}

for (const [key, , label] of categories) {
  const option = element('option', '', label);
  option.value = key;
  fields.category.append(option);
  $('#capture-category').append(option.cloneNode(true));
}
for (const input of Object.values(fields)) input.addEventListener('input', captureDraft);
const editorCollectionPicker = $('#edit-collection-picker');
const editorCollectionSearch = $('#edit-collection-search');
editorCollectionSearch?.addEventListener('input', event => { event.stopPropagation(); filterEditorCollections(); });
editorCollectionSearch?.addEventListener('change', event => event.stopPropagation());
editorCollectionSearch?.addEventListener('keydown', event => {
  if (event.isComposing) return;
  if (event.key === 'Escape' && editorCollectionSearch.value) {
    event.preventDefault(); event.stopPropagation();
    editorCollectionSearch.value = ''; filterEditorCollections();
    return;
  }
  if (event.key === 'Enter') {
    event.preventDefault(); event.stopPropagation();
    if (!editorCollectionSearch.value.trim()) return;
    const first = ($('#edit-collection-options') || $('#edit-collections'))?.querySelector('.check:not([hidden]) input[type="checkbox"]');
    if (!first) return;
    first.checked = !first.checked;
    first.dispatchEvent(new Event('change', {bubbles: true}));
    first.dispatchEvent(new Event('input', {bubbles: true}));
  }
});
editorCollectionPicker.addEventListener('toggle', () => {
  if (!editorCollectionSearch) return;
  if (editorCollectionPicker.open) {
    editorCollectionSearch.focus({preventScroll: true});
  } else if (editorCollectionSearch.value) {
    editorCollectionSearch.value = '';
    filterEditorCollections();
  }
});
document.addEventListener('pointerdown', event => { if (!editorCollectionPicker.contains(event.target)) editorCollectionPicker.open = false; });
editorCollectionPicker.addEventListener('keydown', event => {
  if (event.key === 'Escape' && editorCollectionPicker.open) { event.stopPropagation(); editorCollectionPicker.open = false; editorCollectionPicker.querySelector('summary').focus(); }
});
$('#close-editor').addEventListener('click', closeEditor);
$('#entry-context').addEventListener('toggle', () => {
  if ($('#entry-context').open && editing) showOverview(sources.find(source => source.id === editing.id) || editing);
});
$('#save-item').addEventListener('click', async () => {
  if (!editing) return;
  captureDraft();
  await saveDraft(editing);
});
document.addEventListener('keydown', event => { if (event.key === 'Escape' && !editor.hidden && !document.querySelector('dialog[open]')) closeEditor(); });
$('#edit-form').addEventListener('submit', async event => {
  event.preventDefault();
  if (!editing) return;
  captureDraft();
  await saveDraft(editing);
});

const divider = $('#editor-divider');
let preferredEditorWidth = 400;
try { preferredEditorWidth = Number(localStorage.getItem('personal-library-editor-width')) || 400; } catch {}
function setEditorWidth(width, persist = true) {
  if (persist) {
    preferredEditorWidth = width;
    try { localStorage.setItem('personal-library-editor-width', String(width)); } catch {}
  }
  const maximum = window.innerWidth <= 700 ? window.innerWidth : Math.max(320, window.innerWidth - 440);
  const value = Math.min(maximum, Math.max(300, width));
  document.documentElement.style.setProperty('--editor-width', `${value}px`);
  divider.setAttribute('aria-valuenow', String(Math.round(value))); divider.setAttribute('aria-valuemin', String(Math.min(300, maximum))); divider.setAttribute('aria-valuemax', String(maximum));
  syncWorkspaceLayout();
}
let preferredNavigationWidth = 280;
try { preferredNavigationWidth = Number(localStorage.getItem('personal-library-navigation-width')) || 280; } catch {}
const navigationDivider = $('#navigation-divider');
const landscapePhone = window.matchMedia('(orientation: landscape) and (max-height: 520px) and (max-width: 1024px)');
function syncWorkspaceLayout() {
  const available = document.querySelector('.library-layout').getBoundingClientRect().width;
  document.body.classList.toggle('landscape-navigation', landscapePhone.matches);
  document.body.classList.toggle('compact-navigation', !landscapePhone.matches && available <= 760);
  const maximum = Math.max(220, Math.min(600, available - 400));
  const actual = Math.max(220, Math.min(maximum, preferredNavigationWidth));
  document.documentElement.style.setProperty('--navigation-width', `${actual}px`);
  if (arrangeCollectionColumns()) revealSelectedCollection();
  navigationDivider.setAttribute('aria-valuenow', String(Math.round(actual))); navigationDivider.setAttribute('aria-valuemin', '220'); navigationDivider.setAttribute('aria-valuemax', String(Math.round(maximum)));
}
function setupMobileNavigation({sidebar, toggle, isCompact, isOpen, open, close}) {
  const body = document.body;
  const slot = $('#navigation-slot');
  const pullSlop = 6;
  const touchPullToOpen = 46;
  const wheelPullToOpen = 30;
  const swipeToClose = 52;
  const dismissTravel = swipeToClose + 20;
  const scrollToClose = 44;
  const wheelFreshGap = 190;
  const wheelPullIdle = 1400;
  const wheelSettleIdle = 115;
  let panelHeight = 0;
  let gesture = null;
  let lastWheelAt = -Infinity;
  let wheelGesture = null;
  let wheelReset = 0;
  let edgeDragPointer = null;
  let pendingTopPointer = null;
  let previousScroll = Math.max(0, window.scrollY);
  let downDistance = 0;

  const atTop = () => window.scrollY <= 2;
  const updateTopHint = () => body.classList.toggle('navigation-at-top', isCompact() && window.scrollY <= 0);
  const skipGesture = (target, closing) => sidebar.contains(target) || toggle.contains(target)
    || target.closest('#editor, .drag-handle, textarea, [contenteditable]')
    || (!closing && target.closest('input, select'))
    || document.querySelector('dialog[open]');

  function measureDrawer() {
    panelHeight = sidebar.getBoundingClientRect().height;
    slot.style.setProperty('--navigation-panel-height', `${panelHeight}px`);
  }
  const panelObserver = new ResizeObserver(measureDrawer);

  function previewPull(distance) {
    body.classList.toggle('navigation-pulling', distance > 0);
    if (distance) slot.style.setProperty('--navigation-pull', `${distance}px`);
    else slot.style.removeProperty('--navigation-pull');
  }
  function settlePull() {
    // Commit the last pull height as the starting point of the CSS transition.
    void slot.offsetHeight;
    open();
  }
  function resetTouch() {
    gesture = null;
    if (!wheelGesture) previewPull(0);
  }
  function resetWheel() {
    clearTimeout(wheelReset);
    wheelReset = 0;
    wheelGesture = null;
    if (!gesture) previewPull(0);
  }
  function resetPull() {
    resetTouch();
    resetWheel();
  }
  function dismissFromScroll(movement) {
    if (!movement.dismissed) {
      movement.dismissed = true;
      close();
    }
    // A short swipe closes the drawer. Continuing the same swipe then scrolls the items.
    const top = Math.max(0, movement.distance - dismissTravel);
    if (window.scrollY !== top) window.scrollTo({top, behavior: 'instant'});
  }

  document.addEventListener('touchstart', event => {
    resetPull();
    const closing = isOpen();
    if (!isCompact() || event.touches.length !== 1 || skipGesture(event.target, closing)) return;
    // Reaching the top with a normal scroll does not arm a pull.
    if (!closing && !atTop()) return;
    const {clientX, clientY} = event.touches[0];
    gesture = {x: clientX, y: clientY, closing, distance: 0};
  }, {passive: true});

  document.addEventListener('touchmove', event => {
    if (draggingItem || draggingCollection) { resetTouch(); return; }
    if (!gesture) return;
    if (!isCompact() || event.touches.length !== 1 || (!gesture.dismissed && gesture.closing !== isOpen())) {
      resetTouch();
      return;
    }
    const {clientX, clientY} = event.touches[0];
    const dx = clientX - gesture.x;
    const dy = clientY - gesture.y;
    if (gesture.closing) {
      if (!gesture.dismissed && -dy <= Math.abs(dx)) return;
      if (event.cancelable) event.preventDefault();
      gesture.distance = Math.max(0, -dy);
      if (gesture.dismissed || gesture.distance >= swipeToClose) dismissFromScroll(gesture);
      return;
    }
    if (Math.abs(dx) > 10 && Math.abs(dx) > Math.abs(dy)) {
      resetTouch();
      return;
    }
    if (dy < -pullSlop || !atTop()) {
      resetTouch();
      return;
    }
    gesture.distance = dy > Math.max(pullSlop, Math.abs(dx)) ? dy : 0;
    if (gesture.distance && event.cancelable) event.preventDefault();
    previewPull(gesture.distance);
  }, {passive: false});

  document.addEventListener('touchend', () => {
    const ready = isCompact() && !gesture?.closing && gesture?.distance >= touchPullToOpen;
    if (ready) settlePull();
    resetTouch();
  }, {passive: true});
  document.addEventListener('touchcancel', resetTouch, {passive: true});

  function finishWheelPull() {
    if (isCompact() && !isOpen() && atTop() && !wheelGesture?.closing
      && wheelGesture?.distance >= wheelPullToOpen && !document.querySelector('dialog[open]')) settlePull();
    resetWheel();
  }
  function trackWheel(event) {
    const now = performance.now();
    const fresh = now - lastWheelAt >= wheelFreshGap;
    lastWheelAt = now;
    const {deltaMode, deltaX, deltaY} = event;
    if (!isCompact() || gesture || draggingItem || event.ctrlKey || event.shiftKey
      || Math.abs(deltaX) >= Math.abs(deltaY) || skipGesture(event.target, isOpen() || wheelGesture?.dismissed)) {
      if (wheelGesture) resetWheel();
      return;
    }
    if (wheelGesture?.dismissed && (fresh || deltaY < 0)) resetWheel();
    const closing = isOpen() || wheelGesture?.dismissed === true;
    if (wheelGesture && wheelGesture.closing !== closing) resetWheel();
    // Inertial events that started below the top still belong to that scroll.
    // An eligible pull can build up over much longer gaps between small deltas.
    if (!wheelGesture) {
      if (closing ? deltaY <= 0 : !fresh || !atTop() || deltaY >= 0) return;
      wheelGesture = {closing, distance: 0};
    }
    if (closing ? deltaY <= 0 : !atTop() || deltaY >= 0) {
      resetWheel();
      return;
    }
    if (event.cancelable) event.preventDefault();
    const scale = deltaMode === 1 ? 16 : deltaMode === 2 ? window.innerHeight : 1;
    const distance = Math.abs(deltaY) * scale;
    wheelGesture.distance += distance;
    if (closing) {
      if (wheelGesture.distance >= swipeToClose) dismissFromScroll(wheelGesture);
      clearTimeout(wheelReset);
      wheelReset = setTimeout(resetWheel, wheelFreshGap);
      return;
    }
    previewPull(wheelGesture.distance);
    // A strong single wheel step already expresses intent. Smaller steps
    // keep tracking the pull until that gesture pauses.
    if (distance >= wheelPullToOpen || (panelHeight > 0 && wheelGesture.distance >= panelHeight)) {
      finishWheelPull();
      return;
    }
    const ready = wheelGesture.distance >= wheelPullToOpen;
    clearTimeout(wheelReset);
    wheelReset = setTimeout(finishWheelPull, ready ? wheelSettleIdle : wheelPullIdle);
  }
  window.addEventListener('blur', () => {
    resetPull();
    pendingTopPointer = null;
    if (edgeDragPointer !== null) {
      edgeDragPointer = null;
      close();
    }
  });
  window.addEventListener('resize', () => {
    resetPull();
    pendingTopPointer = null;
    updateTopHint();
  });

  function openForDrag(pointerId) {
    pendingTopPointer = null;
    edgeDragPointer = pointerId;
    open();
  }
  function revealPendingTopDrag() {
    if (pendingTopPointer !== null && draggingItem && isCompact() && !isOpen() && atTop()) {
      openForDrag(pendingTopPointer);
    }
  }

  // Touch drags keep working if the browser ends its pointer-event stream.
  updateDragNavigation = event => {
    if (!event) {
      pendingTopPointer = null;
      if (edgeDragPointer !== null) { edgeDragPointer = null; close(); }
      return;
    }
    if (!draggingItem || isOpen()) return;
    if (isCompact()) {
      // Card dragging already scrolls the document when held in this edge zone.
      pendingTopPointer = event.clientY < 30 ? event.pointerId : null;
      revealPendingTopDrag();
    } else if (event.pointerType === 'touch' && body.classList.contains('landscape-navigation') && event.clientX <= 24) {
      openForDrag(event.pointerId);
    }
  };
  // A held card can reveal its collection drop targets without a second finger.
  document.addEventListener('pointermove', event => {
    if (event.isPrimary && !(event.pointerType === 'touch' && touchDragController?.active)) updateDragNavigation(event);
  }, {passive: true});
  for (const event of ['pointerup', 'pointercancel', 'lostpointercapture']) {
    document.addEventListener(event, point => {
      if (point.pointerId === pendingTopPointer) pendingTopPointer = null;
      if (point.pointerId !== edgeDragPointer) return;
      edgeDragPointer = null;
      close();
    }, {passive: true});
  }

  window.addEventListener('scroll', () => {
    updateTopHint();
    const current = Math.max(0, window.scrollY);
    const delta = current - previousScroll;
    previousScroll = current;
    revealPendingTopDrag();
    // A collection column handles its own scrolling. Only the page can dismiss here.
    downDistance = isCompact() && isOpen() && !draggingItem && delta > 0 ? downDistance + delta : 0;
    if (downDistance >= scrollToClose) {
      downDistance = 0;
      close();
    }
  }, {passive: true});

  function refreshCompactInput() {
    updateTopHint();
    // Read scrollY before the browser applies the wheel delta. Keep the
    // non-passive listener off desktop so its scrolling stays independent.
    if (isCompact()) {
      measureDrawer();
      panelObserver.observe(sidebar);
      document.addEventListener('wheel', trackWheel, {passive: false});
    } else {
      panelObserver.disconnect();
      slot.style.removeProperty('--navigation-panel-height');
      document.removeEventListener('wheel', trackWheel);
      lastWheelAt = -Infinity;
      resetPull();
    }
  }
  refreshCompactInput();
  return refreshCompactInput;
}
function setNavigationWidth(width) {
  const available = document.querySelector('.library-layout').getBoundingClientRect().width;
  preferredNavigationWidth = Math.max(220, Math.min(600, available - 400, width));
  try { localStorage.setItem('personal-library-navigation-width', String(preferredNavigationWidth)); } catch {}
  syncWorkspaceLayout();
}
function setupNavigationDrawer() {
  const body = document.body;
  const sidebar = $('#library-sidebar');
  const toggle = $('#navigation-toggle');
  const library = browserLocalViewer && new URLSearchParams(location.search).get('library');
  const pinKey = 'personal-library-navigation-pinned' + (library ? ':' + library.toLowerCase() : '');
  const edge = 18;
  let pinned = false;
  try { pinned = localStorage.getItem(pinKey) === 'true'; } catch {}
  let mode = 'closed';
  let hideTimer = 0;
  let suppressEdge = false;
  let pointerBeyondLeft = false;
  const isCompact = () => body.classList.contains('compact-navigation');
  const layoutKind = () => isCompact() ? 'compact' : landscapePhone.matches ? 'landscape' : 'desktop';
  const isOpen = () => mode !== 'closed';

  function cancelHide() {
    clearTimeout(hideTimer);
    hideTimer = 0;
  }
  function show(nextMode) {
    cancelHide();
    mode = nextMode;
    const expanded = isOpen();
    if (!expanded && sidebar.contains(document.activeElement)) toggle.focus({preventScroll: true});
    sidebar.inert = !expanded;
    body.dataset.navigationDrawer = mode;
    toggle.setAttribute('aria-expanded', String(expanded));
    const action = {
      pinned: 'Unpin library navigation',
      open: 'Hide library navigation',
      hover: 'Pin library navigation',
      closed: 'Show library navigation'
    }[mode];
    toggle.setAttribute('aria-label', action);
    toggle.title = action;
    if (!expanded) sidebar.querySelectorAll('.collection-menu[open]').forEach(menu => { menu.open = false; });
  }
  function setPinned(value) {
    pinned = value;
    try { localStorage.setItem(pinKey, String(value)); } catch {}
    suppressEdge = !value;
    show(value ? 'pinned' : 'closed');
  }
  function close() {
    if (mode === 'pinned') return;
    suppressEdge = true;
    show('closed');
  }
  function scheduleHide() {
    if (mode !== 'hover' || hideTimer) return;
    hideTimer = setTimeout(() => {
      hideTimer = 0;
      if (!draggingItem && !draggingCollection && !body.classList.contains('resizing-navigation')
        && !sidebar.querySelector(':focus-visible') && !document.querySelector('dialog[open]')) show('closed');
    }, 190);
  }
  function revealFromEdge(event) {
    if (mode === 'closed' && !suppressEdge && (!event.buttons || draggingItem)
      && !document.querySelector('dialog[open]')) show('hover');
  }
  function leaveViewport(event) {
    if (isCompact() || event.pointerType !== 'mouse') return;
    pointerBeyondLeft = event.clientX <= edge && event.clientY >= 0 && event.clientY < window.innerHeight;
    if (pointerBeyondLeft) {
      cancelHide();
      revealFromEdge(event);
    } else scheduleHide();
  }
  function trackPointer(event) {
    if (isCompact() || event.pointerType !== 'mouse') return;
    const {clientX, clientY} = event;
    if (clientX < 0 || clientX >= window.innerWidth || clientY < 0 || clientY >= window.innerHeight) {
      leaveViewport(event);
      return;
    }
    pointerBeyondLeft = false;
    if (clientX > edge + 6) suppressEdge = false;
    if (mode === 'hover') {
      if (clientX <= sidebar.offsetWidth + 8 || sidebar.contains(event.target) || toggle.contains(event.target)) {
        cancelHide();
      } else scheduleHide();
    } else if (clientX <= edge) revealFromEdge(event);
  }

  document.addEventListener('pointermove', trackPointer, {passive: true});
  document.addEventListener('pointerup', trackPointer, {passive: true});
  document.documentElement.addEventListener('pointerenter', trackPointer);
  document.documentElement.addEventListener('pointerleave', leaveViewport);
  window.addEventListener('blur', () => { if (!pointerBeyondLeft) scheduleHide(); });
  toggle.addEventListener('click', () => {
    if (layoutKind() === 'desktop') {
      setPinned(mode !== 'pinned');
      return;
    }
    if (mode === 'open') {
      close();
      return;
    }
    if (isCompact()) window.scrollTo({top: 0, behavior: 'instant'});
    show('open');
  });
  document.addEventListener('click', event => {
    if (mode === 'open' && !isCompact() && !sidebar.contains(event.target) && !toggle.contains(event.target)
      && !event.target.closest('[data-skip-click]') && !document.querySelector('dialog[open]')) close();
  });
  document.addEventListener('keydown', event => {
    if(event.key==='Escape'&&inlineCollectionSearchOpen&&event.target.closest?.('#collection-inline-search, #collection-tree'))return;
    if (event.key !== 'Escape' || !isOpen() || cancelCurrentDrag
      || document.querySelector('dialog[open], .collection-menu[open], #browse-options[open], .card-actions-menu[open]')) return;
    if (mode === 'pinned') {
      if (document.activeElement !== toggle && !sidebar.contains(document.activeElement)) return;
      event.stopPropagation();
      setPinned(false);
      return;
    }
    event.stopPropagation();
    close();
  }, true);
  const refreshMobileNavigation = setupMobileNavigation({sidebar, toggle, isCompact, isOpen, open: () => show('open'), close});
  let currentLayout = layoutKind();
  show(currentLayout === 'desktop' && pinned ? 'pinned' : 'closed');
  requestAnimationFrame(() => body.classList.add('navigation-ready'));
  function refreshDrawerLayout() {
    const nextLayout = layoutKind();
    if (nextLayout === currentLayout) return;
    currentLayout = nextLayout;
    suppressEdge = false;
    show(currentLayout === 'desktop' && pinned ? 'pinned' : 'closed');
    refreshMobileNavigation();
  }
  new ResizeObserver(refreshDrawerLayout).observe($('.library-layout'), {box: 'border-box'});
  landscapePhone.addEventListener('change', refreshDrawerLayout);
}
setEditorWidth(preferredEditorWidth, false);
let observedWorkspaceWidth;
const workspaceObserver = new ResizeObserver(([entry]) => {
  const width = entry.borderBoxSize?.[0]?.inlineSize ?? entry.target.getBoundingClientRect().width;
  if (width === observedWorkspaceWidth) return;
  observedWorkspaceWidth = width;
  syncWorkspaceLayout();
});
workspaceObserver.observe(document.querySelector('.library-layout'), {box: 'border-box'});
landscapePhone.addEventListener('change', syncWorkspaceLayout);
setupNavigationDrawer();
let observedMainWidth;
const mainLayoutObserver = new ResizeObserver(([entry]) => {
  const {width} = entry.contentRect;
  if (width === observedMainWidth) return;
  observedMainWidth = width;
  entry.target.classList.toggle('narrow-content', width < 600);
  scheduleTitleFit();
});
mainLayoutObserver.observe(document.querySelector('main'));
function finishPanelResize(event, handle, className) {
  if (handle.hasPointerCapture(event.pointerId)) handle.releasePointerCapture(event.pointerId);
  document.body.classList.remove(className);
}
navigationDivider.addEventListener('pointerdown', event => { navigationDivider.setPointerCapture(event.pointerId); document.body.classList.add('resizing-navigation'); event.preventDefault(); });
navigationDivider.addEventListener('pointermove', event => { if (navigationDivider.hasPointerCapture(event.pointerId)) setNavigationWidth(event.clientX - $('#library-sidebar').getBoundingClientRect().left); });
navigationDivider.addEventListener('pointerup', event => finishPanelResize(event, navigationDivider, 'resizing-navigation'));
navigationDivider.addEventListener('pointercancel', event => finishPanelResize(event, navigationDivider, 'resizing-navigation'));
navigationDivider.addEventListener('keydown', event => { if (!['ArrowLeft', 'ArrowRight'].includes(event.key)) return; event.preventDefault(); setNavigationWidth($('#library-sidebar').getBoundingClientRect().width + (event.key === 'ArrowRight' ? 20 : -20)); });
divider.addEventListener('pointerdown', event => { divider.setPointerCapture(event.pointerId); document.body.classList.add('resizing-editor'); event.preventDefault(); });
divider.addEventListener('pointermove', event => { if (divider.hasPointerCapture(event.pointerId)) setEditorWidth(editor.getBoundingClientRect().right - event.clientX); });
divider.addEventListener('pointerup', event => finishPanelResize(event, divider, 'resizing-editor'));
divider.addEventListener('pointercancel', event => finishPanelResize(event, divider, 'resizing-editor'));
divider.addEventListener('keydown', event => { if (!['ArrowLeft', 'ArrowRight'].includes(event.key)) return; event.preventDefault(); setEditorWidth(editor.getBoundingClientRect().width + (event.key === 'ArrowLeft' ? 20 : -20)); });
window.addEventListener('resize', () => setEditorWidth(preferredEditorWidth, false));
window.addEventListener('beforeunload', event => {
  if (drafts.size || saving || pendingArchives.size || pendingImpacts.size) { event.preventDefault(); event.returnValue = ''; }
});
search.addEventListener('input', render);
$('#collection-filter').addEventListener('change',()=>{actionStatus('');render();});
$('#core-only').addEventListener('change', render);
$('#sort-by').addEventListener('change', () => {
  try { localStorage.setItem('personal-library-sort', $('#sort-by').value); } catch {}
  render();
});
try {
  const sort = localStorage.getItem('personal-library-sort');
  if (['newest', 'oldest', 'az', 'za', 'category', 'impact-high', 'impact-low', 'core', 'updated'].includes(sort)) $('#sort-by').value = sort;
} catch {}
$('#archive-filter').addEventListener('change', event => {
  const mode = event.currentTarget.value;
  if (mode === 'trash') showTrash(true);
  else if (trashReturn) showTrash(false, mode);
  else { updateFilters(); render(); actionStatus(''); }
});
function showTrash(show, returnMode) {
  const archive = $('#archive-filter');
  const selected = $('#collection-filter');
  const core = $('#core-only');
  if (show) {
    trashReturn = {collection: selected.value, search: search.value, category: activeCategory,
                   core: core.checked, mode: archive.value === 'trash' ? 'active' : archive.value};
    selected.value = '';
    search.value = '';
    activeCategory = '';
    core.checked = false;
    archive.value = 'trash';
  } else {
    if (trashReturn) {
      selected.value = trashReturn.collection;
      search.value = trashReturn.search;
      activeCategory = trashReturn.category;
      core.checked = trashReturn.core;
    }
    archive.value = returnMode || trashReturn?.mode || 'active';
    trashReturn = null;
  }
  updateFilters(); render(); actionStatus('');
}
$('#trash-back').addEventListener('click', () => showTrash(false));
function resetBrowseFilters() {
  if (trashReturn) {
    $('#collection-filter').value = trashReturn.collection;
    trashReturn = null;
  }
  activeCategory = ''; $('#core-only').checked = false; $('#archive-filter').value = 'active'; updateFilters(); render();
}
$('#clear-filters').addEventListener('click', resetBrowseFilters);
$('#cards-view').addEventListener('click', () => { view = 'cards'; saveViewPreference(); render(); });
$('#table-view').addEventListener('click', () => { view = 'table'; saveViewPreference(); render(); });
$('#content-view').addEventListener('click', () => { view = 'content'; saveViewPreference(); render(); });
$('#card-size').addEventListener('change', () => { cardSize = $('#card-size').value; saveViewPreference(); render(); });
function persistDrafts() {
  if ((globalThis.inntakeViewerCapabilities?.readOnly === true)) return true;
  if (!libraryId) return false;
  try { localStorage.setItem(`personal-library-drafts-${libraryId}`, JSON.stringify([...drafts])); return true; }
  catch { actionStatus('Draft backup is unavailable in this browser. Keep this tab open or use Copy draft.'); return false; }
}

const captureDialog = $('#capture-dialog');
const captureForm = $('#capture-form');
const captureStatus = $('#capture-status');
const captureCollection = $('#capture-collection');
const captureCollectionButton = $('#capture-collection-button');
const captureCollectionOptions = $('#capture-collection-options');
let pendingCapture = null;
let pendingBatchCapture = null;
let captureSaving = false;
let captureReading = false;
let captureDestinationChanged = false;

function savePendingCapture(payload) {
  if ((globalThis.inntakeViewerCapabilities?.readOnly === true)) return;
  pendingCapture = payload;
  try {
    const key = `personal-library-capture-${libraryId}`;
    if (payload) sessionStorage.setItem(key, JSON.stringify(payload));
    else sessionStorage.removeItem(key);
  } catch {}
}

function showCaptureRetry() {
  const playlist = !pendingCapture && isYouTubePlaylist(captureForm.elements.url.value);
  $('#capture-fields').disabled = Boolean(pendingCapture);
  $('#capture-details').hidden = playlist;
  $('#capture-title').textContent = pendingCapture && !pendingCapture.url ? 'Save note' : 'Save link';
  $('#capture-save').textContent = pendingCapture ? 'Retry save' : playlist ? 'Import videos' : 'Save link';
}

function updateCaptureButtons() {
  $('#capture-open').disabled = !libraryId || captureSaving || captureReading;
  $('#capture-paste').disabled = !libraryId || captureSaving;
}

function sizeCaptureDialog() {
  if (window.visualViewport) captureDialog.style.setProperty('--capture-viewport-height', `${window.visualViewport.height}px`);
}
window.visualViewport?.addEventListener('resize', sizeCaptureDialog);

function savePendingBatch(batch) {
  pendingBatchCapture=batch;
  try {const key=`personal-library-capture-batch-${libraryId}`;if(batch)sessionStorage.setItem(key,JSON.stringify(batch));else sessionStorage.removeItem(key);}catch{}
}
function pastedBatch(field, text) {
  const urls=captureBatchLinks(text,captureLink);if(!urls)return false;
  if(field.name==='url')field.type='text';
  field.value=text.replace(/\r?\n/g,' ');field._captureBatch={value:field.value,urls};return true;
}
function batchFor(field) {return field._captureBatch?.value===field.value ? field._captureBatch.urls : captureBatchLinks(field.value,captureLink);}
async function saveBatchCapture(urls, collection, {quick=true,searchValue=null,fields={}}={}) {
  if(globalThis.inntakeViewerCapabilities?.readOnly===true||captureSaving)return;
  if(pendingBatchCapture&&pendingBatchCapture.libraryId!==libraryId)pendingBatchCapture=null;
  const batch=pendingBatchCapture||{libraryId,entries:urls.map(url=>({id:crypto.randomUUID(),...fields,url,collection})),next:0,quick,searchValue};
  savePendingBatch(batch);
  while(batch.next<batch.entries.length){
    if(!await saveItemCapture(batch.entries[batch.next],{quick:true,batch:true})){
      const message=`${batch.next} of ${batch.entries.length} links saved. Input kept; retry to save the remaining links.`;actionStatus(message);if(!batch.quick)captureStatus.textContent=message;return;
    }
    batch.next++;savePendingBatch(batch);
  }
  savePendingBatch(null);
  if(!batch.quick)closeSavedCapture();
  if(search.value===batch.searchValue)search.value='';
  render();successStatus(`${batch.entries.length} links saved.`);
}
function restorePendingCapture() {
  if ((globalThis.inntakeViewerCapabilities?.readOnly === true)) return;
  if(pendingBatchCapture&&pendingBatchCapture.libraryId!==libraryId)pendingBatchCapture=null;
  if(!pendingBatchCapture){try{const saved=JSON.parse(sessionStorage.getItem(`personal-library-capture-batch-${libraryId}`));if(saved?.libraryId===libraryId&&Array.isArray(saved.entries)&&saved.entries.length<=100&&Number.isInteger(saved.next)&&saved.next>=0&&saved.next<=saved.entries.length)pendingBatchCapture=saved;}catch{}}
  if (!pendingCapture) {
    try { pendingCapture = JSON.parse(sessionStorage.getItem(`personal-library-capture-${libraryId}`)); } catch {}
  }
}

function captureLink(value) {
  const text = value.trim();
  if (text.length > 8192 || !/^https?:\/\/[^/?#]/i.test(text) || /[\s\x00-\x1f\x7f<>\\]/.test(text)) return null;
  const url = webLink(text);
  return url?.hostname && !url.username && !url.password ? inntakeLinkCleanup.cleanUrl(text) : null;
}

function isYouTubePlaylist(value) {
  const url = webLink(value.trim());
  return Boolean(url && /^(?:(?:www|m|music)\.)?youtube\.com$/.test(url.hostname) && /^\/playlist\/?$/.test(url.pathname));
}

function clipboardLink(text) {
  return captureLink(text.trim().replace(/^<([^<>]+)>$/, '$1'));
}

search.addEventListener('paste', event => {
  if ((globalThis.inntakeViewerCapabilities?.readOnly === true)) return;
  if (search.selectionStart !== 0 || search.selectionEnd !== search.value.length) return;
  const text = event.clipboardData?.getData('text/plain') || event.clipboardData?.getData('text/uri-list') || '';
  try{if(pastedBatch(search,text)){event.preventDefault();render();return;}}catch(error){event.preventDefault();actionStatus(error.message);return;}
  const url = clipboardLink(text);
  if (!url) return;
  event.preventDefault();
  search.value = url;
  render();
});

function captureCollectionLabel(name) {
  return [collectionIconNode(name, name ? undefined : 'icon:grid'), element('span', 'capture-choice-name', name ? collectionPath(name).join(' / ') : 'No collection')];
}

function selectCaptureCollection(name) {
  captureCollection.value = name;
  $('#capture-collection-value').replaceChildren(...captureCollectionLabel(name));
  for (const option of captureCollectionOptions.children) option.setAttribute('aria-selected', String(option.dataset.collection === name));
}

function renderCaptureCollections(selected) {
  const names = ['', ...sortedCollections()];
  if (selected && !names.includes(selected)) names.push(selected);
  captureCollectionOptions.replaceChildren(...names.map(name => {
    const option = element('button');
    option.type = 'button';
    option.tabIndex = -1;
    option.setAttribute('role', 'option');
    option.dataset.collection = name;
    option.append(...captureCollectionLabel(name));
    return option;
  }));
  selectCaptureCollection(selected || '');
}

function closeCaptureCollectionPicker(restoreFocus = false) {
  if (captureCollectionOptions.hidden) return;
  captureCollectionOptions.hidden = true;
  captureCollectionButton.setAttribute('aria-expanded', 'false');
  if (restoreFocus) captureCollectionButton.focus({preventScroll: true});
}

function focusCaptureCollection(option) {
  option.focus({preventScroll: true});
  const list = captureCollectionOptions.getBoundingClientRect();
  const row = option.getBoundingClientRect();
  if (row.top < list.top) captureCollectionOptions.scrollTop += row.top - list.top;
  if (row.bottom > list.bottom) captureCollectionOptions.scrollTop += row.bottom - list.bottom;
}

let captureTypeahead = '';
let captureTypeaheadAt = 0;
function openCaptureCollectionPicker() {
  if ((globalThis.inntakeViewerCapabilities?.readOnly === true)) return;
  captureTypeahead = '';
  captureCollectionOptions.hidden = false;
  captureCollectionButton.setAttribute('aria-expanded', 'true');
  focusCaptureCollection(captureCollectionOptions.querySelector('[aria-selected="true"]') || captureCollectionOptions.firstElementChild);
}

captureCollectionButton.addEventListener('click', () => {
  if (captureCollectionOptions.hidden) openCaptureCollectionPicker();
  else closeCaptureCollectionPicker(true);
});
captureCollectionButton.addEventListener('keydown', event => {
  if (!['ArrowDown', 'ArrowUp'].includes(event.key)) return;
  event.preventDefault();
  openCaptureCollectionPicker();
});
captureCollectionOptions.addEventListener('click', event => {
  const option = event.target.closest('[role="option"]');
  if (!option) return;
  selectCaptureCollection(option.dataset.collection);
  captureDestinationChanged = true;
  closeCaptureCollectionPicker(true);
});
captureCollectionOptions.addEventListener('keydown', event => {
  if (event.key === 'Tab' || event.key === 'Escape') {
    closeCaptureCollectionPicker(true);
    if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); }
    return;
  }
  const options = [...captureCollectionOptions.children];
  const index = options.indexOf(document.activeElement);
  let target;
  switch (event.key) {
    case 'ArrowDown': target = options[Math.min(index + 1, options.length - 1)]; break;
    case 'ArrowUp': target = options[Math.max(index - 1, 0)]; break;
    case 'Home': target = options[0]; break;
    case 'End': target = options.at(-1); break;
    default: {
      if (event.key.length !== 1 || event.key === ' ' || event.ctrlKey || event.metaKey || event.altKey) return;
      const key = event.key.toLocaleLowerCase();
      captureTypeahead = event.timeStamp - captureTypeaheadAt > 600 ? key : captureTypeahead + key;
      captureTypeaheadAt = event.timeStamp;
      const prefix = [...captureTypeahead].every(char => char === key) ? key : captureTypeahead;
      target = [...options.slice(index + 1), ...options.slice(0, index + 1)]
        .find(option => (option.dataset.collection || 'No collection').toLocaleLowerCase().startsWith(prefix));
    }
  }
  if (target) { event.preventDefault(); focusCaptureCollection(target); }
});
captureDialog.addEventListener('click', event => {
  if (!$('#capture-collection-picker').contains(event.target)) closeCaptureCollectionPicker();
});
captureDialog.addEventListener('close', () => closeCaptureCollectionPicker());

function openCapture({message = '', url = '', collection = $('#collection-filter').value} = {}) {
  restorePendingCapture();
  const selection = pendingCapture ? pendingCapture.collection : captureDestinationChanged ? captureCollection.value : collection;
  renderCaptureCollections(selection);
  if (pendingCapture) {
    for (const key of ['url', 'title', 'note', 'category']) captureForm.elements[key].value = pendingCapture[key] || '';
    $('#capture-details').open = Boolean(pendingCapture.title || pendingCapture.note || pendingCapture.category);
  } else if (url && !captureForm.elements.url.value) {
    captureForm.elements.url.value = url;
  }
  showCaptureRetry();
  captureStatus.textContent = message || (pendingCapture ? 'Retry to confirm the previous save.' : '');
  sizeCaptureDialog();
  if (!captureDialog.open) captureDialog.showModal();
}
function quickCapture(url, collection, searchValue = null) {
  if ((globalThis.inntakeViewerCapabilities?.readOnly === true)) return;
  restorePendingCapture();
  if (pendingCapture) { openCapture(); return; }
  if (isYouTubePlaylist(url)) return savePlaylistCapture(url, collection, {quick: true, searchValue});
  return saveItemCapture({id: crypto.randomUUID(), url, collection}, {quick: true, searchValue});
}

async function quickCaptureText(value, collection, searchValue = null) {
  const reference=resolveLocalEntryReference(String(value).trim(),sources);
  if(reference){if(!reference.source){actionStatus('This entry is not in this library.');return;}try{const plan=planEntryLink(reference.source,itemData(reference.source),collection,collectionNames());if(plan.action==='link'){if(!await changeItem(reference.source,{collections:plan.body.collections}))return;}else {openEditor(reference.source);successStatus(collection?'Entry is already in this collection.':'Opened saved entry.');}if(search.value===searchValue){search.value='';render();}}catch(error){actionStatus(error.message);}return;}

  if ((globalThis.inntakeViewerCapabilities?.readOnly === true)) return;
  const note = value.trim();
  if (!note) return;
  restorePendingCapture();
  let urls;try{urls=search.value===value?batchFor(search):captureBatchLinks(value,captureLink);}catch(error){actionStatus(error.message);return;}
  if(pendingCapture&&!pendingBatchCapture){openCapture();return;}
  if(pendingBatchCapture||urls)return saveBatchCapture(urls,collection,{searchValue});
  const url = clipboardLink(note);
  if (url) return quickCapture(url, collection, searchValue);
  if (!/\s/.test(note) && /^<?(?:https?:|www\.|[a-z][a-z\d+.-]*:\/\/)/i.test(note)) {
    actionStatus('Enter a valid HTTP or HTTPS link.');
    return;
  }
  return saveItemCapture({id: crypto.randomUUID(), note, collection}, {quick: true, searchValue});
}

$('#capture-open').addEventListener('click', () => {
  if (captureSaving || captureReading) return;
  restorePendingCapture();
  const searchValue = search.value;
  if(pendingBatchCapture){saveBatchCapture(null,null);return;}
  if (pendingCapture || !searchValue.trim()) { openCapture(); return; }
  quickCaptureText(searchValue, $('#collection-filter').value, searchValue);
});
captureForm.elements.url.addEventListener('input',()=>{captureForm.elements.url.type=captureForm.elements.url._captureBatch?.value===captureForm.elements.url.value?'text':'url';showCaptureRetry();});
captureForm.elements.url.addEventListener('paste', event => {
  const field = captureForm.elements.url;
  if (field.selectionStart !== 0 || field.selectionEnd !== field.value.length) return;
  const text=event.clipboardData?.getData('text/plain')||'';
  try{if(pastedBatch(field,text)){event.preventDefault();showCaptureRetry();return;}}catch(error){event.preventDefault();captureStatus.textContent=error.message;return;}
  const url = clipboardLink(text);
  if (!url) return;
  event.preventDefault();
  field.value = url;
  showCaptureRetry();
});
captureForm.elements.url.addEventListener('change', () => {
  const field = captureForm.elements.url;
  const url = captureLink(field.value);
  if (url) field.value = url;
});
$('#capture-close').addEventListener('click', () => { if (!captureSaving) captureDialog.close(); });
captureDialog.addEventListener('cancel', event => { if (captureSaving) event.preventDefault(); });
enableBackdropDismiss(captureDialog, () => !captureSaving);

function beginCapture(message, quick) {
  captureSaving = true;
  captureDialog.setAttribute('closedby', 'none');
  closeCaptureCollectionPicker();
  updateCaptureButtons();
  $('#capture-fields').disabled = true;
  $('#capture-save').disabled = true;
  $('#capture-close').disabled = true;
  captureStatus.textContent = message;
  if (quick) actionStatus(message);
}

function endCapture() {
  captureSaving = false;
  captureDialog.setAttribute('closedby', 'any');
  updateCaptureButtons();
  $('#capture-save').disabled = false;
  $('#capture-close').disabled = false;
  showCaptureRetry();
}

function closeSavedCapture() {
  captureForm.reset();
  captureForm.elements.url.type='url';delete captureForm.elements.url._captureBatch;
  captureDestinationChanged = false;
  captureCollection.value = '';
  $('#capture-details').open = false;
  captureDialog.close();
}

async function savePlaylistCapture(url, collection, {quick = false, searchValue = null} = {}) {
  if ((globalThis.inntakeViewerCapabilities?.readOnly === true)) return;
  beginCapture('Importing playlist…', quick);
  let result;
  try {
    result = await requestPlaylistChange('import', url, collection);
    if (!quick) closeSavedCapture();
    if (search.value === searchValue) search.value = '';
  } catch (error) {
    if (quick) actionStatus(error.message);
    else captureStatus.textContent = error.message;
  } finally { endCapture(); }
  if (result) {
    await loadCatalog(true);
    successStatus(playlistImportMessage(result, collection));
  }
}

async function saveItemCapture(payload, {quick = false, searchValue = null, batch = false} = {}) {
  if ((globalThis.inntakeViewerCapabilities?.readOnly === true)) return;
  if (captureSaving) return;
  if (payload.url) payload = {...payload, url: captureLink(payload.url) || payload.url, ...(browserLocalViewer ? {titleLanguage: preferredVideoTitleLanguage()} : {})};
  const kind = payload.url ? 'Link' : 'Note';
  savePendingCapture(payload);
  beginCapture(`Saving ${kind.toLowerCase()}…`, quick);
  try {
    const response = await libraryFetch('/api/items', {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(payload)});
    const result = await response.json();
    if (!response.ok) {
      if (response.status < 500) savePendingCapture(null);
      throw new Error(result.error || `Could not save this ${kind.toLowerCase()}.`);
    }
    annotations[result.source.id] = result.item;
    replaceSources([...sources.filter(source => source.id !== result.source.id), result.source]);
    savePendingCapture(null);
    if (!quick) closeSavedCapture();
    if (search.value === searchValue) search.value = '';
    updateFilters();
    render();
    if (result.warning) actionStatus(result.warning);
    else if(!batch)successStatus(payload.collection ? `${kind} saved in ${payload.collection}.` : `${kind} saved.`);
    const open = element('button', 'secondary-action', 'Open item');
    open.addEventListener('click', () => { actionStatus(''); openEditor(result.source); });
    if(!batch)$('#action-status').append(document.createTextNode(' '), open);
    return true;
  } catch (error) {
    const message = pendingCapture ? 'Couldn’t confirm the save. Retry to finish.' : error.message;
    if(batch){actionStatus(message);return false;}
    if (quick && !pendingCapture && !payload.url) actionStatus(message);
    else if (quick) {
      actionStatus('');
      openCapture({message, url: payload.url, collection: payload.collection});
    } else captureStatus.textContent = message;
    return false;
  } finally { endCapture(); }
}

captureForm.addEventListener('submit', event => {
  event.preventDefault();
  if (captureSaving) return;
  if(pendingBatchCapture){saveBatchCapture(null,null);return;}
  let urls;try{urls=batchFor(captureForm.elements.url);}catch(error){captureStatus.textContent=error.message;return;}
  if(urls){const fields=Object.fromEntries(new FormData(captureForm));delete fields.url;saveBatchCapture(urls,fields.collection,{quick:false,fields});return;}
  if (pendingCapture) {
    const value = pendingCapture.url || pendingCapture.note;
    saveItemCapture(pendingCapture, {searchValue: search.value.trim() === value ? search.value : null});
    return;
  }
  const fields = Object.fromEntries(new FormData(captureForm));
  if (isYouTubePlaylist(fields.url)) savePlaylistCapture(fields.url, fields.collection);
  else saveItemCapture({id: crypto.randomUUID(), ...fields});
});

async function readCaptureImage(file) {
  if ((globalThis.inntakeViewerCapabilities?.readOnly === true)) return;
  // Compact only new captures; canonical originals already saved stay untouched.
  const compact = browserLocalViewer ? await (await imageTools()).compactCaptureImage(file) : file;
  if (compact.size > 12*1024*1024) throw new Error('Choose an image smaller than 12 MB.');
  return new Promise((resolve,reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(new Error('Could not read this image.'));
    reader.readAsDataURL(compact);
  });
}
async function captureImages(files, collection) {
  if ((globalThis.inntakeViewerCapabilities?.readOnly === true)) return;
  if (captureSaving) { actionStatus('A save is in progress. Try again in a moment.'); return; }
  beginCapture('Saving image…',true);
  let saved = 0, errorMessage = '';
  try {
    for (const file of files) {
      if (!['image/png','image/jpeg','image/webp','image/gif'].includes(file.type)) throw new Error('Choose a PNG, JPEG, GIF or WebP image.');
      const image = await readCaptureImage(file);
      const response = await libraryFetch('/api/items',{method:'POST',headers:{'Content-Type':'application/json'},
        body:JSON.stringify({id:crypto.randomUUID(),title:(file.name || 'Pasted image').slice(0,200),image,collection})});
      if (!response.ok) throw new Error((await response.json()).error || 'Image save failed.');
      saved++;
    }
  } catch (error) { errorMessage = error.message; }
  finally { endCapture(); }
  if (saved) await loadCatalog(true);
  if (errorMessage) actionStatus((saved ? saved+' saved. ' : '')+errorMessage);
  else successStatus(saved===1 ? 'Image saved.' : saved+' images saved.');
}
function transferredImages(data) {
  return Array.from(data?.files || []).filter(file => file.type.startsWith('image/'));
}
function imageCaptureEnabled() {
  if ((globalThis.inntakeViewerCapabilities?.readOnly === true)) return false;
  return libraryId && !document.querySelector('dialog[open]') && $('#archive-filter').value !== 'trash';
}
async function captureClipboardContent({blocks=null,text='',files=[]},collection) {
  if(!blocks&&!files.length){await quickCaptureText(text,collection);return;}
  if(captureSaving)return;
  let content;
  try {content=blocks?validateClipboardBlocks(blocks):[{type:'text',text},...files.map(file=>({type:'file',file}))];
    const images=content.filter(block=>block.type!=='text');if(images.length>12)throw Error('Paste up to 12 images at a time.');
    let total=0;for(const block of images){block.file=await validateEditorImageBlob(block.file||clipboardImage(block.dataURL,block.title));total+=block.file.size;if(total>24*1024*1024)throw Error('Paste images up to 24 MB in total.');}
  }catch(error){actionStatus(error.message);return;}
  beginCapture('Saving pasted content…',true);let saved=null;
  try {
    const plain=content.filter(block=>block.type==='text').map(block=>block.text).join(''),title=(plain.trim().split('\n')[0]||content.find(block=>block.file)?.file.name||'Pasted images').slice(0,200);
    const create=await libraryFetch('/api/items',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({id:crypto.randomUUID(),title,note:plain||title,collection})});saved=await create.json();if(!create.ok)throw Error(saved.error||'Could not save this entry.');
    let revision=saved.item.revision;const pieces=[];
    for(const block of content){if(block.type==='text'){pieces.push(block.text);continue;}const image=await readCaptureImage(block.file),response=await libraryFetch(`/api/items/${saved.source.id}/images`,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({revision,image})}),result=await response.json();if(!response.ok)throw Error(result.error||'Could not save this image.');revision=result.item.revision;pieces.push('\n\n'+imageMarkdown(result.path,block.title||block.file.name||'Image')+'\n\n');}
    let body=pieces.join('').trim();if(content[0]?.type==='text'&&content[0].text.trim()){const lines=body.split('\n');body='# '+lines.shift().replace(/^#[ \t]+/,'')+'\n\n'+lines.join('\n').replace(/^\n/,'');}else body='# '+title+'\n\n'+body;
    const response=await libraryFetch(`/api/items/${saved.source.id}`,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({revision,body:body+'\n\n'+imageMarker+'\n'})}),result=await response.json();if(!response.ok)throw Error(result.error||'Could not finish saving these images.');saved=result;
    annotations[result.source.id]=result.item;replaceSources([...sources.filter(source=>source.id!==result.source.id),result.source]);updateFilters();render();successStatus(collection?`Entry saved in ${collection}.`:'Entry saved.');
  } catch(error){actionStatus(saved?.source?.id?'The entry was created, but some images could not be saved. '+error.message:error.message);}
  finally {endCapture();if(saved?.source?.id)await loadCatalog(true);}
}
document.addEventListener('paste', event => {
  if(!imageCaptureEnabled()||!editor.hidden||event.target.closest('input,textarea,select,[contenteditable=true],[contenteditable=""],[role=textbox]'))return;
  let blocks;try{blocks=readClipboardHTML(event.clipboardData?.getData('text/html'));}catch(error){event.preventDefault();actionStatus(error.message);return;}
  const files=transferredImages(event.clipboardData),text=event.clipboardData?.getData('text/plain')||'';
  if(!blocks&&!files.length&&!text.trim())return;
  event.preventDefault();captureClipboardContent({blocks,text,files},$('#collection-filter').value);
},true);
document.addEventListener('dragover', event => {
  if ((globalThis.inntakeViewerCapabilities?.readOnly === true)) return;
  if (event.dataTransfer?.types.includes('Files')) event.preventDefault();
},true);
document.addEventListener('drop', event => {
  if ((globalThis.inntakeViewerCapabilities?.readOnly === true)) return;
  if (!event.dataTransfer?.types.includes('Files') || event.target.closest('#entry-rich')) return;
  event.preventDefault();
  if (!imageCaptureEnabled()) return;
  const files = transferredImages(event.dataTransfer);
  if (!files.length) { actionStatus('Drop an image file here.'); return; }
  event.stopPropagation();
  const target = event.target.closest('[data-drop-collection]');
  captureImages(files,target?.dataset.dropCollection ?? $('#collection-filter').value);
},true);

$('#capture-paste').addEventListener('click', async () => {
  if (captureSaving || captureReading) return;
  restorePendingCapture();
  if(pendingBatchCapture){await saveBatchCapture(null,null);return;}
  if (pendingCapture) { openCapture(); return; }
  const collection = $('#collection-filter').value;
  const searchValue = search.value;
  if (searchValue.trim()) { await quickCaptureText(searchValue, collection, searchValue); return; }
  captureReading = true;
  let text = '',html='';
  try {
    updateCaptureButtons();
    if (navigator.clipboard?.read) {
      const items = await navigator.clipboard.read();
      const images = [];
      for (const item of items) {
        const type = item.types.find(t => ['image/png','image/jpeg','image/gif','image/webp'].includes(t));
        if (type) images.push(await item.getType(type));
        if (item.types.includes('text/plain')) text += await (await item.getType('text/plain')).text();
        if (item.types.includes('text/html')) html += await (await item.getType('text/html')).text();
      }
      const blocks=readClipboardHTML(html);
      if(blocks||images.length){await captureClipboardContent({blocks,text,files:images},collection);return;}
    } else text = await navigator.clipboard?.readText() || '';
  } catch(error) {
    if(error.inntakeClipboardInvalid){actionStatus(error.message);return;}
    // Safari can require a native paste gesture even when a URL is copied.
  } finally {
    captureReading = false;
    updateCaptureButtons();
  }
  if (captureSaving) return;
  if (!text.trim()) {
    search.focus(); search.select();
    actionStatus('Paste text or a link here and choose Add, or paste an image.');
    return;
  }
  await quickCaptureText(text, collection);
});

let collectionSearchKey=[],collectionSearchIndex=[];
const collectionFinder=createCollectionSearch({dialog:$('#collection-search-dialog'),input:$('#collection-search-input'),results:$('#collection-search-results'),inlineWrap:$('#collection-inline-search'),inlineInput:$('#collection-inline-input'),inlineTree:$('#collection-tree'),inlineButton:$('#collection-search-open'),
  getRows(){const key=[sources,collectionParents,collectionOrder,collectionIcons];if(key.some((value,index)=>value!==collectionSearchKey[index])){collectionSearchKey=key;collectionSearchIndex=collectionSearchRows(sortedCollections(),collectionPath);}return collectionSearchIndex;},icon:name=>collectionIconNode(name),choose:chooseCollection,create:readOnlyViewer?null:(name)=>{openCollectionDialog(true);$('#new-collection-name').value=name;$('#new-collection-name').dispatchEvent(new Event('input',{bubbles:true}));$('#new-collection-name').focus();},onInlineToggle:setInlineCollectionSearch,onInlineQuery:filterInlineCollections,getInlineButtons:()=>[...$('#collection-tree').querySelectorAll('.collection-chip')].filter(button=>button.dataset.searchMatch==='true')});
document.addEventListener('keydown',event=>{if(event.defaultPrevented||event.isComposing||event.repeat||event.ctrlKey||event.metaKey||event.altKey||event.key.toLowerCase()!=='s'||event.target.closest('input,textarea,select,[contenteditable=true],[contenteditable=""],[role=textbox]')||document.querySelector('dialog[open]'))return;event.preventDefault();collectionFinder.open();});

const requestedReference = browserLocalViewer ? new URLSearchParams(location.search).get('item') : null;
let requestedItem = requestedReference ? resolveEntryReference(requestedReference) || requestedReference : null;
// Save-by-address: take the link out of the address at once so a reload cannot save it twice.
let requestedSave = browserLocalViewer && !readOnlyViewer ? savedLinkRequest(location.hash) : null;
let rejectedSave = browserLocalViewer && !readOnlyViewer && !requestedSave && location.hash.startsWith('#save=');
if (requestedSave || rejectedSave) history.replaceState(history.state, '', location.pathname + location.search);
let visibleSyncState = '', visibleSyncProgress = null;
function restoreProgressText() {
  if (finishingRestore) return 'Opening the downloaded library…';
  const progress = visibleSyncProgress;
  return (progress ? `${progress.completed} of ${progress.total} files downloaded. ` : 'Checking for your saved library. ') + 'Files include notes, images and attachments. Items appear after the complete download is verified. You can keep capturing.';
}
function showSyncState(state) {
  if ((globalThis.inntakeViewerCapabilities?.readOnly === true)) return;
  const previousState = visibleSyncState;
  if (state === 'synced' && ['syncing', 'checking'].includes(previousState) && !sources.length) finishingRestore = true;
  if (state !== 'synced') finishingRestore = false;
  visibleSyncState = state;
  if (!['syncing', 'checking'].includes(state)) visibleSyncProgress = null;
  const indicator = $('#sync-indicator');
  const labels = {local:'On device', pending:'Pending sync', syncing:'Syncing…', synced:'Synced', offline:'Offline · on device',
    waiting:'Will retry', conflict:'Review sync', auth:'Reconnect GitHub', paused:'Sync paused', checking:'Checking sync…'};
  const label = state === 'syncing' && visibleSyncProgress
    ? `${visibleSyncProgress.phase === 'uploading' ? 'Saving' : !sources.length ? 'Restoring' : 'Syncing'} ${visibleSyncProgress.completed}/${visibleSyncProgress.total} files`
    : labels[state];
  indicator.hidden = !label;
  indicator.dataset.state = state || '';
  if (indicator.textContent !== (label || '')) indicator.textContent = label || '';
  if (browserLocalViewer && !sources.length && catalogAvailable) {
    if (previousState !== state) render();
    else {
      const progress = empty.querySelector('[data-restore-progress]');
      if (progress && progress.textContent !== restoreProgressText()) progress.textContent = restoreProgressText();
    }
  }
}
window.addEventListener('inntake-sync-state', event => showSyncState(event.detail));
window.addEventListener('inntake-sync-progress', event => {
  const progress = event.detail;
  if (!progress || !Number.isInteger(progress.completed) || !Number.isInteger(progress.total) ||
      progress.total < 1 || progress.completed < 0 || progress.completed > progress.total) return;
  visibleSyncProgress = {phase: progress.phase, completed: progress.completed, total: progress.total};
  showSyncState(['syncing', 'checking'].includes(visibleSyncState) ? 'syncing' : visibleSyncState);
});
async function loadCatalog(manual = false, {allowCollectionSave = false} = {}) {
  if (loading || saving || captureSaving || iconSaving || (organizing && !allowCollectionSave) || draggingItem || draggingCollection || document.querySelector('.collection-menu[open]') || pendingArchives.size || pendingImpacts.size) return false;
  loading = true;
  const sourceSnapshot = sources, annotationSnapshot = annotations, collectionSnapshot = collectionIconRevision;
  try {
    const response = await libraryFetch('/api/catalog', { cache: 'no-store' });
    if (!response.ok) throw new Error(browserLocalViewer
      ? (await response.json()).error || 'Could not read your browser library.'
      : 'Could not load the library. Keep the launcher window open and try Refresh.');
    const catalog = await response.json();
    // A completed mutation also wins: saving may already be false when an old
    // catalog response arrives. Source replacement creates a new array.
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
    // A save can begin while the fetch is in flight. Let its result win.
    if (saving || captureSaving || iconSaving || (organizing && !allowCollectionSave) || draggingItem || draggingCollection || pendingArchives.size || pendingImpacts.size) return;
    const restoreStateChanged = browserLocalViewer && !sources.length && (finishingRestore || catalogError || !catalogAvailable || deviceSnapshotPresent !== (catalog.deviceSnapshotPresent === true));
    catalogAvailable = true;
    catalogError = false;
    deviceSnapshotPresent = catalog.deviceSnapshotPresent === true;
    finishingRestore = false;
    restorePreview.catalogAccepted(catalog);
    if (catalogVersion === catalog.version && !manual) { if (restoreStateChanged) render(); return; }
    catalogVersion = catalog.version;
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
    collectionAppearance = catalog.collectionAppearance || {};
    collectionOrder = catalog.collectionOrder || [];
    linkedPlaylists = catalog.youtubePlaylists || [];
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
    if (requestedSave || rejectedSave) {
      const url = requestedSave ? captureLink(requestedSave) : null;
      requestedSave = null; rejectedSave = false;
      if (url) await quickCapture(url, '');
      else actionStatus('The link in the address could not be saved. Enter a valid HTTP or HTTPS link.');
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
const settingsDialog = $('#settings-dialog');
function preferredVideoTitleLanguage() {
  try { const value = localStorage.getItem('inntake-video-title-language'); return ['en', 'tr', 'es', 'de', 'fr', 'ja'].includes(value) ? value : 'en'; } catch { return 'en'; }
}
const videoTitleLanguageSelect = $('#video-title-language');
videoTitleLanguageSelect.value = preferredVideoTitleLanguage();
videoTitleLanguageSelect.addEventListener('change', event => {
  try { localStorage.setItem('inntake-video-title-language', event.target.value); }
  catch { videoTitleLanguageSelect.value = preferredVideoTitleLanguage(); actionStatus('Could not save the video title language on this device.'); }
});
function activateSettingsSection(section) {
  const panes = [...(settingsDialog?.querySelectorAll('.settings-pane[data-settings-pane]') || [])];
  if (!panes.length) return false;
  const active = panes.find(pane => pane.dataset.settingsPane === section) || panes[0];
  for (const pane of panes) pane.hidden = pane !== active;
  for (const button of settingsDialog.querySelectorAll('#settings-nav button[data-settings-section]')) {
    if (button.dataset.settingsSection === active.dataset.settingsPane) button.setAttribute('aria-current', 'page');
    else button.removeAttribute('aria-current');
  }
  return true;
}
$('#settings-open').addEventListener('click', () => {
  videoTitleLanguageSelect.value = preferredVideoTitleLanguage();
  for (const button of settingsDialog.querySelectorAll('#settings-nav button[data-settings-target]')) {
    const target = settingsDialog.querySelector(button.dataset.settingsTarget);
    button.hidden = !target || target.hidden;
  }
  activateSettingsSection('appearance');
  settingsDialog.showModal();
});
$('#settings-close').addEventListener('click', () => settingsDialog.close());
function jumpToSettingsSection(selector) {
  const target = settingsDialog?.querySelector(selector);
  if (!target || target.hidden) return false;
  const pane = target.closest?.('.settings-pane[data-settings-pane]');
  if (pane) activateSettingsSection(pane.dataset.settingsPane);
  if (target.tagName === 'DETAILS') target.open = true;
  else { const panel = target.closest?.('details'); if (panel) panel.open = true; }
  target.scrollIntoView?.({behavior: globalThis.matchMedia?.('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth', block: 'start'});
  return true;
}
$('#settings-nav')?.addEventListener('click', event => {
  const button = event.target?.closest?.('button[data-settings-target]');
  if (!button) return;
  if (button.dataset.settingsSection) activateSettingsSection(button.dataset.settingsSection);
  jumpToSettingsSection(button.dataset.settingsTarget);
});
settingsDialog?.addEventListener('inntake-settings-section', event => {
  if (typeof event.detail === 'string') activateSettingsSection(event.detail);
});

const backupDownload = $('#backup-download');
const backupRestore = $('#backup-restore');
const backupStatus = $('#backup-status');

if (browserLocalViewer && !(globalThis.inntakeViewerCapabilities?.readOnly === true)) {
  let exportingBackup = false;
  backupDownload.addEventListener('click', async event => {
    event.preventDefault();
    if (exportingBackup) return;
    exportingBackup = true;
    backupStatus.textContent = 'Preparing ZIP backup…';
    try {
      const response = await libraryFetch('/api/backup.zip');
      if (!response.ok) {
        const error = await response.json().catch(() => null);
        throw new Error(error?.error || 'Could not export this library.');
      }
      const url = URL.createObjectURL(await response.blob());
      const link = element('a');
      link.href = url;
      link.download = 'inntake-library-' + new Date().toISOString().slice(0, 10) + '.zip';
      document.body.append(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 30000);
      backupStatus.textContent = 'ZIP download started.';
    } catch (error) { backupStatus.textContent = error.message; }
    finally { exportingBackup = false; }
  });
}

backupRestore.addEventListener('change', async () => {
  const file = backupRestore.files[0];
  if (!file) return;
  const type = /\.json$/i.test(file.name) || file.type === 'application/json' ? 'application/json' : 'application/zip';
  backupRestore.disabled = true;
  backupStatus.textContent = 'Importing backup…';
  try {
    const response = await libraryFetch('/api/restore', {
      method: 'POST', headers: {'Content-Type': type}, body: file
    });
    const result = await response.json().catch(() => null);
    if (!response.ok || !Number.isSafeInteger(result?.added)) throw new Error(result?.error || 'Could not import this backup.');
    await loadCatalog(true);
    backupStatus.textContent = result.added ? `Imported ${result.added} ${result.added === 1 ? 'item' : 'items'}.` : 'No new items to import.';
  } catch (error) { backupStatus.textContent = error.message; }
  finally {
    backupRestore.disabled = false;
    backupRestore.value = '';
  }
});

function enableBackdropDismiss(dialog, canClose = () => true) {
  if ('closedBy' in dialog) return;
  // Older browsers retarget backdrop events to the dialog, just like clicks on its padding.
  const onBackdrop = event => {
    if (event.target !== dialog) return false;
    const {left, right, top, bottom} = dialog.getBoundingClientRect();
    return event.clientX < left || event.clientX > right || event.clientY < top || event.clientY > bottom;
  };
  let pressedOutside = false;
  dialog.addEventListener('pointerdown', event => {
    pressedOutside = event.isPrimary && event.button === 0 && onBackdrop(event);
  });
  for (const type of ['pointercancel', 'close']) {
    dialog.addEventListener(type, () => { pressedOutside = false; });
  }
  dialog.addEventListener('click', event => {
    if (pressedOutside && onBackdrop(event) && canClose()) dialog.close();
    pressedOutside = false;
  });
}
enableBackdropDismiss(settingsDialog);

const macSync = $('#mac-sync');
if (macSync && !(globalThis.inntakeViewerCapabilities?.readOnly === true)) {
  async function refreshMacSync() {
    try {
      const response = await libraryFetch('/api/workspace-sync');
      if (!response.ok) { macSync.hidden = true; return; }
      const {remote, connected, status, conflict} = await response.json();
      const states = {conflict, waiting: 'Changes saved locally. Sync will retry.', syncing: 'Syncing…'};
      $('#mac-sync-status').textContent = connected ? (states[status] || 'Automatic sync is on.') : '';
      macSync.hidden = !remote;
      if (serverCapabilities?.accessServer) macSync.querySelector('summary').textContent = 'Existing GitHub sync';
      if (remote) $('#mac-sync-repo').textContent = new URL(remote).pathname.slice(1).replace(/\.git$/, '') + ' · inntake-library';
    } catch { macSync.hidden = true; }
  }
  $('#settings-open').addEventListener('click', refreshMacSync);
  let appBound = false;
  window.addEventListener('inntake-sync-state', () => {
    const bound = Boolean(canonicalConnectController?.getStatus()?.binding?.bound);
    if (bound === appBound) return;
    appBound = bound;
    if (settingsDialog.open) refreshMacSync();
  });
  $('#mac-sync-now').addEventListener('click', async event => {
    const button = event.currentTarget;
    const status = $('#mac-sync-status');
    button.disabled = true;
    status.textContent = 'Syncing…';
    try {
      const response = await libraryFetch('/api/workspace-sync', {
        method: 'POST', headers: {'Content-Type': 'application/json'}, body: '{}'
      });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error || 'Sync failed. Try again.');
      status.textContent = 'Up to date.';
      await loadCatalog(true);
    } catch (error) { status.textContent = error.message; }
    finally { button.disabled = false; }
  });
}

const playlistLinkDialog = $('#link-playlist-dialog');
const playlistLinkForm = $('#link-playlist-form');
let playlistLinkCollection = '';

async function requestPlaylistChange(action, playlist, collection) {
  if ((globalThis.inntakeViewerCapabilities?.readOnly === true)) return;
  const response = await libraryFetch('/api/youtube-playlist', {
    method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify({action, playlist, collection})
  });
  const result = await response.json().catch(() => null);
  if (!response.ok || !result || typeof result.changed !== 'number') {
    throw new Error(result?.error || 'Could not finish the playlist request. Try again.');
  }
  return result;
}

function playlistVideoCount(count) { return `${count} ${count === 1 ? 'video' : 'videos'}`; }
function playlistPendingMessage(result) { return navigator.onLine === false ? 'Will resume when online.' : result?.retryAt > Date.now() ? 'Playlist paused. Will retry later.' : 'Importing playlist…'; }
function playlistImportMessage(result, collection) {
  if (result.queued) return playlistPendingMessage(result);
  if (result.changed) return `Added ${playlistVideoCount(result.changed)}${collection ? ` to ${collection}` : ''}.`;
  return result.total ? 'These videos are already saved here.' : 'This playlist has no available videos to import.';
}

function renderLinkedPlaylists(collection) {
  const list = $('#linked-playlists');
  const items = linkedPlaylists.filter(link => link.collection === collection);
  const key = JSON.stringify([collection, items, navigator.onLine]);
  if (list._playlistsKey === key) return;
  list._playlistsKey = key;
  list.replaceChildren();
  list.hidden = !items.length;
  for (const link of items) {
    const row = element('li');
    row.dataset.playlistKey = JSON.stringify([link.id, link.collection]);
    const menu = element('details', 'collection-menu playlist-menu');
    const summary = element('summary');
    const savedCount = `${link.count} saved ${link.count === 1 ? 'video' : 'videos'}`;
    summary.setAttribute('aria-label', `${link.title}, ${savedCount}`);
    summary.title = `${link.title} · ${savedCount}`;
    const pendingLabel = link.phase === 'paused' ? (navigator.onLine === false ? 'Offline' : 'Paused') :
      link.completed ? `${link.completed}/${link.total ?? '…'}` : 'Importing';
    summary.append(element('span', 'playlist-name', link.title), element('span', 'playlist-size', link.error ? 'Retry' : link.queued ? pendingLabel : `${link.count} saved`));
    const options = element('div', 'collection-menu-options');
    const original = sourceLink({url: 'https://www.youtube.com/playlist?list=' + link.id}, link.title);
    original.setAttribute('aria-label', `Open ${link.title} on YouTube`);
    options.append(original);
    const refresh = element('button', '', link.error ? 'Retry' : 'Refresh');
    const unlink = element('button', '', link.queued && !link.video_ids ? 'Cancel' : 'Unlink');
    if (link.error) options.append(element('p', 'hint', link.error));
    for (const [button, action] of [[refresh, link.request || 'refresh'], [unlink, 'unlink']]) {
      if (button === refresh && link.queued && !link.error) button.disabled = true;
      button.setAttribute('aria-label', `${button.textContent} ${link.title}`);
      button.addEventListener('click', async () => {
        menu.open = false;
        refresh.disabled = unlink.disabled = true;
        actionStatus(action === 'unlink' ? 'Unlinking playlist…' : 'Checking playlist…');
        try {
          const result = await requestPlaylistChange(action, link.id, collection);
          await loadCatalog(true);
          successStatus(result.queued ? playlistPendingMessage(result) : action === 'unlink' ? 'Playlist unlinked. Videos kept.' : result.changed ? `Added ${playlistVideoCount(result.changed)}.` : 'Playlist is up to date.');
        } catch (error) { actionStatus(error.message); }
        finally { refresh.disabled = unlink.disabled = false; }
      });
    }
    options.append(refresh, unlink);
    attachMenu(menu, summary, options);
    row.append(menu);
    list.append(row);
  }
}

function openPlaylistLink(collection) {
  if ((globalThis.inntakeViewerCapabilities?.readOnly === true)) return;
  playlistLinkCollection = collection;
  playlistLinkForm.reset();
  playlistLinkForm.querySelector('[role="status"]').hidden = true;
  playlistLinkDialog.showModal();
}

const playlistLinkSubmit = playlistLinkForm.querySelector('[type="submit"]');
$('#link-playlist-close').addEventListener('click', () => { if (!playlistLinkSubmit.disabled) playlistLinkDialog.close(); });
playlistLinkDialog.addEventListener('cancel', event => { if (playlistLinkSubmit.disabled) event.preventDefault(); });
playlistLinkForm.addEventListener('submit', async event => {
  event.preventDefault();
  if (playlistLinkSubmit.disabled) return;
  const input = playlistLinkForm.elements.playlist;
  const status = playlistLinkForm.querySelector('[role="status"]');
  const collection = playlistLinkCollection;
  playlistLinkSubmit.disabled = input.readOnly = true;
  status.textContent = 'Linking playlist…'; status.hidden = false;
  try {
    const result = await requestPlaylistChange('link', input.value.trim(), collection);
    await loadCatalog(true);
    playlistLinkDialog.close();
    chooseCollection(collection);
    successStatus(result.queued ? playlistPendingMessage(result) : `Playlist linked · ${playlistVideoCount(result.total)}.`);
  } catch (error) { status.textContent = error.message; }
  finally { playlistLinkSubmit.disabled = input.readOnly = false; }
});

window.addEventListener('inntake-playlist-progress', event => {
  const detail = event.detail;
  if (detail?.phase === 'unavailable') {
    actionStatus(detail.message || 'Playlist imports are paused. Your library is still available.');
    return;
  }
  if (!detail || typeof detail.id !== 'string' || typeof detail.collection !== 'string') return;
  const key = JSON.stringify([detail.id, detail.collection]);
  const row = Array.from($('#linked-playlists').children).find(node => node.dataset.playlistKey === key);
  const count = row?.querySelector('.playlist-size');
  if (count && Number.isInteger(detail.completed)) count.textContent = `${detail.completed}/${detail.total ?? '…'}`;
  if (detail.phase === 'reading') actionStatus(`Reading playlist · ${detail.completed || 0}${detail.total === null || detail.total === undefined ? '' : '/' + detail.total}`);
  if (detail.phase === 'saving') actionStatus(`Adding ${playlistVideoCount(detail.total || 0)}…`);
  if (detail.phase === 'paused') { actionStatus(detail.reason === 'offline' ? 'Playlist paused · offline.' : 'Playlist paused. Resume when ready.'); void loadCatalog(true); }
  if (detail.phase === 'error') { actionStatus(detail.message || 'Could not read this playlist. Retry on this device.'); void loadCatalog(true); }
  if (detail.phase === 'cancelled') { actionStatus(detail.message || 'Playlist import cancelled.'); void loadCatalog(true); }
  if (detail.phase === 'complete') {
    const result = detail.result || {};
    const unavailable = result.unavailableCount ? ` ${result.unavailableCount} unavailable skipped.` : '';
    const message = detail.action === 'import' ? playlistImportMessage(result, detail.collection) :
      result.availableCount === 0 ? 'No available videos to add.' :
      detail.action === 'link' ? `Playlist linked · ${playlistVideoCount(result.total)}.` :
      result.changed ? `Added ${playlistVideoCount(result.changed)}.` : 'Playlist is up to date.';
    successStatus(message + unavailable);
    void loadCatalog(true);
  }
});

$('#copy-draft').addEventListener('click', async () => {
  if (!editing) return;
  const data = drafts.get(editing.id) || itemData(editing);
  const text = [editing.title, ...Object.entries(data).filter(([key]) => key !== 'revision').map(([key, value]) => `${key}: ${value}`)].join('\n\n');
  try { await navigator.clipboard.writeText(text); $('#save-status').textContent = 'Draft copied'; }
  catch { $('#save-status').textContent = 'Clipboard unavailable. Select and copy the fields manually.'; }
});
$('#reload-entry').addEventListener('click', async () => {
  if (!editing || saving) return;
  if (drafts.has(editing.id) && !window.confirm('Discard this unsaved draft and load the latest saved entry? Use Copy draft first if you want to merge it.')) return;
  const id = editing.id;
  // Fetch successfully before discarding the draft.
  try {
    const response = await libraryFetch('/api/catalog', { cache: 'no-store' });
    if (!response.ok) throw new Error('Could not load the latest entry. Your draft is still here.');
    const catalog = await response.json();
    const source = catalog.sources.find(value => value.id === id);
    if (!source) throw new Error('The entry is unavailable. Your draft is still here.');
    drafts.delete(id);
    persistDrafts();
    annotations = catalog.items;
    replaceSources(catalog.sources);
    collectionParents = catalog.collectionParents || {};
    pinnedCollections = catalog.pinnedCollections || [];
    collectionAppearance = catalog.collectionAppearance || {};
    collectionOrder = catalog.collectionOrder || [];
    linkedPlaylists = catalog.youtubePlaylists || [];
    collectionIcons = catalog.collectionIcons || {};
    collectionIconRevision = catalog.collectionIconsRevision ?? null;
    catalogVersion = catalog.version;
    await openEditor(source);
    updateFilters();
    render();
  } catch (error) { editorSaveState(error.message, true); }
});
let initialStyle;
try { initialStyle = localStorage.getItem(styleKey); } catch {}
selectLibraryStyle(initialStyle);
loadIconLibrary();
loadCatalog();
if (browserLocalViewer && !(globalThis.inntakeViewerCapabilities?.readOnly === true)) {
  let refreshTimer;
  function queueLocalRefresh() {
    clearTimeout(refreshTimer);
    refreshTimer = setTimeout(async () => {
      if (await loadCatalog() === false) queueLocalRefresh();
    }, 250);
  }
  window.addEventListener('storage', event => {
    if (event.key === null || event.key === 'inntake-local-library-v1') queueLocalRefresh();
  });
  window.addEventListener('inntake-metadata-saved', queueLocalRefresh);
} else if (!(globalThis.inntakeViewerCapabilities?.readOnly === true)) {
  setInterval(() => { if (!document.hidden) loadCatalog(); }, 3500);
  ensureServerCapabilities().then(caps => {
    if (!caps.accessServer) return;
    import('./github-connect.js').then(mod => mod.initCanonicalGitHubConnect({
      onSyncImported: () => loadCatalog(true),
      getCsrfToken: () => serverCapabilities?.csrfToken || null,
      setCsrfToken: token => { if (serverCapabilities && token) serverCapabilities.csrfToken = token; },
    })).then(ctrl => { canonicalConnectController = ctrl; maybeResumePendingShare(); }).catch(() => {});
  });
}
$('#share-dialog-close')?.addEventListener('click', () => $('#share-dialog')?.close());

async function openShareDialog(collectionName) {
  if ((globalThis.inntakeViewerCapabilities?.readOnly === true)) return;
  if (browserLocalViewer && window.__inntakeOpenPublication) return window.__inntakeOpenPublication(collectionName);
  if (!browserSharingAvailable) { actionStatus('Collection sharing is not available on this connection.'); return; }
  const mod = await loadShareModule();
  const client = mod.createShareClient({
    getOwnerCsrfToken: () => serverCapabilities?.csrfToken || null,
    setOwnerCsrfToken: token => { if (serverCapabilities && token) serverCapabilities.csrfToken = token; },
  });
  await mod.openShareModal({
    collectionName,
    collectionId: collectionIds[collectionName] || null,
    shareClient: client,
    isBrowserLocal: browserLocalViewer,
    syncBoundWorkspace: browserLocalViewer
      ? () => window.__inntakeSyncBoundWorkspace?.()
      : async () => {
          try { await client.syncShareWorkspace({direction: 'both'}); }
          catch (err) {
            if (err.status === 409) throw err;
            if (err.status && err.status !== 404) throw err;
          }
          await loadCatalog(true);
        },
    onNeedConnect: async ({collectionName: colName, collectionId: colId}) => {
      const shareRef = colId || colName;
      mod.savePendingShareIntent({collectionName: colName, collectionId: colId});
      try { await client.updateOnboarding({shareCollectionId: shareRef}); } catch {}
      try {
        const u = new URL(location.href);
        u.searchParams.set('shareCollectionId', shareRef);
        history.replaceState(null, '', u.pathname + u.search + u.hash);
      } catch {}
      window.dispatchEvent(new Event('inntake-connection-changed'));
      canonicalConnectController?.refresh?.().catch(() => {});
      const settings = $('#settings-dialog');
      if (settings && !settings.open) settings.showModal();
      const panel = $(browserLocalViewer ? '#github-sync-panel' : '#github-connect-panel');
      if (panel) {
        panel.hidden = false;
        panel.open = true;
        activateSettingsSection('sync');
        panel.scrollIntoView?.({block: 'nearest'});
      }
    },
    onOpenSettings: () => {
      const settings = $('#settings-dialog');
      if (settings && !settings.open) settings.showModal();
    },
  });
}

let resumingShare = false;
async function maybeResumePendingShare() {
  if ((globalThis.inntakeViewerCapabilities?.readOnly === true)) return;
  if (!browserSharingAvailable) return;
  if (resumingShare) return;
  const mod = await loadShareModule().catch(() => null);
  const pending = mod?.readPendingShareIntent();
  if (!pending) return;
  resumingShare = true;
  try {
    const client = mod.createShareClient({
      getOwnerCsrfToken: () => serverCapabilities?.csrfToken || null,
      setOwnerCsrfToken: token => { if (serverCapabilities && token) serverCapabilities.csrfToken = token; },
    });
    const health = await client.probeHealth();
    if (!health.available) return;
    const status = await client.getOwnerStatus();
    if (status?.binding?.bound && status?.binding?.verified) {
      mod.clearPendingShareIntent();
      try {
        const u = new URL(location.href);
        if (u.searchParams.has('shareCollectionId')) {
          u.searchParams.delete('shareCollectionId');
          history.replaceState(null, '', u.pathname + u.search + u.hash);
        }
      } catch {}
      const settings = $('#settings-dialog');
      if (settings?.open) settings.close();
      await openShareDialog(pending.collectionName);
    }
  } catch {}
  finally { resumingShare = false; }
}

window.addEventListener('inntake-connection-changed', () => { maybeResumePendingShare(); });
window.addEventListener('inntake-mounts-changed', () => { renderSharedRepositories(currentSharedRepositories); });
window.addEventListener('inntake-library-imported', () => { loadCatalog(true); maybeResumePendingShare(); });
window.addEventListener('inntake-sync-state', event => {
  if (event.detail === 'synced' || event.detail === 'pending') maybeResumePendingShare();
});
window.addEventListener('focus', () => loadCatalog());

// Dispose plaintext and playback before BFCache/history can retain the page view.
if ((globalThis.inntakeViewerCapabilities?.readOnly === true)) window.inntakeDisposeReadOnlyViewer = () => {
  clearPlayer(); sources = []; annotations = {}; drafts.clear(); editing = null;
  cards.replaceChildren(); rows.replaceChildren(); fields.body.value = '';
  $('#entry-overview').replaceChildren(); $('#entry-media').replaceChildren();
  editor.hidden = true;
};
