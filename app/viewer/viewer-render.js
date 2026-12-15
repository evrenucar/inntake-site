import {entryLinkInfo} from '../items/entry-links.js';
import {entryImages, renderEntryGallery, followEntryImageAspect, fitVideoThumbnail, imageMarker, readEditorImageBlob,
  cropImageBlob, bindImageCopy, isProviderPreview, previewPixels} from '../items/entry-images.js';
import {cardPreviewText, entryPlainText} from '../items/entry-presentation.js';
import {entryReference, resolveEntryReference} from '../items/entry-reference.js';
import {videoStart, timeLabel} from './viewer-player.js';
import {collectionVideos, createCollectionPlayer} from './collection-player.js';

function httpUrl(value) {
  if (!value) return null;
  try {
    const url = new URL(value);
    return ['https:', 'http:'].includes(url.protocol) ? url : null;
  } catch { return null; }
}

const defaultEntryProjectionCache = new WeakMap();

// Use the original saved address, including video timestamps and fragments.
// The list of secondary source URLs can include an image's attribution.
export function cardCopyTarget(source) {
  const declared = [source.url, ...(source.sourceType === 'image' ? [] : source.urls || [])];
  const link = declared.find(value => typeof value === 'string' && !/[\r\n]/.test(value.trim()) && httpUrl(value));
  if (link) return {kind:'link', url:link.trim()};
  if (source.images?.length) return {kind:'image', image:source.images[0]};
  const bare = String(source.title || '').trim();
  if (/^https?:\/\/\S+$/i.test(bare) && httpUrl(bare)) return {kind:'link', url:bare};
  // A pasted link can also be the entire note in a legacy text capture.
  // Do not turn links mentioned in a longer piece of writing into its target.
  if (/https?:\/\//i.test(source.fullText)) {
    const body = source.fullText.split(/^##\s+(?:sources?(?: and provenance)?|provenance)\s*$/im, 1)[0]
      .replace(/^\s*#[ \t]+[^\n]*\n/, '').replace(/^##[ \t]+User notes\s*$/im, '').trim();
    const only = /^<?(https?:\/\/[^\s<>]+)>?$/i.exec(body)?.[1];
    if (only && httpUrl(only)) return {kind:'link', url:only};
  }
  return {kind:'text'};
}

export function hasCardExternalTarget(source, {browserLocalViewer = false, localPath} = {}) {
  return Boolean(
    httpUrl(source.url)
    || (!browserLocalViewer && localPath?.(source.path))
    || (typeof source.path === 'string' && source.path.startsWith('sources/'))
  );
}

// Cache only scalar inputs consumed by projectEntry; catalog reconciliation
// reuses source identities and draft records can be mutated in place.
export function entryProjection(source, {itemData, drafts, cache = defaultEntryProjectionCache} = {}) {
  const saved = itemData ? itemData(source) : {body: source.fullText || '', revision: null};
  const draft = drafts?.get(source.id);
  const cached = cache.get(source);
  if (cached && cached.title === source.title && cached.url === source.url && cached.fullText === source.fullText
      && cached.savedBody === saved.body && cached.savedRevision === saved.revision
      && cached.hasDraft === Boolean(draft) && cached.draftBody === draft?.body && cached.draftRevision === draft?.revision) {
    return cached.value;
  }
  const value = globalThis.inntakeEntryText.projectEntry(source, saved, draft);
  cache.set(source, {
    title: source.title, url: source.url, fullText: source.fullText,
    savedBody: saved.body, savedRevision: saved.revision,
    hasDraft: Boolean(draft), draftBody: draft?.body, draftRevision: draft?.revision, value,
  });
  return value;
}

export function entryTableNotes(source, deps) {
  const projected = entryProjection(source, deps);
  const visible = value => String(value || '').replace(/<!--\s*inntake:images\s*-->/g, '').replace(/!\[[^\]\r\n]{0,200}\]\([^\r\n)]{0,1000}\)/g, '').trim();
  const original = (source.userNotes || []).map(note => visible(note.text)).join('\n');
  return [...new Set([original, visible(projected.excerpt), visible(projected.notes)].filter(Boolean))].join('\n\n');
}

export function sourceSearchText(source, item = {}, cache = null) {
  const cached = cache?.get(source.id);
  if (cached && cached.revision === item.revision && cached.title === source.title && cached.url === source.url
      && cached.fullText === source.fullText && cached.notes === item.notes && cached.collection === item.collection) {
    return cached.text;
  }
  // An opaque UUID can contain a date, number or short word by accident.
  // Full and compact IDs are resolved separately. Keep descriptive legacy IDs.
  const text = [
    entryReference(source) ? '' : source.id, source.title, source.summary, source.linkPreview?.title, source.linkPreview?.description,
    source.url, ...source.tags || [], ...(source.userNotes || []).map(note => note.text),
    item.notes, item.collection, item.strengths, item.limitations, source.fullText, ...source.urls || [],
  ].join(' ').toLowerCase();
  cache?.set(source.id, {
    revision: item.revision, title: source.title, url: source.url,
    fullText: source.fullText, notes: item.notes, collection: item.collection, text,
  });
  return text;
}

// Offscreen does not imply idle. Keep a card's actual DOM while any of its
// controls, a selection, the editor, a gesture or a pending save depends on it.
export function canDeferCard(card, {state, videoPlayer, pendingArchives, pendingImpacts, refreshingVideoTitles}) {
  const id = card.dataset.sourceId;
  if (card === videoPlayer.activeVideo?.card || state.editing?.id === id || state.draggingItem === id ||
      state.itemMutationInFlight?.id === id || pendingArchives.has(id) || pendingImpacts.has(id) ||
      refreshingVideoTitles.has(id) || card.contains(card.ownerDocument.activeElement) ||
      card.matches(':active') || card.querySelector('details[open],iframe')) return false;
  const selection = card.ownerDocument.getSelection();
  return !selection || selection.isCollapsed || !selection.containsNode(card, true);
}

// Choose an actual card rather than hit-testing a point that may fall in a
// column gutter. Ignore the observer's overscan area and stale notifications.
export function jumpAnchor(entries, cards, viewportHeight) {
  let best = null, distance = Infinity;
  for (const entry of entries) {
    const {target, isIntersecting, boundingClientRect: rect} = entry;
    if (!isIntersecting || !target.dataset.deferred || target.parentNode !== cards ||
        rect.bottom <= 0 || rect.top >= viewportHeight) continue;
    const offset = Math.abs((rect.top + rect.bottom - viewportHeight) / 2);
    if (offset < distance || offset === distance && rect.left < best.boundingClientRect.left) {
      best = entry;
      distance = offset;
    }
  }
  return best;
}

export function createViewerRenderer({
  $,
  element,
  cards,
  rows,
  search,
  count,
  empty,
  categories,
  impactColors,
  titleOrder,
  storage,
  state,
  drafts,
  pendingArchives,
  pendingImpacts,
  searchTextCache,
  cardLayoutObserver,
  lazyPreviewObserver,
  isReadOnly = () => globalThis.inntakeViewerCapabilities?.readOnly === true,
  browserLocalViewer = false,
  nativeFetch,
  libraryFetch,
  loadCatalog,
  replaceSources,
  itemData,
  matchesArchive,
  itemCollections,
  sortedCollections,
  collectionPath,
  inCollection,
  collectionCount,
  invalidateCollectionIndexes,
  collectionMetaSignature,
  collectionIconNode,
  localPath,
  resolvedLocalPath,
  setSavedImage,
  webLink,
  youtubeVideoId,
  actionStatus,
  successStatus,
  membershipInView,
  changeItem,
  openMoveDialog,
  openEditor,
  saveDraft,
  editorSaveState,
  openImageViewer,
  videoPlayer,
  attachMenu,
  setupCardDrag,
  cancelCurrentDrag,
  chooseCollection,
  drawTreeContext,
  renderCollectionTrash,
  renderCollectionsOverview,
  syncPlaylistBadge,
  openCapture,
  openSettingsAt,
  preferredVideoTitleLanguage,
  document: doc = globalThis.document,
  window: win = globalThis.window,
  location: loc = globalThis.location,
  navigator: nav = globalThis.navigator,
} = {}) {
  const query = $ || (selector => doc?.querySelector?.(selector) || null);
  const entryProjectionCache = new WeakMap();
  const refreshingVideoTitles = new Set();
  const cleanups = [];
  const listen = (target, type, fn, opts) => {
    if (!target?.addEventListener) return;
    target.addEventListener(type, fn, opts);
    cleanups.push(() => target.removeEventListener?.(type, fn, opts));
  };

  let collectionSelectionLoaded = false;
  let visibleSyncProgress = null;
  let requestedCollection = isReadOnly() ? win?.inntakeReadOnlyRootName
    : browserLocalViewer && new URLSearchParams(loc?.search || '').get('library')
      ? new URLSearchParams(loc?.search || '').get('collection')
      : null;

  function updateFilters() {
    const nav = query('#categories');
    if (nav && !nav.childElementCount) {
      for (const [key, label] of [['', 'All'], ...categories]) {
        const button = element('button');
        button.append(element('span', '', label), element('span', 'category-count'));
        button.dataset.category = key;
        if (key) button.prepend(dot(key));
        button.setAttribute('aria-pressed', String(key === state.activeCategory));
        button.addEventListener('click', () => { state.activeCategory = key; render(); });
        nav.append(button);
      }
    }
    const select = query('#collection-filter');
    if (!select) return;
    let previous = select.value;
    if (state.libraryId && !collectionSelectionLoaded) {
      collectionSelectionLoaded = true;
      try { previous = storage.getItem(`personal-library-collection-${state.libraryId}`) ?? previous; } catch {}
    }
    const collections = sortedCollections();
    if (requestedCollection && collections.includes(requestedCollection)) { previous = requestedCollection; requestedCollection = null; }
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
    drawTreeContext();
  }

  function showTrash(show, returnMode) {
    const archive = query('#archive-filter'), selected = query('#collection-filter'), core = query('#core-only');
    if (show) {
      state.trashReturn = {
        collection: selected.value, search: search.value, category: state.activeCategory,
        core: core.checked, mode: archive.value === 'trash' ? 'active' : archive.value,
      };
      selected.value = ''; search.value = ''; state.activeCategory = ''; core.checked = false; archive.value = 'trash';
    } else {
      if (state.trashReturn) {
        selected.value = state.trashReturn.collection;
        search.value = state.trashReturn.search;
        state.activeCategory = state.trashReturn.category;
        core.checked = state.trashReturn.core;
      }
      archive.value = returnMode || state.trashReturn?.mode || 'active';
      state.trashReturn = null;
    }
    updateFilters(); render(); actionStatus('');
  }

  function resetBrowseFilters() {
    if (state.trashReturn) { query('#collection-filter').value = state.trashReturn.collection; state.trashReturn = null; }
    state.activeCategory = '';
    const core = query('#core-only'); if (core) core.checked = false;
    const archive = query('#archive-filter'); if (archive) archive.value = 'active';
    updateFilters(); render();
  }

  function restoreProgressText() {
    if (state.finishingRestore) return 'Opening the downloaded library…';
    const progress = visibleSyncProgress;
    return (progress ? `${progress.completed} of ${progress.total} files downloaded. ` : 'Checking for your saved library. ')
      + 'Files include notes, images and attachments. Items appear after the complete download is verified. You can keep capturing.';
  }

  function showSyncState(nextState) {
    if (isReadOnly()) return;
    const previousState = state.visibleSyncState;
    if (nextState === 'synced' && ['syncing', 'checking'].includes(previousState) && !state.sources.length) state.finishingRestore = true;
    if (nextState !== 'synced') state.finishingRestore = false;
    state.visibleSyncState = nextState;
    if (!['syncing', 'checking'].includes(nextState)) visibleSyncProgress = null;
    const indicator = query('#sync-indicator');
    if (!indicator) return;
    const labels = {
      permission: 'Reconnect folder', driveAuth: 'Reconnect Drive', attention: 'Review sync',
      local: 'On device', pending: 'Pending sync', syncing: 'Syncing…', synced: 'Synced', offline: 'Offline · on device',
      waiting: 'Will retry', conflict: 'Review sync', auth: 'Reconnect GitHub', paused: 'Sync paused', checking: 'Checking sync…',
    };
    const label = nextState === 'syncing' && visibleSyncProgress
      ? `${visibleSyncProgress.phase === 'uploading' ? 'Saving' : !state.sources.length ? 'Restoring' : 'Syncing'} ${visibleSyncProgress.completed}/${visibleSyncProgress.total} files`
      : labels[nextState];
    indicator.hidden = !label;
    indicator.dataset.state = nextState || '';
    if (indicator.textContent !== (label || '')) indicator.textContent = label || '';
    indicator.title = nextState === 'local' ? 'Saved on this device · open Backup & Sync settings' : 'Open Sync settings';
    if (browserLocalViewer && !state.sources.length && state.catalogAvailable) {
      if (previousState !== nextState) render();
      else {
        const progress = empty?.querySelector('[data-restore-progress]');
        if (progress && progress.textContent !== restoreProgressText()) progress.textContent = restoreProgressText();
      }
    }
  }

  const project = source => entryProjection(source, {itemData, drafts, cache: entryProjectionCache});
  const tableNotes = source => entryTableNotes(source, {itemData, drafts, cache: entryProjectionCache});
  const hasExternalTarget = source => hasCardExternalTarget(source, {browserLocalViewer, localPath});
  const searchTextFor = (source, item = itemData(source)) => sourceSearchText(source, item, searchTextCache);

  function compareSources(a, b, mode) {
    if (mode === 'core' && itemData(a).core !== itemData(b).core) return itemData(a).core ? -1 : 1;
    if (mode === 'updated') return (Date.parse(b.updatedAt) || 0) - (Date.parse(a.updatedAt) || 0) || titleOrder.compare(a.id, b.id);
    if (mode === 'az') return titleOrder.compare(a.title, b.title) || titleOrder.compare(a.id, b.id);
    if (mode === 'za') return titleOrder.compare(b.title, a.title) || titleOrder.compare(a.id, b.id);
    if (mode === 'category') return titleOrder.compare(itemData(a).category, itemData(b).category) || titleOrder.compare(a.title, b.title) || titleOrder.compare(a.id, b.id);
    if (mode === 'impact-high' || mode === 'impact-low') {
      const first = itemData(a).impact ?? null;
      const second = itemData(b).impact ?? null;
      if (first === null && second !== null) return 1;
      if (second === null && first !== null) return -1;
      if (first !== second) return mode === 'impact-high' ? second - first : first - second;
    }
    const order = (Date.parse(a.addedAt) || 0) - (Date.parse(b.addedAt) || 0) || titleOrder.compare(a.id, b.id);
    return mode === 'oldest' ? order : -order;
  }

  function dot(category) {
    const node = element('span', 'dot');
    node.style.backgroundColor = `var(--${categories.some(([key]) => key === category) ? category : 'reference'})`;
    node.setAttribute('aria-hidden', 'true');
    return node;
  }

  function sourceLink(source, text) {
    const url = webLink(source.url);
    // Resolve browser-local files only on user activation to avoid upfront decoding.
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
        const opened = win.open('about:blank', '_blank');
        if (opened) opened.opener = null;
        try {
          const full = await resolvedLocalPath(source.path);
          if (!full) throw Error('This file has not downloaded yet.');
          if (!/^(?:blob:|data:image\/(?:png|jpeg|gif|webp);base64,|https?:\/\/|\/files\/)/i.test(full)) {
            throw Error('Blocked unsafe attachment URL.');
          }
          link.href = full;
          if (opened) opened.location.href = full;
          else actionStatus('File ready. Tap again to open it.');
        } catch (error) { opened?.close(); actionStatus(error.message || 'Could not open this file.'); }
      });
    }
    return link;
  }

  function externalButton(source, className = '') {
    const link = sourceLink(source, '↗');
    link.className = 'external-link ' + className;
    link.setAttribute('aria-label', `Open original: ${source.title}`);
    link.title = 'Open original in a new tab';
    return link;
  }

  function copyKind(source) { return cardCopyTarget(source).kind; }

  async function resolveFullImage(path) {
    if (isProviderPreview(path)) {
      if (isReadOnly()) return null;
      let cached;
      try { cached = await win?.inntakeRemoteThumbnailUrl?.(path); } catch {}
      return cached || (nav.onLine === false ? null : path);
    }
    return resolvedLocalPath(path);
  }

  async function copyImage(attachment, image) {
    if (typeof ClipboardItem === 'undefined' || !nav.clipboard?.write) throw Error('Image clipboard unavailable');
    // Pass the promise inside the user gesture, including on iOS Safari.
    const png = (async () => {
      if (isProviderPreview(attachment.path) && image?.naturalWidth) return previewPixels(image);
      const path = await resolveFullImage(attachment.path);
      const blob = await readEditorImageBlob(path);
      return blob.type === 'image/png' ? blob : cropImageBlob(blob, {x:0, y:0, width:1, height:1});
    })();
    png.catch(() => {}); // Clipboard access may be refused before the promise is read.
    await nav.clipboard.write([new ClipboardItem({'image/png': png})]);
  }

  async function copySingleImage(attachment, image) {
    try { await copyImage(attachment,image); successStatus('Image copied.'); }
    catch { actionStatus('Could not copy this image. Check clipboard access or open the original.'); }
  }

  function contextCopyButton(source, className = '', readText, explicit) {
    const target = explicit || cardCopyTarget(source);
    const {kind} = target;
    const button = element('button', 'context-copy ' + className, '⧉');
    button.type = 'button';
    button.dataset.copyKind = kind;
    button.title = 'Copy ' + kind;
    button.setAttribute('aria-label', 'Copy ' + kind + ' for ' + source.title);
    let timer, previousLabel;
    button.addEventListener('click', async () => {
      try {
        if (kind === 'image') await copyImage(target.image);
        else if (kind === 'link') await nav.clipboard.writeText(target.url);
        else {
          const text = readText ? readText() : entryPlainText(source.fullText || itemData(source).notes, source);
          await nav.clipboard.writeText(text || source.title);
        }
        clearTimeout(timer);
        previousLabel ??= button.textContent;
        button.textContent = previousLabel.length > 2 ? 'Copied' : '✓';
        button.title = kind[0].toUpperCase() + kind.slice(1) + ' copied';
        successStatus(button.title + '.');
        timer = setTimeout(() => { button.textContent = previousLabel; button.title = 'Copy ' + kind; }, 1500);
      } catch { actionStatus('Could not copy this ' + kind + '. Check browser clipboard access and try again.'); }
    });
    return button;
  }

  function copyCardText(source) {
    const {title, body} = project(source);
    return entryPlainText(body, {...source, title});
  }

  function copyLinkButton(source) {
    const button = element('button', 'copy-link-button');
    button.type = 'button';
    button.title = 'Copy link';
    button.setAttribute('aria-label', `Copy link for ${source.title}`);
    const icon = doc.createElementNS('http://www.w3.org/2000/svg', 'svg');
    icon.setAttribute('viewBox', '0 0 24 24');
    icon.setAttribute('aria-hidden', 'true');
    const path = doc.createElementNS('http://www.w3.org/2000/svg', 'path');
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
    const target = url?.href || (pathValue ? new URL(pathValue, loc.href).href : null);
    const pendingPath = browserLocalViewer && typeof source.path === 'string' && /^(entries|sources)\//.test(source.path);
    button.disabled = !target && !pendingPath;
    button.addEventListener('click', async () => {
      try {
        if (target) await nav.clipboard.writeText(target);
        else if (typeof ClipboardItem !== 'undefined' && nav.clipboard.write) {
          const ready = resolvedLocalPath(source.path).then(value => {
            if (!value) throw Error('File unavailable');
            return new Blob([value], {type: 'text/plain'});
          });
          await nav.clipboard.write([new ClipboardItem({'text/plain': ready})]);
        } else {
          const ready = await resolvedLocalPath(source.path);
          if (!ready) throw Error('File unavailable');
          await nav.clipboard.writeText(ready);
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

  function archiveButton(source) {
    const archived = itemData(source).archived;
    const button = element('button', 'edit-button', archived ? 'Restore' : 'Archive');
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
        const response = await libraryFetch(`/api/items/${source.id}`, {
          method: 'POST',
          headers: {'Content-Type': 'application/json'},
          body: JSON.stringify({revision: itemData(source).revision, archived: !archived}),
        });
        const result = await response.json();
        if (!response.ok) throw new Error(result.error || 'Could not update this item.');
        if (result.item.archived !== !archived) throw new Error('Restart the library launcher to enable archiving, then refresh this page.');
        state.annotations[source.id] = result.item;
        if (result.source) replaceSources(state.sources.map(value => value.id === source.id ? result.source : value));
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

  function trashButton(source, menu) {
    const trashed = itemData(source).trashed;
    const button = element('button', trashed ? 'edit-button' : 'delete-action', trashed ? 'Restore' : 'Delete');
    button.addEventListener('click', () => {
      if (menu) menu.open = false;
      changeItem(source, {trashed: !trashed});
    });
    return button;
  }

  function editButton(source) {
    const button = element('button', 'edit-button', isReadOnly() ? 'Read note' : 'Edit note');
    button.addEventListener('click', () => openEditor(source));
    return button;
  }

  let impactTemplate;
  function makeImpactSelect() {
    const select = element('select', 'impact-score');
    select.title = 'Impact (0–7)';
    for (const value of [null, 0, 1, 2, 3, 4, 5, 6, 7]) {
      const option = element('option', '', value === null ? 'NA' : String(value));
      option.value = value === null ? '' : String(value);
      if (value !== null) {
        option.style.backgroundColor = impactColors[value];
        option.style.color = '#171717';
      }
      select.append(option);
    }
    return select;
  }

  function impactControl(source) {
    if (isReadOnly()) return element('span');
    const current = itemData(source).impact ?? null;
    const label = project(source).title || source.title || 'item';
    impactTemplate ??= makeImpactSelect();
    const select = impactTemplate.cloneNode(true);
    select.setAttribute('aria-label', `Impact for ${label}`);
    select.dataset.empty = String(current === null);
    select.style.backgroundColor = current === null ? '' : impactColors[current];
    select.disabled = pendingImpacts.has(source.id);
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
        const response = await libraryFetch(`/api/items/${source.id}`, {
          method: 'POST',
          headers: {'Content-Type': 'application/json'},
          body: JSON.stringify({revision: itemData(source).revision, impact}),
        });
        const result = await response.json();
        if (!response.ok) throw new Error(result.error || 'Could not save impact.');
        if (result.item.impact !== impact) throw new Error('Restart the library launcher to enable impact scores, then refresh.');
        state.annotations[source.id] = result.item;
        if (result.source) replaceSources(state.sources.map(value => value.id === source.id ? result.source : value));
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

  function appendInline(node, text, source) {
    const pattern = /\[([^\]]+)\]\(([^)]+)\)|\*\*([^*]+)\*\*|`([^`]+)`/g;
    let last = 0;
    for (const match of text.matchAll(pattern)) {
      node.append(doc.createTextNode(text.slice(last, match.index)));
      if (match[1]) {
        const target = match[2];
        const related = state.sources.find(s => target === s.id + '.md' || target === 'entries/' + s.id + '.md');
        if (related) {
          const link = element('button', 'inline-entry-link', match[1]);
          link.addEventListener('click', () => openEditor(related));
          node.append(link);
        } else {
          try {
            const url = webLink(target) || new URL(target, loc.origin + localPath(source.path));
            if (['http:', 'https:'].includes(url.protocol) && (url.origin !== loc.origin || url.pathname.startsWith('/files/'))) {
              node.append(sourceLink({url: url.href}, match[1]));
            } else node.append(doc.createTextNode(match[1]));
          } catch { node.append(doc.createTextNode(match[1])); }
        }
      } else node.append(element(match[3] ? 'strong' : 'code', '', match[3] || match[4]));
      last = match.index + match[0].length;
    }
    node.append(doc.createTextNode(text.slice(last)));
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
        const node = element('h3');
        appendInline(node, heading[2], source);
        overview.append(node);
      } else if (bullet) {
        paragraph = null;
        if (!list) { list = element('ul'); overview.append(list); }
        const node = element('li');
        appendInline(node, bullet[1], source);
        list.append(node);
      } else if (!line.trim()) paragraph = list = null;
      else {
        list = null;
        if (!paragraph) { paragraph = element('p'); overview.append(paragraph); }
        else paragraph.append(doc.createTextNode('\n'));
        appendInline(paragraph, line, source);
      }
    }
    const links = element('section', 'source-links');
    links.append(element('h3', '', 'Originals & attachments'));
    links.append(sourceLink({path: source.path}, 'Open Markdown entry ↗'));
    const copy = contextCopyButton(source, '', () => source.fullText, {kind:'text'});
    copy.textContent = 'Copy full note';
    links.append(copy);
    for (const url of source.urls || []) links.append(sourceLink({url}, url));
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
      image: path.startsWith('sources/') ? path : null,
    };
  }

  function linkPreviewImage(url) {
    const image = element('img', 'link-preview-image');
    image.alt = '';
    image.loading = 'lazy';
    image.addEventListener('error', () => { image.hidden = true; }, {once: true});
    if (url.startsWith('sources/')) setSavedImage(image, url);
    else image.src = url;
    return image;
  }

  function showOverview(source) {
    const projection = project(source);
    source = {...source, title: projection.title, fullText: projection.body};
    const overview = query('#entry-overview');
    overview.replaceChildren();
    const images = source.images || [];
    const linkPreview = genericLinkPreview(source);
    if (images.length) {
      const preview = element('div', 'image-preview');
      const open = element('button'), image = element('img');
      let selected = 0;
      image.alt = source.title;
      setSavedImage(image, images[0].path, {thumbnail: false, lazy: false});
      open.setAttribute('aria-label', `View image: ${source.title}`);
      open.append(image);
      open.addEventListener('click', () => openImageViewer(source, selected));
      const caption = element('div', 'preview-caption');
      caption.append(element('span', '', 'Click to zoom & pan'));
      const expand = element('button', '', '⛶ Fullscreen');
      expand.title = 'Open fullscreen image viewer';
      expand.setAttribute('aria-label', 'Open fullscreen image viewer');
      expand.addEventListener('click', () => openImageViewer(source, selected));
      caption.append(expand);
      preview.append(open, caption);
      overview.append(preview);
      const actions = element('div', 'panel-actions');
      let original = sourceLink(images[0], 'Open image ↗');
      const copySlot = element('span');
      function updateImageActions() {
        const copy = contextCopyButton(source, '', null, {kind:'image', image:images[selected]});
        copy.textContent = 'Copy image';
        copySlot.replaceChildren(copy);
        const next = sourceLink(images[selected], 'Open image ↗');
        original.replaceWith(next);
        original = next;
      }
      updateImageActions();
      actions.append(original, copySlot);
      overview.append(actions);
      if (images.length > 1) {
        const thumbnails = element('div', 'preview-thumbnails');
        images.forEach((attachment, index) => {
          const button = element('button'), thumb = element('img');
          thumb.alt = `Image ${index + 1}`;
          setSavedImage(thumb, attachment.path, {lazy: false});
          button.setAttribute('aria-label', `Preview image ${index + 1} of ${images.length}`);
          button.setAttribute('aria-pressed', String(index === selected));
          button.append(thumb);
          button.addEventListener('click', () => {
            selected = index;
            setSavedImage(image, attachment.path, {thumbnail: false, lazy: false});
            updateImageActions();
            for (const [i, sibling] of [...thumbnails.children].entries()) sibling.setAttribute('aria-pressed', String(i === selected));
          });
          thumbnails.append(button);
        });
        overview.append(thumbnails);
      }
    } else {
      if (linkPreview?.image) overview.append(linkPreviewImage(linkPreview.image));
      const actions = element('div', 'panel-actions');
      if (webLink(source.url)) actions.append(sourceLink(source, 'Open source ↗'));
      const copy = contextCopyButton(source);
      copy.textContent = copyKind(source) === 'link' ? 'Copy link' : 'Copy text';
      actions.append(copy);
      overview.append(actions);
    }
    const summary = projection.excerpt;
    const notes = projection.notes;
    if (summary && (!linkPreview || summary !== notes)) {
      const text = element('p', 'preview-summary');
      appendInline(text, summary.length > 550 ? summary.slice(0, 547) + '…' : summary, source);
      overview.append(text);
    }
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
    if (!images.length && notes && (linkPreview || (notes !== summary && !summary.includes(notes)))) {
      overview.append(element('div', 'preview-note', notes.length > 650 ? notes.slice(0, 647) + '…' : notes));
    }
    const fullNote = element('details', 'full-note');
    fullNote.append(element('summary', '', 'Full note & sources'));
    const content = element('div', 'full-note-body');
    renderFullNote(source, content);
    fullNote.append(content);
    overview.append(fullNote);
  }

  function activeEntryImages(source) { return entryImages(source, project(source).body); }

  // Encrypted shares have anonymous image paths. Only consider an unmanaged
  // share preview or a provider thumbnail, never a user's edited replacement.
  function isVideoThumbnail(path, managed) {
    return !path || /\/youtube-thumb\.(?:png|jpe?g|webp)$/i.test(path) || (!managed && isReadOnly());
  }
  function videoThumbnail(source, image) {
    return Boolean(youtubeVideoId(source.url)) &&
      (image.derived || isVideoThumbnail(image.path, project(source).body.includes(imageMarker)));
  }

  const playButton = query('#play-collection');
  const collectionPlayer = playButton && createCollectionPlayer({
    button:playButton, dialog:query('#collection-player'), videoPlayer, element, setSavedImage,
    lazyPreviewObserver, document:doc, window:win,
    getPreview(source) {
      const {title, body} = project(source);
      const path = activeEntryImages(source)[0]?.path;
      return {title:title || source.title || 'YouTube video', path, provider:isVideoThumbnail(path, body.includes(imageMarker))};
    },
  });

  function cardMediaKey(source) {
    return JSON.stringify([source.url, source.urls, project(source).body.includes(imageMarker), activeEntryImages(source).map(({path, title}) => [path, title])]);
  }

  function refreshCardImages(card, source) {
    if (card._skipMedia || videoPlayer.activeVideo?.card === card) return;
    const key = cardMediaKey(source);
    if (card._mediaPreviewKey === key) return;
    const previous = card.querySelector(':scope > .card-media');
    if (previous) {
      for (const image of previous.querySelectorAll('img')) lazyPreviewObserver?.unobserve(image);
      previous.remove();
    }
    card._mediaPreviewKey = key;
    const images = activeEntryImages(source), video = youtubeVideoId(source.url), managed = project(source).body.includes(imageMarker);
    const allowProvider = !managed && !isReadOnly();
    if (!images.length && (!video || !allowProvider)) {
      if (!video) return;
    }
    const media = element('div', 'card-media' + (!images.length && !allowProvider ? ' media-without-image' : ''));
    if (video) {
      if (images.length > 1) {
        media.append(renderEntryGallery(source, {images, frame:media, onOpen:()=>openEditor(source), setImage:(image,path)=>setSavedImage(image,path),
          videoThumbnail:path=>isVideoThumbnail(path, managed)}));
      } else if (images.length || allowProvider) {
        const image = element('img', 'photo video-thumbnail');
        image.alt = `YouTube video: ${project(source).title}`;
        image.referrerPolicy = 'no-referrer';
        image.draggable = false;
        setSavedImage(image, images[0]?.path || null, {entryId: source.id, fallback: allowProvider ? `https://i.ytimg.com/vi/${video}/hqdefault.jpg` : null});
        followEntryImageAspect(image, media, isVideoThumbnail(images[0]?.path, managed));
        image.addEventListener('error', () => { image.hidden = true; }, {once: true});
        media.append(image);
      }
      const start = videoStart(source.url);
      const play = element('button', 'media-play', '▶' + (start ? ' ' + timeLabel(start) : ' Play'));
      play.setAttribute('aria-label', `Play ${project(source).title}${start ? ' from ' + timeLabel(start) : ''}`);
      play.addEventListener('click', () => videoPlayer.playVideo(source, media, card));
      media.append(play);
    } else if (images.length) {
      media.append(renderEntryGallery(source, {images, frame:media, onOpen:()=>openEditor(source), setImage:(image,path)=>setSavedImage(image,path)}));
    }
    const copySource = {...source, images};
    // The entry's web target is distinct from its saved thumbnail/image file.
    const target = webLink(source.url) ? source : webLink(images[0]?.url) ? {...images[0], title: source.title} : null;
    const viewerImages = images.length ? images : video && allowProvider
      ? [{path:'https://i.ytimg.com/vi/' + video + '/hqdefault.jpg', title:source.title, derived:true}] : [];
    if (target) media.append(externalButton(target, 'media-external'));
    if (viewerImages.length) {
      const open = element('button', 'external-link media-external' + (target ? ' media-enlarge' : ''), '⛶');
      open.type = 'button';
      open.title = 'Open image viewer';
      open.setAttribute('aria-label', `Open image viewer: ${source.title}`);
      open.addEventListener('click', event => {
        event.preventDefault();
        event.stopPropagation();
        openImageViewer({...source, title:project(source).title, images:viewerImages});
      });
      media.append(open);
      // The card itself already uses touch-and-hold to initiate a drag.
      media.querySelectorAll('.entry-gallery-item,.video-thumbnail').forEach((item, index) => {
        bindImageCopy(item, () => copySingleImage(viewerImages[index],item.querySelector('img') || item), {hold:false});
      });
    }
    media.append(contextCopyButton(copySource, 'media-copy'));
    card.insertBefore(media, card.firstChild);
  }

  function refreshRowImages(row, source) {
    const images = activeEntryImages(source), managed = project(source).body.includes(imageMarker), video = youtubeVideoId(source.url);
    const key = JSON.stringify([state.cardSize, images[0]?.path, managed, video]);
    if (row._tableImagesKey === key) return;
    row._tableImagesKey = key;
    const cell = row.querySelector('.table-title'), previous = cell?.querySelector('.table-thumbnail');
    if (previous) {
      for (const image of previous.querySelectorAll('img')) lazyPreviewObserver?.unobserve(image);
      previous.remove();
    }
    if (!cell || state.cardSize === 'compact' || !images.length && (!video || managed || isReadOnly())) return;
    const button = element('button', 'table-thumbnail');
    button.type = 'button';
    button.setAttribute('aria-label', `Open ${source.title}`);
    const image = element('img');
    image.alt = '';
    image.referrerPolicy = 'no-referrer';
    if (video && isVideoThumbnail(images[0]?.path, managed)) image.addEventListener('load', () => fitVideoThumbnail(image));
    setSavedImage(image, images[0]?.path || null, {entryId: source.id, fallback: video && !managed && !isReadOnly() ? `https://i.ytimg.com/vi/${video}/hqdefault.jpg` : null});
    image.addEventListener('error', () => { button.hidden = true; }, {once: true});
    button.append(image);
    button.addEventListener('click', () => openEditor(source));
    cell.insertBefore(button, cell.firstChild);
  }

  function contentActions(source) {
    const actions = element('div', 'content-actions');
    if (youtubeVideoId(source.url) || activeEntryImages(source).length) { actions.hidden = true; return actions; }
    actions.append(contextCopyButton({...source, title: project(source).title, images: []}, 'content-copy', () => copyCardText(source)));
    if (webLink(source.url)) actions.append(externalButton(source, 'content-open'));
    return actions;
  }

  function refreshCardControls(card, source, projected) {
    const liveImages = activeEntryImages(source), video = youtubeVideoId(source.url), media = Boolean(video || liveImages.length);
    const meta = card.querySelector(':scope > .source');
    if (media) {
      card.querySelector('.card-copy')?.remove();
      meta?.querySelector('.external-link')?.remove();
    } else {
      let ext = meta?.querySelector('.external-link');
      if (meta && hasExternalTarget(source)) {
        if (!ext) { ext = externalButton({...source, title: projected.title}); meta.append(ext); }
      } else { ext?.remove(); ext = null; }
      const current = card.querySelector('.card-copy'), key = cardCopyTarget({...source, images:[]}).url || '';
      if (!current || card._textCopyKey !== key) {
        const fresh = contextCopyButton({...source, title: projected.title, images: []}, 'card-copy', () => copyCardText(source));
        if (current) current.replaceWith(fresh);
        else if (meta) { if (ext) ext.before(fresh); else meta.append(fresh); }
        else card.append(fresh);
        card._textCopyKey = key;
      } else if (current && meta && current.parentElement !== meta) {
        if (ext) ext.before(current); else meta.append(current);
      }
    }
    refreshSourceLabel(meta, source, video, liveImages);
    const actions = card.querySelector(':scope > .content-actions');
    const actionKey = JSON.stringify([cardCopyTarget(source).url, liveImages.length]);
    if (actions && card._contentActionsKey !== actionKey) {
      actions.replaceWith(contentActions(source));
      card._contentActionsKey = actionKey;
    }
  }

  function refreshSourceLabel(meta, source, video, liveImages) {
    const hasPdf = (source.attachments || []).some(att => /\.pdf$/i.test(att.path || ''));
    const sourceLabel = meta?.querySelector('.source-label');
    const label = video ? 'YouTube' : webLink(source.url)?.hostname.replace(/^www\./, '') || (liveImages.length ? 'Image' : hasPdf ? 'PDF' : 'Note');
    if (sourceLabel && sourceLabel.textContent !== label) sourceLabel.textContent = label;
    syncPlaylistBadge(meta, source, video, sourceLabel);
  }

  function cardTags(source) {
    return (source.tags || []).filter(tag => !itemCollections(source).includes(tag)).slice(0, 3);
  }

  function cardNotes(source, projected, tags) {
    const text = cardPreviewText(projected.notes, tags);
    if (source.url || source.sourceType !== 'note') return text;
    const lines = text.split('\n');
    if (lines[0]?.trim() === (projected.title || '').trim()) lines.shift();
    return lines.join('\n').trim();
  }

  function updateCardText(card, source) {
    const projected = project(source);
    const heading = card.querySelector('h2');
    const title = card.querySelector('.card-title');
    const label = projected.title || source.linkPreview?.title || '';
    if (title && title.textContent !== label) title.textContent = label;
    else if (!title && heading && heading.textContent !== label) heading.textContent = label;
    if (!heading || itemData(source).trashed) return;
    if (card.dataset.deferred) {
      const video = youtubeVideoId(source.url), images = activeEntryImages(source);
      card.dataset.deferred = video || images.length ? 'media' : 'text';
      refreshSourceLabel(card.firstElementChild, source, video, images);
    } else {
      refreshCardImages(card, source);
      refreshCardControls(card, source, projected);
    }
    let anchor = heading;
    const tags = cardTags(source);
    const summaryText = cardPreviewText(projected.excerpt, tags);
    const notesText = cardNotes(source, projected, tags);
    let summary = card.querySelector(':scope > .summary');
    if (summaryText && summaryText !== notesText) {
      summary ||= element('p', 'summary');
      if (summary.textContent !== summaryText) summary.textContent = summaryText;
      if (anchor.nextSibling !== summary) anchor.after(summary);
      anchor = summary;
    } else summary?.remove();
    let notes = card.querySelector(':scope > .attached-note');
    if (notesText) {
      notes ||= element('p', 'attached-note compact-note');
      if (notes.dataset.noteText !== notesText) {
        notes.replaceChildren(...(source.url || source.sourceType !== 'note' ? [element('span', 'note-label', 'Your notes')] : []), doc.createTextNode(notesText));
        notes.dataset.noteText = notesText;
      }
      if (anchor.nextSibling !== notes) anchor.after(notes);
    } else notes?.remove();
    if (card.dataset.deferred || card._accessibleTitle === label && card._accessibleMedia === card._mediaPreviewKey) return;
    card._accessibleTitle = label;
    card._accessibleMedia = card._mediaPreviewKey;
    const drag = card.querySelector('.drag-handle');
    if (drag) drag.setAttribute('aria-label', `Drag ${projected.title}`);
    const actions = card.querySelector('.card-actions-menu > summary');
    if (actions) actions.setAttribute('aria-label', `Actions for ${label}`);
    const play = card.querySelector('.media-play');
    if (play) { const start = videoStart(source.url); play.setAttribute('aria-label', `Play ${label}${start ? ' from ' + timeLabel(start) : ''}`); }
    const image = card.querySelector('.photo');
    if (image) image.alt = youtubeVideoId(source.url) ? `YouTube video: ${label}` : source.images?.[0]?.title || label;
    for (const copy of card.querySelectorAll('.context-copy')) {
      copy.setAttribute(
        'aria-label',
        `Copy ${copy.dataset.copyKind || copyKind(source)} for ${label}`
      );
    }
    if (youtubeVideoId(source.url) || !source.images?.length) {
      for (const link of card.querySelectorAll('a.external-link')) link.setAttribute('aria-label', `Open original: ${label}`);
    }
  }

  function updateRowText(row, source) {
    if (!itemData(source).trashed) refreshRowImages(row, source);
    const title = row.querySelector('.row-source-title');
    const label = project(source).title;
    if (title && title.textContent !== label) title.textContent = label;
    for (const [key, text] of [['Entry', tableNotes(source)]]) {
      const cell = row.querySelector(`[data-label="${key}"]`);
      if (!cell) continue;
      const value = text || '—';
      const preview = cell.querySelector('.table-entry-text');
      if (preview && preview.textContent !== value) preview.textContent = value;
      cell.toggleAttribute('data-empty', !text);
    }
  }

  function updateDraftPreview(source) {
    const latest = state.sources.find(item => item.id === source.id) || source;
    // Patch only text nodes so playing iframes, focused inputs and other cards stay put.
    const card = [...cards.children].find(node => node.dataset.sourceId === source.id);
    if (card) updateCardText(card, latest);
    const row = [...rows.children].find(node => node.dataset.sourceId === source.id);
    if (row) updateRowText(row, latest);
    if (state.editing?.id === source.id) {
      const title = query('#editor-title'), label = project(latest).title;
      if (title.textContent !== label) title.textContent = label;
    }
  }

  function searchPredicate(value) {
    const id = resolveEntryReference(value);
    if (id) return source => source.id === id;
    const words = value.toLowerCase().trim().split(/\s+/).filter(Boolean);
    return (source, item) => {
      if (!words.length) return true;
      const text = searchTextFor(source, item);
      return words.every(word => text.includes(word) || (word.length >= 8 && source.id.includes(word)));
    };
  }

  function refreshSavedPreview(source) {
    // Keep the existing browse order for text saves. Reconcile the list only
    // if this item enters/leaves a search or its structure changed.
    if (state.editing?.id !== source.id || state.collectionsOverviewOpen) return false;
    const current = state.sources.find(item => item.id === source.id);
    const container = state.view === 'table' ? rows : cards;
    const node = [...container.children].find(child => child.dataset.sourceId === source.id);
    if (!current || !node || node._renderKey !== itemRenderKey(current) ||
        (search.value && !searchPredicate(search.value)(current))) return false;
    updateDraftPreview(current);
    return true;
  }

  async function refreshSavedVideoTitle(source, button) {
    if (isReadOnly()) return;
    if (!browserLocalViewer || refreshingVideoTitles.has(source.id)) return;
    const expected = {revision: itemData(source).revision, url: source.url, previousTitle: source.title};
    refreshingVideoTitles.add(source.id);
    button.disabled = true;
    actionStatus('Retrieving video title…');
    try {
      const {fetchYouTubeMetadata} = await import('../links/link-metadata.js');
      const result = await fetchYouTubeMetadata(source.url, {fetch: nativeFetch, language: preferredVideoTitleLanguage()});
      if (result.title === expected.previousTitle) { successStatus('Video title is up to date.'); return; }
      if (!win.confirm(`Replace saved title with:\n\n${result.title}`)) { actionStatus(''); return; }
      const response = await libraryFetch(`/api/items/${source.id}/video-title`, {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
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

  function itemActionsMenu(source) {
    const menu = element('details', 'card-actions-menu');
    const more = element('summary', '', '⋯');
    more.setAttribute('aria-label', `Actions for ${source.title}`);
    const options = element('div');
    attachMenu(menu, more, options, true, () => {
      const edit = editButton(source);
      edit.className = '';
      options.append(edit);
      edit.addEventListener('click', () => { menu.open = false; });
      if (browserLocalViewer && youtubeVideoId(source.url)) {
        const refreshTitle = element('button', '', 'Refresh video title');
        refreshTitle.disabled = refreshingVideoTitles.has(source.id);
        refreshTitle.addEventListener('click', () => { menu.open = false; void refreshSavedVideoTitle(source, refreshTitle); });
        options.append(refreshTitle);
      }
      const move = element('button', '', 'Move to collection…');
      move.addEventListener('click', () => { menu.open = false; openMoveDialog(source); });
      options.append(move);
      const membership = membershipInView(source);
      if (membership) {
        const remove = element('button', '', `Remove from ${membership}`);
        remove.addEventListener('click', () => {
          menu.open = false;
          changeItem(source, {collections: itemCollections(source).filter(name => name !== membership)});
        });
        options.append(remove);
      }
      options.append(archiveButton(source), trashButton(source, menu));
    });
    return menu;
  }

  function renderCard(source, skipMedia = false, reservedHeight = 0) {
    const item = itemData(source);
    const card = element('article', 'card');
    card._cardSource = source;
    card._skipMedia = skipMedia;
    card.dataset.sourceId = source.id;
    card.dataset.keepsake = ({
      idea: 'vial', consideration: 'jar', question: 'jar', todo: 'box',
      resource: 'book', reference: 'book', bookmark: 'canister', 'project-log': 'journal',
    })[item.category] || 'journal';
    if (item.trashed) {
      card.append(element('h2', '', source.title), trashButton(source));
      return card;
    }
    const open = () => openEditor(source);
    card.addEventListener('click', event => {
      if (card.dataset.skipClick) return;
      if (!event.target.closest('button, a, select, input, textarea, iframe, summary, details')) open();
    });
    const meta = element('div', 'source');
    meta.append(element('span', 'source-label'));
    if (item.core) meta.append(element('span', 'core-badge', 'Core'));
    const heading = element('h2');
    const title = element('button', 'card-title');
    title.addEventListener('click', () => { if (!card.dataset.skipClick) open(); });
    heading.append(title);
    card.append(meta, heading);
    const tags = element('div', 'tags');
    for (const tag of cardTags(source)) {
      tags.append(element('span', 'tag', tag));
    }
    if (tags.childElementCount) card.append(tags);
    if (reservedHeight) {
      // Keep projected text in document order for Find, selection and keyboard
      // navigation. Only build controls, icons and galleries near the viewport.
      card.dataset.deferred = 'text';
      card.style.height = reservedHeight + 'px';
      card.style.gridRowEnd = 'span ' + (reservedHeight + 16);
      const names = itemCollections(source);
      const info = entryLinkInfo({collections: names}, membershipInView(source) || '');
      const linked = info.linkedCount ? '↗ ' + (info.isLinked ? info.primary : info.linkedCount) : '';
      const category = categories.find(([key]) => key === item.category)?.[1] || item.category;
      card.append(element('div', 'card-footer', [...names, linked, category].filter(Boolean).join(' ')));
    } else {
      addCardControls(card, source);
    }
    updateCardText(card, source);
    return card;
  }

  function addCardControls(card, source) {
    const item = itemData(source);
    setupCardDrag(card, source);
    if (!isReadOnly()) {
      const drag = element('button', 'drag-handle', '⠿');
      drag.title = 'Drag to a collection';
      card.firstElementChild.prepend(drag);
    }
    const actionsBox = contentActions(source);
    card._contentActionsKey = JSON.stringify([cardCopyTarget(source).url, activeEntryImages(source).length]);
    card.insertBefore(actionsBox, card.querySelector(':scope > .tags'));
    const footer = element('div', 'card-footer');
    const footerStart = element('div', 'card-footer-start');
    const collections = element('div', 'card-collections');
    for (const name of itemCollections(source)) {
      const tag = element('button', 'collection-tag');
      tag.title = `Open ${collectionPath(name).join(' / ')}`;
      tag.append(collectionIconNode(name), element('span', 'collection-tag-name', name));
      tag.addEventListener('click', () => chooseCollection(name));
      collections.append(tag);
    }
    const linkInfo = entryLinkInfo({...source, collections: itemCollections(source)}, membershipInView(source) || '');
    if (linkInfo.linkedCount) {
      const linked = element('span', 'entry-linked-badge', linkInfo.isLinked ? '↗ ' + linkInfo.primary : '↗ ' + linkInfo.linkedCount);
      linked.title = linkInfo.isLinked
        ? 'Original collection: ' + linkInfo.primary
        : 'Also linked in ' + linkInfo.linkedCount + ' collection' + (linkInfo.linkedCount === 1 ? '' : 's');
      collections.append(linked);
    }
    if (collections.childElementCount) footerStart.append(collections);
    if (item.category) {
      const categoryName = categories.find(([key]) => key === item.category)?.[1] || item.category;
      const label = element('span', 'category-label');
      label.title = categoryName;
      label.append(dot(item.category), element('span', 'category-name', categoryName));
      footerStart.append(label);
    }
    if (isReadOnly()) { footer.append(footerStart); card.append(footer); return; }
    const actions = element('span', 'item-actions');
    const menu = itemActionsMenu(source);
    actions.append(menu, impactControl(source));
    footer.append(footerStart, actions);
    card.append(footer);
  }

  function renderRow(source) {
    const item = itemData(source), row = element('tr');
    row.dataset.sourceId = source.id;
    const name = element('td', 'table-title');
    name.dataset.label = 'Name';
    if (item.trashed) {
      name.colSpan = 5;
      name.append(element('span', '', source.title), trashButton(source));
      row.append(name);
      return row;
    }
    const entry = element('div', 'table-name-content');
    const title = element('button', 'row-source-title', project(source).title);
    title.type = 'button';
    title.addEventListener('click', () => openEditor(source));
    entry.append(title);
    const host = webLink(source.url)?.hostname.replace(/^www\./, '');
    if (host) {
      const link = sourceLink(source, host);
      link.classList.add('table-source-link');
      entry.append(link);
    }
    name.append(entry);
    const notesText = tableNotes(source);
    const body = element('td', 'table-body');
    body.dataset.label = 'Entry';
    body.append(element('div', 'table-entry-text', notesText || '—'));
    if (!notesText) body.dataset.empty = '';
    const collections = element('td', 'table-collections');
    collections.dataset.label = 'Collections';
    for (const collection of itemCollections(source)) {
      const button = element('button', 'collection-tag');
      button.type = 'button';
      button.title = collectionPath(collection).join(' / ');
      button.append(collectionIconNode(collection), element('span', '', collection));
      button.addEventListener('click', () => chooseCollection(collection));
      collections.append(button);
    }
    const linkInfo = entryLinkInfo({...source, collections: itemCollections(source)}, membershipInView(source) || '');
    if (linkInfo.linkedCount) {
      const hint = element('span', 'entry-linked-badge', linkInfo.isLinked ? '↗ ' + linkInfo.primary : '↗ ' + linkInfo.linkedCount);
      hint.title = linkInfo.isLinked ? 'Original collection: ' + linkInfo.primary : 'Additional collection links';
      collections.append(hint);
    }
    if (!collections.childElementCount) collections.dataset.empty = '';
    const impact = element('td', 'table-impact');
    impact.dataset.label = 'Impact';
    const actions = element('td', 'table-actions');
    actions.dataset.label = 'Actions';
    if (!isReadOnly()) {
      impact.append(impactControl(source));
      actions.append(itemActionsMenu(source));
    }
    row.append(name, body, collections, impact, actions);
    refreshRowImages(row, source);
    return row;
  }

  function viewPreferenceKey() {
    return `personal-library-view-${state.libraryId}-${JSON.stringify(query('#collection-filter').value)}`;
  }

  function saveViewPreference() {
    if (!state.libraryId) return;
    try { storage.setItem(viewPreferenceKey(), JSON.stringify({view: state.view, size: state.cardSize})); } catch {}
  }

  function restoreViewPreference() {
    const collection = query('#collection-filter').value;
    if (!state.libraryId || state.preferenceCollection === collection) return;
    state.preferenceCollection = collection;
    state.view = 'cards';
    state.cardSize = 'medium';
    try {
      const pref = JSON.parse(storage.getItem(viewPreferenceKey()) || '{}');
      if (['cards', 'content', 'table'].includes(pref.view)) state.view = pref.view;
      if (['compact', 'medium', 'large'].includes(pref.size)) state.cardSize = pref.size;
    } catch {}
  }

  function itemRenderKey(source) {
    const item = itemData(source);
    return JSON.stringify([
      source.url, source.urls, source.path, source.sourceType,
      // Markdown offsets move with every keystroke before an image. Only the
      // image identity/order belongs here. Captions are patched by updateCardText.
      source.images?.map(image => image.path), source.attachments, source.tags, source.linkPreview?.image,
      state.view === 'table' ? state.cardSize : null,
      item.category, item.collections, item.collection, item.core, item.impact, item.archived, item.trashed,
      query('#collection-filter').value, collectionMetaSignature(),
    ]);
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

  // Keep the grid and every searchable entry in the document. Bound the more
  // expensive interactive subtrees to the viewport plus a screen of headroom.
  const interactions = {state, videoPlayer, pendingArchives, pendingImpacts, refreshingVideoTitles};
  // Match the existing intrinsic content size plus a medium card's padding.
  const estimatedHeight = 260 + 48;
  let cardWindow = null, windowRoot = null, printing = false, settleFrame = 0;
  const scrollRoot = () => doc.body.classList.contains('touch-library') ? query('.library-layout') : null;
  function releaseNode(node) {
    cardWindow?.unobserve(node);
    cardLayoutObserver.unobserve(node);
    for (const image of node.querySelectorAll('img')) lazyPreviewObserver?.unobserve(image);
  }

  function expandCard(card) {
    if (!card?.dataset.deferred) return;
    // Preserve the article and title node so focus, Find and rotation anchors survive.
    delete card.dataset.deferred;
    card.style.height = '';
    card.lastElementChild.remove();
    addCardControls(card, card._cardSource);
    updateCardText(card, card._cardSource);
    cardLayoutObserver.observe(card);
  }

  function compactCard(card) {
    const source = card._cardSource;
    if (!source || card.dataset.deferred || !canDeferCard(card, interactions)) return;
    // Match the ResizeObserver's one-pixel row spans, including the 16px gutter.
    const height = Number(card.style.gridRowEnd.split(' ')[1]) - 16;
    if (!(height > 0)) return;
    const preview = renderCard(source, false, height);
    preview._renderKey = card._renderKey;
    preview._mediaUrl = card._mediaUrl;
    preview._textProjection = card._textProjection;
    preview._textKey = card._textKey;
    releaseNode(card);
    card.replaceWith(preview);
    cardWindow.observe(preview);
  }

  function cancelSettle() {
    if (!settleFrame) return;
    win.cancelAnimationFrame(settleFrame);
    cards.style.overflowAnchor = '';
    settleFrame = 0;
  }

  function anchorJump(entries) {
    // A scrollbar jump can bring a whole screen of unknown heights into view.
    // Follow one card through measurement, never fight a new scroll or resize.
    const hit = jumpAnchor(entries, cards, win.innerHeight);
    if (!hit) return;
    const root = windowRoot || doc.scrollingElement, top = hit.boundingClientRect.top;
    let position = root.scrollTop, frames = 0;
    if (!position || position + root.clientHeight >= root.scrollHeight - 1) return;
    cancelSettle();
    cards.style.overflowAnchor = 'none';
    function settle() {
      if (!hit.target.isConnected || root.scrollTop !== position) return cancelSettle();
      const shift = hit.target.getBoundingClientRect().top - top;
      if (Math.abs(shift) > 1) {
        root.scrollTop += shift;
        position = root.scrollTop;
      }
      if (++frames < 5) settleFrame = win.requestAnimationFrame(settle);
      else cancelSettle();
    }
    settleFrame = win.requestAnimationFrame(settle);
  }

  function observeCards(enabled) {
    const root = scrollRoot();
    if (cardWindow && enabled && windowRoot === root) return;
    cardWindow?.disconnect();
    cardWindow = null;
    if (!enabled) return;
    windowRoot = root;
    cardWindow = new win.IntersectionObserver((entries, observer) => {
      if (cardWindow !== observer || cards.hidden || printing) return;
      anchorJump(entries);
      for (const {target, isIntersecting} of entries) {
        if (target.parentNode !== cards) continue;
        if (isIntersecting) expandCard(target);
        else compactCard(target);
      }
    }, {root, rootMargin: '320px 0px 900px'});
  }

  function restartWindow() {
    cancelSettle();
    if (!cardWindow) return;
    cardWindow.disconnect();
    observeCards(true);
    for (const card of cards.children) cardWindow.observe(card);
  }
  listen(win, 'resize', restartWindow);
  for (const type of ['pointerdown', 'touchstart', 'wheel', 'keydown']) {
    listen(win, type, cancelSettle, {capture: true, passive: true});
  }
  listen(win, 'pageshow', event => { if (event.persisted) restartWindow(); });
  listen(win, 'beforeprint', () => {
    printing = true;
    cancelSettle();
    if (cardWindow) for (const card of cards.children) expandCard(card);
  });
  listen(win, 'afterprint', () => { printing = false; restartWindow(); });
  listen(cards, 'focusin', event => expandCard(event.target.closest('.card')));
  listen(cards, 'pointerdown', event => expandCard(event.target.closest('.card')), true);
  listen(doc, 'keydown', event => {
    if (!cardWindow || event.key !== 'Tab') return;
    const current = doc.activeElement?.closest('.card');
    // Make adjacent controls tabbable before the browser chooses the next stop.
    expandCard(current ? (event.shiftKey ? current.previousElementSibling : current.nextElementSibling)
      : (event.shiftKey ? cards.lastElementChild : cards.firstElementChild));
  }, true);

  function reconcileItemNodes(container, visible, table = false, browseKey = null) {
    const wasWindowed = Boolean(cardWindow);
    const narrowSearch = !table && state.sources.length > 100 && visible.length >= 25 &&
      visible.length <= 100 && Boolean(search.value.trim());
    if (container === cards) {
      cancelSettle();
      cards.classList.toggle('many-cards', visible.length >= 25);
      observeCards(browserLocalViewer && !isReadOnly() && !printing &&
        (visible.length > 100 || narrowSearch) && query('#archive-filter').value !== 'trash' &&
        typeof win.IntersectionObserver === 'function');
    }
    const existing = new Map([...container.children].map(node => [node.dataset.sourceId, node]));
    const byId = new Map(visible.map(source => [source.id, source]));
    if (state.editing && browseKey !== null && container._browseKey === browseKey && visible.length === existing.size
        && [...existing].every(([id, node]) => byId.has(id) && node._renderKey === itemRenderKey(byId.get(id)))) {
      // Hold card order while writing under dynamic sorts until browse controls or editor state change.
      visible = [...existing.keys()].map(id => byId.get(id));
    }
    container._browseKey = browseKey;
    // Cover a typical first screen immediately. The observer fills taller or
    // wider screens and handles a restored scroll position anywhere in the list.
    const initialCards = narrowSearch ? (windowRoot ? 5 : 12) : (windowRoot ? 10 : 24);
    const compact = new Set();
    if (!table && cardWindow && (!wasWindowed || (existing.size <= 100 && visible.length > 100))) {
      // When clearing a narrow search, avoid laying out old controls throughout
      // the entire grid. Check focus and selections before changing any DOM.
      for (const card of existing.values()) {
        if (!card.dataset.deferred && canDeferCard(card, interactions)) compact.add(card);
      }
    }
    const next = visible.map((source, index) => {
      let node = existing.get(source.id);
      const key = itemRenderKey(source);
      const defer = !table && cardWindow && index >= initialCards && state.editing?.id !== source.id;
      let created = false;
      if (node && node === videoPlayer.activeVideo?.card && node._mediaUrl !== source.url) videoPlayer.clearPlayer();
      if (!node || defer && compact.has(node) || node !== videoPlayer.activeVideo?.card && node._renderKey !== key) {
        if (node) {
          releaseNode(node);
          node.remove();
        }
        node = table ? renderRow(source) : renderCard(source, false, defer ? estimatedHeight : 0);
        if (!table && cardWindow && !defer) node.style.gridRowEnd = 'span ' + (estimatedHeight + 16);
        created = true;
      }
      if (!table && (!cardWindow || state.editing?.id === source.id || (narrowSearch && !defer))) expandCard(node);
      if (node === videoPlayer.activeVideo?.card && node._renderKey !== key) refreshPlayingCard(node, source);
      const projected = project(source);
      const textKey = JSON.stringify([source.userNotes, source.images?.map(image => image.title), source.linkPreview?.title]);
      if (node._textProjection !== projected || node._textKey !== textKey || node._renderKey !== key) {
        if (!created) {
          if (table) updateRowText(node, source);
          else updateCardText(node, source);
        }
        node._textProjection = projected;
        node._textKey = textKey;
      }
      node._renderKey = key;
      node._mediaUrl = source.url;
      return node;
    });
    const retained = new Set(next);
    if (container === cards && videoPlayer.activeVideo) retained.add(videoPlayer.activeVideo.card);
    for (const node of [...container.children]) if (!retained.has(node)) {
      releaseNode(node);
      node.remove();
    }
    // Position other cards around an active player: moving an iframe restarts playback.
    if (!container.childElementCount && next.length > 1) {
      const frag = doc.createDocumentFragment();
      for (const node of next) frag.append(node);
      container.append(frag);
      return;
    }
    let anchor = null;
    for (const node of next.reverse()) {
      if (node !== videoPlayer.activeVideo?.card && (node.parentNode !== container || node.nextSibling !== anchor)) {
        container.insertBefore(node, anchor);
      }
      anchor = node;
    }
  }

  function updatePublicationBadge() {
    const badge = query('#publication-status');
    if (!badge) return;
    const name = query('#collection-filter').value;
    const root = !isReadOnly() && name && collectionPath(name).find(ancestor => state.publicationStates[state.collectionIds[ancestor]] === 'published');
    badge.hidden = !root;
    if (!root) { badge.replaceChildren(); return; }
    const rootId = state.collectionIds[root];
    if (badge.dataset.root === rootId && badge.childElementCount) return;
    badge.dataset.root = rootId;
    const link = element('button');
    link.type = 'button';
    link.title = 'Copy shared link';
    link.setAttribute('aria-label', 'Copy shared link for ' + root);
    const arrow = element('span', '', '↗');
    arrow.setAttribute('aria-hidden', 'true');
    link.append(arrow, element('span', '', 'Shared'));
    link.addEventListener('click', async () => { if (await win.__inntakeCopyPublicationLink?.(rootId)) successStatus('Shared link copied.'); });
    badge.replaceChildren(link);
  }

  function render() {
    invalidateCollectionIndexes();
    cancelCurrentDrag?.();
    restoreViewPreference();
    doc.body.dataset.cardSize = state.cardSize;
    doc.body.dataset.view = state.view;
    const sizeSelect = query('#card-size');
    sizeSelect.value = state.cardSize;
    sizeSelect.disabled = false;
    sizeSelect.setAttribute('aria-label', state.view === 'table' ? 'Table size' : 'Card size');
    drawTreeContext();
    globalThis.inntakeViewerCapabilities?.refreshPublicationBadge?.();
    const matchesSearch = searchPredicate(search.value);
    const collection = query('#collection-filter').value;
    const archiveFilter = query('#archive-filter').value;
    if (state.libraryId && archiveFilter !== 'trash') {
      try { storage.setItem(`personal-library-collection-${state.libraryId}`, collection); } catch {}
    }
    const scoped = state.sources.filter(source => matchesArchive(source) && (!collection || itemCollections(source).some(name => inCollection(name, collection))));
    const categoryCounts = new Map();
    for (const source of scoped) {
      const category = itemData(source).category;
      categoryCounts.set(category, (categoryCounts.get(category) || 0) + 1);
    }
    for (const button of query('#categories').querySelectorAll('button')) {
      button.setAttribute('aria-pressed', String(button.dataset.category === state.activeCategory));
      button.querySelector('.category-count').textContent = button.dataset.category ? categoryCounts.get(button.dataset.category) || 0 : scoped.length;
    }
    const filterCount = Number(Boolean(state.activeCategory)) + Number(query('#core-only').checked) + Number(archiveFilter !== 'active');
    query('#filter-summary').textContent = 'Filters' + (filterCount ? ` · ${filterCount}` : '');
    const coreOnly = query('#core-only').checked;
    const sortMode = query('#sort-by').value;
    const visible = scoped.filter(source => {
      const item = itemData(source);
      if (coreOnly && !item.core || state.activeCategory && item.category !== state.activeCategory) return false;
      return matchesSearch(source, item);
    }).sort((a,b) => compareSources(a, b, sortMode));
    if (collectionPlayer) {
      const name = !state.collectionsOverviewOpen && archiveFilter !== 'trash' && state.playlistCollections?.includes(collection)
        ? collection : '';
      collectionPlayer.update(name, name ? collectionVideos(visible, itemData) : [], state.collectionIds?.[name]);
    }
    const playingVideo = videoPlayer.activeVideo;
    if (playingVideo) {
      const current = state.sources.find(source => source.id === playingVideo.id);
      if (!current || itemData(current).trashed || current.url !== playingVideo.card._mediaUrl) videoPlayer.clearPlayer();
      else playingVideo.floating.setFloating(state.view === 'table' || !visible.some(source => source.id === playingVideo.id));
    }
    const total = scoped.length;
    count.textContent = `${visible.length}${visible.length !== total ? ` of ${total}` : ''} ${archiveFilter === 'archived' ? 'archived ' : archiveFilter === 'trash' ? 'deleted ' : ''}${total === 1 ? 'item' : 'items'}`;
    renderCollectionTrash();
    if (archiveFilter === 'trash' && state.deletedCollections.length) {
      count.textContent += ` · ${state.deletedCollections.length} ${state.deletedCollections.length === 1 ? 'collection' : 'collections'}`;
    }
    empty.hidden = visible.length > 0 || archiveFilter === 'trash' && state.deletedCollections.length > 0;
    const emptyCollection = collection && !state.sources.some(s => itemCollections(s).some(name => inCollection(name, collection)));
    const deviceEmpty = browserLocalViewer && !isReadOnly() && !state.sources.length && archiveFilter !== 'trash' && !collection;
    const restoring = state.finishingRestore || ['syncing', 'checking'].includes(state.visibleSyncState);
    const needsRestore = deviceEmpty && (state.catalogError || !state.catalogAvailable || restoring || !state.deviceSnapshotPresent && ['waiting', 'offline', 'pending', 'paused', 'auth', 'conflict'].includes(state.visibleSyncState));
    const restoreTitle = state.catalogError ? 'Could not read this device library.'
      : !state.catalogAvailable ? 'Opening this device library…'
      : state.finishingRestore ? 'Finishing restore…'
      : restoring ? 'Restoring your library…'
      : state.visibleSyncState === 'offline' ? 'Offline · library not downloaded yet.'
      : state.visibleSyncState === 'auth' ? 'Reconnect to restore your library.'
      : 'Library restore is waiting.';
    empty.replaceChildren(element('h2', '', needsRestore ? restoreTitle
      : archiveFilter === 'trash' && !total ? 'Trash is empty.' : emptyCollection ? 'This collection is ready.' : state.sources.length ? 'Nothing here matches yet.' : 'A little room for your next big idea.'));
    if (needsRestore) {
      const hint = element('p', '', state.catalogError ? 'Try reading local storage again. Your saved library and drafts have not been replaced.'
        : !state.catalogAvailable ? 'Reading local storage…'
        : restoring ? restoreProgressText()
        : 'No library is saved in this browser yet. Retry sync or restore a backup in Settings.');
      if (restoring) hint.dataset.restoreProgress = '';
      empty.append(hint);
      if (state.catalogError) {
        const retryRead = element('button', 'secondary-action', 'Retry reading library');
        retryRead.addEventListener('click', () => loadCatalog(true));
        empty.append(retryRead);
      } else if (state.catalogAvailable && !restoring) {
        if (['waiting', 'pending', 'paused'].includes(state.visibleSyncState)) {
          const retry = element('button', 'secondary-action', 'Retry sync');
          retry.addEventListener('click', () => win.dispatchEvent(new Event('inntake-sync-retry')));
          empty.append(retry);
        }
        const settings = element('button', 'secondary-action', 'Open sync settings');
        settings.addEventListener('click', () => query('#settings-open').click());
        empty.append(settings);
      }
    } else if (archiveFilter !== 'trash') {
      let hint = browserLocalViewer
        ? 'Save links, notes, images, PDFs, or YouTube playlists. Everything stays private in this browser — export a ZIP backup or turn on optional sync anytime in Settings.'
        : 'Drop a note, link, or photo in Intake. Your saved ideas and references will appear here automatically.';
      if (state.sources.length) hint = 'Try another search or change the filters.';
      if (emptyCollection) hint = browserLocalViewer ? 'Paste here or choose Add to save in this collection.' : 'Drag cards here, use Move in a card’s menu, or save something here with Intake.';
      empty.append(element('p', '', isReadOnly() ? 'There are no shared items matching this view.' : hint));
      if (browserLocalViewer && !isReadOnly() && !state.sources.length) {
        const actions = element('div', 'empty-actions');
        const addFirst = element('button', '', 'Add link, note, or file');
        addFirst.type = 'button';
        addFirst.addEventListener('click', () => openCapture());
        const backupOrSync = element('button', 'secondary-action', 'Back up or sync');
        backupOrSync.type = 'button';
        backupOrSync.addEventListener('click', () => openSettingsAt('sync'));
        actions.append(addFirst, backupOrSync);
        empty.append(actions);
      } else if (browserLocalViewer && !isReadOnly() && emptyCollection) {
        const actions = element('div', 'empty-actions');
        const addToCol = element('button', 'secondary-action', 'Add to this collection');
        addToCol.type = 'button';
        addToCol.addEventListener('click', () => openCapture({collection}));
        actions.append(addToCol);
        empty.append(actions);
      }
    }
    if (state.sources.length && (search.value || state.activeCategory || query('#core-only').checked || query('#archive-filter').value !== 'active')) {
      const reset = element('button', 'secondary-action', 'Clear search and filters');
      reset.addEventListener('click', () => { search.value = ''; resetBrowseFilters(); });
      empty.append(reset);
    }
    cards.hidden = state.collectionsOverviewOpen || (state.view === 'table' && !videoPlayer.activeVideo);
    query('#table-wrap').hidden = state.collectionsOverviewOpen || state.view !== 'table';
    if (state.collectionsOverviewOpen) {
      empty.hidden = true;
      renderCollectionsOverview();
    }
    query('#cards-view').setAttribute('aria-pressed', String(state.view === 'cards'));
    query('#table-view').setAttribute('aria-pressed', String(state.view === 'table'));
    query('#content-view').setAttribute('aria-pressed', String(state.view === 'content'));
    if (mobileView) mobileView.value = state.view;
    const browseKey = JSON.stringify([state.view, state.cardSize, search.value, state.activeCategory, collection, archiveFilter, query('#core-only').checked, query('#sort-by').value]);
    reconcileItemNodes(cards, state.view !== 'table' ? visible : [], false, browseKey);
    reconcileItemNodes(rows, state.view === 'table' ? visible : [], true, browseKey);
    videoPlayer.activeVideo?.sizePlayer();
    if (state.view !== 'table') for (const card of cards.children) {
      if (!card.dataset.deferred) cardLayoutObserver.observe(card);
      cardWindow?.observe(card);
    }
  }

  listen(search, 'input', render);
  listen(query('#collection-filter'), 'change', () => { actionStatus(''); render(); });
  listen(query('#core-only'), 'change', render);
  const sortSelect = query('#sort-by');
  listen(sortSelect, 'change', () => {
    try { storage?.setItem('personal-library-sort', sortSelect.value); } catch {}
    render();
  });
  try {
    const sort = storage?.getItem('personal-library-sort');
    if (sortSelect && ['newest', 'oldest', 'az', 'za', 'category', 'impact-high', 'impact-low', 'core', 'updated'].includes(sort)) sortSelect.value = sort;
  } catch {}
  listen(query('#archive-filter'), 'change', event => {
    const mode = event.currentTarget.value;
    if (mode === 'trash') showTrash(true);
    else if (state.trashReturn) showTrash(false, mode);
    else { updateFilters(); render(); actionStatus(''); }
  });
  listen(query('#trash-back'), 'click', () => showTrash(false));
  listen(query('#clear-filters'), 'click', resetBrowseFilters);
  const mobileView = query('#mobile-view');
  function chooseView(view) {
    if (!['cards', 'table', 'content'].includes(view)) return;
    state.view = view;
    saveViewPreference();
    render();
  }
  for (const view of ['cards', 'table', 'content']) listen(query('#' + view + '-view'), 'click', () => chooseView(view));
  listen(mobileView, 'change', () => chooseView(mobileView.value));
  listen(query('#card-size'), 'change', () => { state.cardSize = query('#card-size').value; saveViewPreference(); render(); });
  // Keep the most actionable provider status visible when GitHub is idle.
  const syncStates = new Map();
  function setSyncState(provider, value) {
    if (provider === 'github') {
      const badge = query('[data-role="github-badge"]');
      if (badge) {
        const labels = {auth:'Reconnect', conflict:'Review conflicts', attention:'Review sync', offline:'Offline', waiting:'Will retry',
          syncing:'Syncing…', checking:'Checking…', pending:'Pending', paused:'Paused', synced:'Connected'};
        badge.textContent = labels[value] || '';
        badge.hidden = !badge.textContent;
        badge.dataset.tone = value === 'synced' ? 'ok' : ['auth','conflict','attention'].includes(value) ? 'warn' : 'busy';
      }
    }
    if (value) syncStates.set(provider, value);
    else syncStates.delete(provider);
    const states = new Set(syncStates.values());
    const priority = ['conflict', 'attention', 'permission', 'auth', 'driveAuth', 'offline', 'waiting', 'syncing', 'checking', 'pending', 'paused', 'synced'];
    showSyncState(priority.find(status => states.has(status)) || syncStates.get('github') || (browserLocalViewer ? 'local' : ''));
  }
  listen(win, 'inntake-sync-state', event => setSyncState('github', event.detail));
  listen(win, 'inntake-provider-state', event => setSyncState(event.detail.provider, event.detail.state));
  if (browserLocalViewer && !isReadOnly()) showSyncState('local');
  listen(win, 'inntake-sync-progress', event => {
    const progress = event.detail;
    if (!progress || !Number.isInteger(progress.completed) || !Number.isInteger(progress.total)
        || progress.total < 1 || progress.completed < 0 || progress.completed > progress.total) return;
    visibleSyncProgress = {phase: progress.phase, completed: progress.completed, total: progress.total};
    showSyncState(['syncing', 'checking'].includes(state.visibleSyncState) ? 'syncing' : state.visibleSyncState);
  });

  function dispose() {
    cancelSettle();
    cardWindow?.disconnect();
    cardWindow = null;
    collectionPlayer?.dispose();
    refreshingVideoTitles.clear();
    for (const off of cleanups) off();
    cleanups.length = 0;
  }

  return {
    entryProjection: project,
    entryTableNotes: tableNotes,
    hasCardExternalTarget: hasExternalTarget,
    sourceSearchText: searchTextFor,
    updateFilters,
    showTrash,
    resetBrowseFilters,
    showSyncState,
    restoreProgressText,
    showOverview,
    renderFullNote,
    genericLinkPreview,
    linkPreviewImage,
    appendInline,
    externalButton,
    copyKind,
    contextCopyButton,
    copyImage,
    copySingleImage,
    resolveFullImage,
    videoThumbnail,
    copyLinkButton,
    archiveButton,
    trashButton,
    editButton,
    dot,
    sourceLink,
    impactControl,
    refreshCardControls,
    cardNotes,
    updateCardText,
    updateDraftPreview,
    refreshSavedPreview,
    updateRowText,
    activeEntryImages,
    cardMediaKey,
    refreshCardImages,
    refreshRowImages,
    contentActions,
    itemActionsMenu,
    renderCard,
    refreshSavedVideoTitle,
    renderRow,
    reconcileItemNodes,
    updatePublicationBadge,
    saveViewPreference,
    restoreViewPreference,
    render,
    dispose,
  };
}
