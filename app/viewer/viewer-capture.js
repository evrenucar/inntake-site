import {captureBatchLinks} from './capture-batch.js';
import {takeAddressRequest} from './address-route.js';
import {addressDefault, addressMode} from './address-settings.js';
import {addressCollection} from './collection-search.js';
import {readClipboardHTML, clipboardImage, validateClipboardBlocks} from '../items/entry-clipboard.js';
import {resolveLocalEntryReference, planEntryLink} from '../items/entry-links.js';
import {imageMarker, imageMarkdown, validateEditorImageBlob} from '../items/entry-images.js';
import {playlistImportMessage} from './viewer-playlists.js';

function httpUrl(value) {
  try {
    const url = new URL(value);
    return ['https:', 'http:'].includes(url.protocol) ? url : null;
  } catch { return null; }
}

export function captureLink(value) {
  const text = value.trim();
  if (text.length > 8192 || !/^https?:\/\/[^/?#]/i.test(text) || /[\s\x00-\x1f\x7f<>\\]/.test(text)) return null;
  const url = httpUrl(text);
  return url?.hostname && !url.username && !url.password ? globalThis.inntakeLinkCleanup.cleanUrl(text) : null;
}

export function isYouTubePlaylist(value) {
  const url = httpUrl(value.trim());
  return Boolean(url && /^(?:(?:www|m|music)\.)?youtube\.com$/.test(url.hostname) && /^\/playlist\/?$/.test(url.pathname));
}

export function clipboardLink(text) {
  return captureLink(text.trim().replace(/^<([^<>]+)>$/, '$1'));
}

export function transferredImages(data) {
  return Array.from(data?.files || []).filter(file => file.type.startsWith('image/'));
}

export function fileKind(file) {
  const type = String(file?.type || '').toLowerCase();
  const name = String(file?.name || '').toLowerCase();
  if (type.startsWith('image/') || /\.(png|jpe?g|gif|webp)$/i.test(name)) return 'image';
  if (type === 'application/pdf' || name.endsWith('.pdf')) return 'pdf';
  if (type === 'text/markdown' || /\.(md|markdown)$/i.test(name)) return 'markdown';
  if (type === 'text/plain' || name.endsWith('.txt')) return 'text';
  return null;
}

export function transferredCapturableFiles(data) {
  return Array.from(data?.files || []).filter(file => Boolean(fileKind(file)));
}

export function isEditableNode(node) {
  return Boolean(node && typeof node.closest === 'function' && node.closest('input,textarea,select,[contenteditable=true],[contenteditable=""],[role=textbox]'));
}

export function createCaptureController({
  $,
  element,
  search,
  sessionStorage: sessionStore,
  storage,
  state,
  isReadOnly = () => globalThis.inntakeViewerCapabilities?.readOnly === true,
  browserLocalViewer = false,
  libraryFetch,
  loadCatalog = async () => {},
  replaceSources = () => {},
  itemData = () => ({}),
  itemCollections = source => source.collections || [],
  collectionNames = () => [],
  sortedCollections = () => [],
  collectionPath = name => (name ? [name] : []),
  collectionIconNode = () => null,
  changeItem = async () => false,
  openEditor = () => {},
  updateFilters = () => {},
  render = () => {},
  actionStatus = () => {},
  successStatus = () => {},
  undoStatus = successStatus,
  requestPlaylistChange,
  preferredVideoTitleLanguage = () => 'en',
  enableBackdropDismiss,
  saveItemCapture: customSaveItemCapture = null,
  document: doc = globalThis.document,
  window: win = globalThis.window,
  navigator: nav = globalThis.navigator,
  crypto: cryptoApi = globalThis.crypto,
} = {}) {
  const query = $ || (selector => doc?.querySelector?.(selector) || null);
  const captureDialog = query('#capture-dialog');
  const captureForm = query('#capture-form');
  const captureStatus = query('#capture-status');
  const captureCollection = query('#capture-collection');
  const collectionHint = query('#capture-collection-hint');
  const captureCollectionButton = query('#capture-collection-button');
  const captureCollectionOptions = query('#capture-collection-options');
  const cleanups = [];
  const listen = (target, type, fn, opts) => {
    if (!target?.addEventListener) return;
    target.addEventListener(type, fn, opts);
    cleanups.push(() => target.removeEventListener?.(type, fn, opts));
  };

  let imageToolsPromise;
  const imageTools = () => imageToolsPromise ||= import('../items/image-tools.js');

  let pendingCapture = null;
  let pendingBatchCapture = null;
  let captureReading = false;
  let captureDestinationChanged = false;
  let captureTypeahead = '';
  let captureTypeaheadAt = 0;
  let capturePrefillSearchValue = null;
  const incomingLinks = [];
  let captureMode = '';

  function savePendingCapture(payload) {
    if (isReadOnly()) return;
    pendingCapture = payload;
    try {
      const key = `personal-library-capture-${state.libraryId}`;
      if (payload) sessionStore?.setItem(key, JSON.stringify(payload));
      else sessionStore?.removeItem(key);
    } catch {}
  }

  function showCaptureRetry() {
    if (!captureForm?.elements?.url) return;
    const playlist = !pendingCapture && isYouTubePlaylist(captureForm.elements.url.value);
    captureDialog?.toggleAttribute?.('data-playlist', playlist);
    const fieldsEl = query('#capture-fields');
    if (fieldsEl) fieldsEl.disabled = Boolean(pendingCapture);
    const detailsEl = query('#capture-details');
    if (detailsEl) detailsEl.hidden = playlist;
    const titleEl = query('#capture-title');
    if (titleEl) titleEl.textContent = captureMode === 'address' ? (playlist ? 'Import playlist' : 'Save link')
      : pendingCapture && !pendingCapture.url ? 'Save note' : 'Add item';
    const saveEl = query('#capture-save');
    if (saveEl) saveEl.textContent = pendingCapture ? 'Retry save' : playlist ? 'Import videos' : 'Save';
  }

  function updateCaptureButtons() {
    const openBtn = query('#capture-open');
    const pasteBtn = query('#capture-paste');
    if (openBtn) openBtn.disabled = !state.libraryId || state.captureSaving || captureReading;
    if (pasteBtn) pasteBtn.disabled = !state.libraryId || state.captureSaving;
  }

  function sizeCaptureDialog() {
    if (win?.visualViewport && captureDialog) {
      captureDialog.style.setProperty('--capture-viewport-height', `${win.visualViewport.height}px`);
    }
  }
  listen(win?.visualViewport, 'resize', sizeCaptureDialog);

  function savePendingBatch(batch) {
    pendingBatchCapture = batch;
    try {
      const key = `personal-library-capture-batch-${state.libraryId}`;
      if (batch) sessionStore?.setItem(key, JSON.stringify(batch));
      else sessionStore?.removeItem(key);
    } catch {}
  }

  function pastedBatch(field, text) {
    const urls = captureBatchLinks(text, captureLink);
    if (!urls) return false;
    if (field.name === 'url') field.type = 'text';
    field.value = text.replace(/\r?\n/g, ' ');
    field._captureBatch = {value: field.value, urls};
    return true;
  }

  function batchFor(field) {
    return field._captureBatch?.value === field.value ? field._captureBatch.urls : captureBatchLinks(field.value, captureLink);
  }

  async function saveBatchCapture(urls, collection, {quick = true, searchValue = null, fields = {}} = {}) {
    if (isReadOnly() || state.captureSaving) return;
    if (pendingBatchCapture && pendingBatchCapture.libraryId !== state.libraryId) pendingBatchCapture = null;
    const batch = pendingBatchCapture || {
      libraryId: state.libraryId,
      entries: urls.map(url => ({id: cryptoApi.randomUUID(), ...fields, url, collection})),
      next: 0,
      quick,
      searchValue,
    };
    savePendingBatch(batch);
    const saveEntry = customSaveItemCapture || saveItemCapture;
    while (batch.next < batch.entries.length) {
      if (!await saveEntry(batch.entries[batch.next], {quick: true, batch: true})) {
        const message = `${batch.next} of ${batch.entries.length} links saved. Input kept; retry to save the remaining links.`;
        actionStatus(message);
        if (!batch.quick && captureStatus) captureStatus.textContent = message;
        return;
      }
      batch.next++;
      savePendingBatch(batch);
    }
    savePendingBatch(null);
    if (!batch.quick) closeSavedCapture();
    if (search && search.value === batch.searchValue) search.value = '';
    render();
    successStatus(`${batch.entries.length} links saved.`);
  }

  function restorePendingCapture() {
    if (isReadOnly()) return;
    if (pendingBatchCapture && pendingBatchCapture.libraryId !== state.libraryId) pendingBatchCapture = null;
    if (!pendingBatchCapture) {
      try {
        const saved = JSON.parse(sessionStore?.getItem(`personal-library-capture-batch-${state.libraryId}`));
        if (saved?.libraryId === state.libraryId && Array.isArray(saved.entries) && saved.entries.length <= 100
            && Number.isInteger(saved.next) && saved.next >= 0 && saved.next <= saved.entries.length) {
          pendingBatchCapture = saved;
        }
      } catch {}
    }
    if (!pendingCapture) {
      try { pendingCapture = JSON.parse(sessionStore?.getItem(`personal-library-capture-${state.libraryId}`)); } catch {}
    }
  }

  listen(search, 'paste', event => {
    if (isReadOnly()) return;
    if (search.selectionStart !== 0 || search.selectionEnd !== search.value.length) return;
    const text = event.clipboardData?.getData('text/plain') || event.clipboardData?.getData('text/uri-list') || '';
    try {
      if (pastedBatch(search, text)) { event.preventDefault(); render(); return; }
    } catch (error) { event.preventDefault(); actionStatus(error.message); return; }
    const url = clipboardLink(text);
    if (!url) return;
    event.preventDefault();
    search.value = url;
    render();
  });

  function captureCollectionLabel(name) {
    return [
      collectionIconNode(name, name ? undefined : 'icon:grid'),
      element('span', 'capture-choice-name', name ? collectionPath(name).join(' / ') : 'No collection'),
    ];
  }

  function selectCaptureCollection(name) {
    if (collectionHint) collectionHint.textContent = '';
    if (captureCollection) captureCollection.value = name;
    query('#capture-collection-value')?.replaceChildren(...captureCollectionLabel(name));
    if (captureCollectionOptions) {
      for (const option of captureCollectionOptions.children) {
        option.setAttribute('aria-selected', String(option.dataset.collection === name));
      }
    }
  }

  function renderCaptureCollections(selected, suggestions = []) {
    if (!captureCollectionOptions) return;
    const names = [...new Set([...suggestions, '', ...sortedCollections()])];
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
    if (!captureCollectionOptions || captureCollectionOptions.hidden) return;
    captureCollectionOptions.hidden = true;
    captureCollectionButton?.setAttribute('aria-expanded', 'false');
    if (restoreFocus) captureCollectionButton?.focus({preventScroll: true});
  }

  function focusCaptureCollection(option) {
    if (!option || !captureCollectionOptions) return;
    option.focus({preventScroll: true});
    const list = captureCollectionOptions.getBoundingClientRect();
    const row = option.getBoundingClientRect();
    if (row.top < list.top) captureCollectionOptions.scrollTop += row.top - list.top;
    if (row.bottom > list.bottom) captureCollectionOptions.scrollTop += row.bottom - list.bottom;
  }

  function openCaptureCollectionPicker(firstMatch = false) {
    if (isReadOnly() || !captureCollectionOptions) return;
    captureTypeahead = '';
    captureCollectionOptions.hidden = false;
    captureCollectionButton?.setAttribute('aria-expanded', 'true');
    focusCaptureCollection((!firstMatch && captureCollectionOptions.querySelector('[aria-selected="true"]')) || captureCollectionOptions.firstElementChild);
  }

  listen(captureCollectionButton, 'click', () => {
    if (captureCollectionOptions?.hidden) openCaptureCollectionPicker();
    else closeCaptureCollectionPicker(true);
  });
  listen(captureCollectionButton, 'keydown', event => {
    if (!['ArrowDown', 'ArrowUp'].includes(event.key)) return;
    event.preventDefault();
    openCaptureCollectionPicker();
  });
  listen(captureCollectionOptions, 'click', event => {
    const option = event.target.closest('[role="option"]');
    if (!option) return;
    selectCaptureCollection(option.dataset.collection);
    captureDestinationChanged = true;
    closeCaptureCollectionPicker(true);
  });
  listen(captureCollectionOptions, 'keydown', event => {
    if (event.key === 'Tab' || event.key === 'Escape') {
      closeCaptureCollectionPicker(true);
      if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); }
      return;
    }
    const options = [...captureCollectionOptions.children];
    const index = options.indexOf(doc.activeElement);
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
  listen(captureDialog, 'click', event => {
    if (!query('#capture-collection-picker')?.contains(event.target)) closeCaptureCollectionPicker();
  });
  listen(captureDialog, 'close', () => {
    closeCaptureCollectionPicker();
    if (!state.captureSaving && !pendingCapture && (captureMode === 'address' || capturePrefillSearchValue !== null) && captureForm) {
      captureForm.reset();
      captureForm.elements.url.type = 'url';
      delete captureForm.elements.url._captureBatch;
      capturePrefillSearchValue = null;
      if (captureMode === 'address') {
        captureDestinationChanged = false;
        query('#capture-details').open = false;
      }
    }
    captureMode = '';
    reviewAddress();
  });

  function openCapture({message = '', url = '', note = '', batchText = '', collection = query('#collection-filter')?.value || '', searchValue = null, fromAddress = false, suggestions, hint} = {}) {
    restorePendingCapture();
    captureMode = fromAddress ? 'address' : 'manual';
    const selection = pendingCapture ? pendingCapture.collection : captureDestinationChanged && !fromAddress ? captureCollection?.value || '' : collection;
    renderCaptureCollections(selection, suggestions);
    if (collectionHint) collectionHint.textContent = hint || '';
    capturePrefillSearchValue = null;
    if (pendingCapture && captureForm) {
      for (const key of ['url', 'title', 'note', 'category']) captureForm.elements[key].value = pendingCapture[key] || '';
      const details = query('#capture-details');
      if (details) details.open = Boolean(pendingCapture.title || pendingCapture.category);
    } else if (batchText && captureForm) {
      captureForm.reset();
      try { pastedBatch(captureForm.elements.url, batchText); } catch { captureForm.elements.url.value = batchText; }
      capturePrefillSearchValue = searchValue;
    } else if ((url || note) && captureForm) {
      captureForm.reset();
      captureForm.elements.url.type = 'url';
      delete captureForm.elements.url._captureBatch;
      if (url) captureForm.elements.url.value = url;
      if (note) captureForm.elements.note.value = note;
      capturePrefillSearchValue = searchValue;
    }
    showCaptureRetry();
    if (captureStatus) captureStatus.textContent = message || (pendingCapture ? 'Retry to confirm the previous save.' : '');
    sizeCaptureDialog();
    if (captureDialog && !captureDialog.open) {
      // Avoid opening the phone keyboard for a link that's already complete.
      captureDialog.toggleAttribute('data-address', fromAddress);
      captureForm.elements.url.autofocus = !fromAddress;
      query('#capture-save').autofocus = fromAddress;
      captureDialog.showModal();
      // Focusing Save can scroll the incoming URL out of view on short screens.
      if (fromAddress) captureDialog.scrollTop = 0;
      if (suggestions) openCaptureCollectionPicker(true);
    }
  }

  function offerOpenItem(source) {
    const open = element('button', 'secondary-action', 'Open item');
    open.addEventListener('click', () => { actionStatus(''); openEditor(source); });
    query('#action-status')?.append(doc.createTextNode(' '), open);
  }

  function showExistingLink(source, collection) {
    actionStatus('This link is already in your library.', 6500);
    if (collection && !itemCollections(source).includes(collection)) {
      // Reusing an item can also share its notes. Never file it silently.
      const add = element('button', 'secondary-action', `Add to ${collection}`);
      add.addEventListener('click', () => {
        const current = state.sources.find(item => item.id === source.id);
        if (!current || itemData(current).trashed || !collectionNames().includes(collection)) {
          actionStatus('The item or collection changed. Refresh and try again.');
          return;
        }
        actionStatus('');
        const names = itemCollections(current);
        if (!names.includes(collection)) void changeItem(current, {collections: [...names, collection]});
      });
      query('#action-status')?.append(doc.createTextNode(' '), add);
    }
    offerOpenItem(source);
  }

  // A URL can be opened by anyone. Only the owner viewer can offer a save,
  // and a request must never silently import a playlist or replace a draft.
  function reviewAddress() {
    // A native dialog stops being open before its close event resets the form.
    // Wait for that reset before populating another link.
    if (!incomingLinks.length || !state.libraryId || state.catalogAvailable === false || state.catalogError ||
        captureMode || state.captureSaving || captureReading || doc.prerendering || query('dialog[open]') || isReadOnly()) return;
    while (incomingLinks.length) {
      const request = incomingLinks.shift();
      const {url, collection: requested} = request;
      if (!url) {
        actionStatus('Enter a valid HTTP or HTTPS link in the address bar.');
        continue;
      }
      const target = requested ? addressCollection(requested, collectionNames()) : {collection: addressDefault(storage, state)};
      const collection = target.collection || '';
      const suggestions = target.collection === null ? [] : target.suggestions;
      const saved = globalThis.inntakeLinkCleanup.savedLink(state.sources, url, source => itemData(source).trashed);
      if (saved) {
        showExistingLink(saved, collection);
        continue;
      }
      restorePendingCapture();
      if (pendingCapture || pendingBatchCapture ||
          ['url','note','title','category'].some(key => captureForm.elements[key].value)) {
        incomingLinks.unshift(request);
        actionStatus('Finish your previous item in Add to review the next link.');
        return;
      }
      const instant = !suggestions && addressMode(storage, state) === 'instant' && !isYouTubePlaylist(url) &&
        win.top === win && !new URLSearchParams(win.location.search).has('library');
      if (instant) {
        void saveItemCapture({
          id: cryptoApi.randomUUID(), url, collection, fromAddress: true, instantRevision: state.collectionIconRevision,
        }, {quick: true});
      } else {
        let hint = '';
        if (target.collection === null) hint = 'Default collection unavailable. Choose where to save.';
        else if (suggestions?.length) hint = `Choose a match for “${requested}”.`;
        else if (suggestions) hint = `No match for “${requested}”. Choose where to save.`;
        openCapture({url, collection, hint, suggestions, fromAddress: true});
      }
      return;
    }
  }
  if (browserLocalViewer && !isReadOnly() && win?.location && captureForm) {
    function receiveAddress() {
      const request = takeAddressRequest(win);
      if (request === null) return;
      const url = captureLink(request.url);
      const {collection} = request;
      if (incomingLinks.some(link => link.url === url && link.collection === collection) ||
          (captureDialog.open && url === captureForm.elements.url.value && collection === captureCollection?.value)) return;
      incomingLinks.push({url, collection});
      reviewAddress();
    }
    listen(win, 'hashchange', receiveAddress);
    listen(win, 'inntake-viewer-ready', reviewAddress);
    listen(doc, 'prerenderingchange', reviewAddress);
    listen(doc, 'close', event => { if (event.target !== captureDialog) reviewAddress(); }, true);
    receiveAddress();
  }

  function quickCapture(url, collection, searchValue = null) {
    if (isReadOnly()) return;
    restorePendingCapture();
    if (pendingCapture) { openCapture(); return; }
    if (isYouTubePlaylist(url)) return savePlaylistCapture(url, collection, {quick: true, searchValue});
    return saveItemCapture({id: cryptoApi.randomUUID(), url, collection}, {quick: true, searchValue});
  }

  async function quickCaptureText(value, collection, searchValue = null) {
    const reference = resolveLocalEntryReference(String(value).trim(), state.sources);
    if (reference) {
      if (!reference.source) { actionStatus('This entry is not in this library.'); return; }
      try {
        const plan = planEntryLink(reference.source, itemData(reference.source), collection, collectionNames());
        if (plan.action === 'link') {
          if (!await changeItem(reference.source, {collections: plan.body.collections})) return;
        } else {
          openEditor(reference.source);
          successStatus(collection ? 'Entry is already in this collection.' : 'Opened saved entry.');
        }
        if (search && search.value === searchValue) { search.value = ''; render(); }
      } catch (error) { actionStatus(error.message); }
      return;
    }
    if (isReadOnly()) return;
    const note = value.trim();
    if (!note) return;
    restorePendingCapture();
    let urls;
    try { urls = search?.value === value ? batchFor(search) : captureBatchLinks(value, captureLink); }
    catch (error) { actionStatus(error.message); return; }
    if (pendingCapture && !pendingBatchCapture) { openCapture(); return; }
    if (pendingBatchCapture || urls) return saveBatchCapture(urls, collection, {searchValue});
    const url = clipboardLink(note);
    if (url) return quickCapture(url, collection, searchValue);
    if (!/\s/.test(note) && /^<?(?:https?:|www\.|[a-z][a-z\d+.-]*:\/\/)/i.test(note)) {
      actionStatus('Enter a valid HTTP or HTTPS link.');
      return;
    }
    return saveItemCapture({id: cryptoApi.randomUUID(), note, collection}, {quick: true, searchValue});
  }

  listen(query('#capture-open'), 'click', () => {
    if (state.captureSaving || captureReading) return;
    restorePendingCapture();
    const searchValue = search?.value || '';
    if (pendingBatchCapture) { saveBatchCapture(null, null); return; }
    if (pendingCapture || !searchValue.trim()) { openCapture(); return; }
    let batchUrls = null;
    try { batchUrls = batchFor(search); } catch {}
    if (batchUrls) { openCapture({batchText: batchUrls.join('\n'), searchValue}); return; }
    const trimmed = searchValue.trim();
    const prefillUrl = clipboardLink(trimmed);
    openCapture(prefillUrl ? {url: prefillUrl, searchValue} : {note: trimmed, searchValue});
  });

  const urlField = captureForm?.elements?.url;
  listen(urlField, 'input', () => {
    urlField.type = urlField._captureBatch?.value === urlField.value ? 'text' : 'url';
    showCaptureRetry();
  });
  listen(urlField, 'paste', event => {
    if (urlField.selectionStart !== 0 || urlField.selectionEnd !== urlField.value.length) return;
    const text = event.clipboardData?.getData('text/plain') || '';
    try {
      if (pastedBatch(urlField, text)) { event.preventDefault(); showCaptureRetry(); return; }
    } catch (error) { event.preventDefault(); if (captureStatus) captureStatus.textContent = error.message; return; }
    const url = clipboardLink(text);
    if (!url) return;
    event.preventDefault();
    urlField.value = url;
    showCaptureRetry();
  });
  listen(urlField, 'change', () => {
    const url = captureLink(urlField.value);
    if (url) urlField.value = url;
  });
  listen(query('#capture-close'), 'click', () => { if (!state.captureSaving) captureDialog?.close(); });
  listen(captureDialog, 'cancel', event => { if (state.captureSaving) event.preventDefault(); });
  if (captureDialog) enableBackdropDismiss?.(captureDialog, () => !state.captureSaving);

  function beginCapture(message, quick) {
    state.captureSaving = true;
    captureDialog?.setAttribute('closedby', 'none');
    closeCaptureCollectionPicker();
    updateCaptureButtons();
    const fieldsEl = query('#capture-fields');
    if (fieldsEl) fieldsEl.disabled = true;
    const saveEl = query('#capture-save');
    if (saveEl) saveEl.disabled = true;
    const closeEl = query('#capture-close');
    if (closeEl) closeEl.disabled = true;
    if (captureStatus) captureStatus.textContent = message;
    if (quick) actionStatus(message);
  }

  function endCapture() {
    state.captureSaving = false;
    captureDialog?.setAttribute('closedby', 'any');
    updateCaptureButtons();
    const saveEl = query('#capture-save');
    if (saveEl) saveEl.disabled = false;
    const closeEl = query('#capture-close');
    if (closeEl) closeEl.disabled = false;
    showCaptureRetry();
    if (incomingLinks.length) queueMicrotask(reviewAddress);
  }

  function closeSavedCapture() {
    capturePrefillSearchValue = null;
    if (captureForm) {
      captureForm.reset();
      if (captureForm.elements?.url) {
        captureForm.elements.url.type = 'url';
        delete captureForm.elements.url._captureBatch;
      }
    }
    captureDestinationChanged = false;
    if (captureCollection) captureCollection.value = '';
    const details = query('#capture-details');
    if (details) details.open = false;
    captureDialog?.close();
  }

  async function savePlaylistCapture(url, collection, {quick = false, searchValue = null} = {}) {
    if (isReadOnly()) return;
    beginCapture('Importing playlist…', quick);
    let result;
    try {
      result = await requestPlaylistChange('import', url, collection);
      if (!quick) closeSavedCapture();
      if (search && search.value === searchValue) search.value = '';
    } catch (error) {
      if (quick) actionStatus(error.message);
      else if (captureStatus) captureStatus.textContent = error.message;
    } finally { endCapture(); }
    if (result) {
      await loadCatalog(true);
      successStatus(playlistImportMessage(result, collection));
    }
  }

  async function saveItemCapture(payload, {quick = false, searchValue = null, batch = false} = {}) {
    if (isReadOnly()) return;
    if (state.captureSaving) return;
    if (payload.url) {
      payload = {
        ...payload,
        url: captureLink(payload.url) || payload.url,
        ...(browserLocalViewer ? {titleLanguage: preferredVideoTitleLanguage()} : {}),
      };
    }
    const kind = payload.url ? 'Link' : 'Note';
    savePendingCapture(payload);
    beginCapture(`Saving ${kind.toLowerCase()}…`, quick);
    try {
      const response = await libraryFetch('/api/items', {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify(payload),
      });
      const result = await response.json();
      if (!response.ok) {
        if (response.status < 500) savePendingCapture(null);
        throw new Error(result.error || `Could not save this ${kind.toLowerCase()}.`);
      }
      state.annotations[result.source.id] = result.item;
      replaceSources([...state.sources.filter(source => source.id !== result.source.id), result.source]);
      savePendingCapture(null);
      if (!quick) closeSavedCapture();
      if (search && search.value === searchValue) search.value = '';
      updateFilters();
      render();
      if (result.duplicate) {
        showExistingLink(result.source, payload.collection);
        return true;
      }
      const message = payload.collection ? `${kind} saved in ${payload.collection}.` : `${kind} saved.`;
      if (result.warning) actionStatus(result.warning);
      else if (quick && payload.fromAddress && result.created) {
        undoStatus(message, () => {
          const current = state.sources.find(source => source.id === result.source.id);
          if (current && !itemData(current).trashed) void changeItem(current, {trashed: true}, {undoing: true});
        });
      } else if (!batch) successStatus(message);
      if (!batch) offerOpenItem(result.source);
      return true;
    } catch (error) {
      const message = pendingCapture ? 'Couldn’t confirm the save. Retry to finish.' : error.message;
      if (batch) { actionStatus(message); return false; }
      if (quick && !pendingCapture && !payload.url) actionStatus(message);
      else if (quick) {
        actionStatus('');
        openCapture({message, url: payload.url, collection: payload.collection, fromAddress: payload.fromAddress});
      } else if (captureStatus) captureStatus.textContent = message;
      return false;
    } finally { endCapture(); }
  }

  listen(captureForm, 'submit', event => {
    event.preventDefault();
    if (state.captureSaving) return;
    if (pendingBatchCapture) { saveBatchCapture(null, null); return; }
    let urls;
    try { urls = batchFor(captureForm.elements.url); }
    catch (error) { if (captureStatus) captureStatus.textContent = error.message; return; }
    if (urls) {
      const fields = Object.fromEntries(new FormData(captureForm));
      delete fields.url;
      saveBatchCapture(urls, fields.collection, {quick: false, fields, searchValue: capturePrefillSearchValue});
      return;
    }
    if (pendingCapture) {
      const value = pendingCapture.url || pendingCapture.note;
      saveItemCapture(pendingCapture, {searchValue: capturePrefillSearchValue ?? (search?.value.trim() === value ? search.value : null)});
      return;
    }
    const fields = Object.fromEntries(new FormData(captureForm));
    const rawUrl = String(fields.url || '').trim();
    const rawNote = String(fields.note || '').trim();
    const rawTitle = String(fields.title || '').trim();
    if (!rawUrl && !rawNote) {
      if (captureStatus) captureStatus.textContent = 'Enter a link or write a note to save.';
      captureForm.elements.url.focus();
      return;
    }
    const cleanUrl = rawUrl ? captureLink(rawUrl) : '';
    if (rawUrl && !cleanUrl) {
      if (captureStatus) captureStatus.textContent = 'Enter a valid HTTP or HTTPS link.';
      captureForm.elements.url.focus();
      return;
    }
    const payload = {id: cryptoApi.randomUUID(), collection: fields.collection || ''};
    if (captureMode === 'address') payload.fromAddress = true;
    if (cleanUrl) payload.url = cleanUrl;
    if (rawNote) payload.note = rawNote;
    if (rawTitle) payload.title = rawTitle;
    if (fields.category) payload.category = fields.category;
    if (cleanUrl && isYouTubePlaylist(cleanUrl)) savePlaylistCapture(cleanUrl, fields.collection, {searchValue: capturePrefillSearchValue});
    else saveItemCapture(payload, {searchValue: capturePrefillSearchValue});
  });

  async function readCaptureImage(file) {
    if (isReadOnly()) return;
    // Compact only new captures; canonical originals already saved stay untouched.
    const compact = browserLocalViewer ? await (await imageTools()).compactCaptureImage(file) : file;
    if (compact.size > 12 * 1024 * 1024) throw new Error('Choose an image smaller than 12 MB.');
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result);
      reader.onerror = () => reject(new Error('Could not read this image.'));
      reader.readAsDataURL(compact);
    });
  }

  async function captureImages(files, collection) {
    if (isReadOnly()) return;
    if (state.captureSaving) { actionStatus('A save is in progress. Try again in a moment.'); return; }
    beginCapture('Saving image…', true);
    let saved = 0, errorMessage = '';
    try {
      for (const file of files) {
        if (!['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(file.type)) {
          throw new Error('Choose a PNG, JPEG, GIF or WebP image.');
        }
        const image = await readCaptureImage(file);
        const response = await libraryFetch('/api/items', {
          method: 'POST',
          headers: {'Content-Type': 'application/json'},
          body: JSON.stringify({id: cryptoApi.randomUUID(), title: (file.name || 'Pasted image').slice(0, 200), image, collection}),
        });
        if (!response.ok) throw new Error((await response.json()).error || 'Image save failed.');
        saved++;
      }
    } catch (error) { errorMessage = error.message; }
    finally { endCapture(); }
    if (saved) await loadCatalog(true);
    if (errorMessage) actionStatus((saved ? saved + ' saved. ' : '') + errorMessage);
    else successStatus(saved === 1 ? 'Image saved.' : saved + ' images saved.');
  }

  function readFileDataUrl(file) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result || ''));
      reader.onerror = () => reject(new Error('Could not read ' + (file.name || 'this file') + '.'));
      reader.readAsDataURL(file);
    });
  }

  async function captureDroppedOrPickedFiles(files, collection, {fromDialog = false} = {}) {
    if (isReadOnly()) return;
    const supported = Array.from(files || []).filter(file => Boolean(fileKind(file)));
    if (!supported.length) {
      const msg = 'Drop or choose an image, PDF, Markdown (.md), or text (.txt) file.';
      if (fromDialog && captureStatus) captureStatus.textContent = msg; else actionStatus(msg);
      return;
    }
    if (state.captureSaving) { actionStatus('A save is in progress. Try again in a moment.'); return; }
    beginCapture(supported.length === 1 ? 'Saving file…' : `Saving ${supported.length} files…`, !fromDialog);
    let saved = 0, errorMessage = '';
    try {
      for (const file of supported) {
        const kind = fileKind(file);
        if (kind === 'image') {
          if (file.type && !['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(file.type)) {
            throw new Error('Choose a PNG, JPEG, GIF or WebP image.');
          }
          const image = await readCaptureImage(file);
          const response = await libraryFetch('/api/items', {
            method: 'POST',
            headers: {'Content-Type': 'application/json'},
            body: JSON.stringify({id: cryptoApi.randomUUID(), title: (file.name || 'Saved image').slice(0, 200), image, collection}),
          });
          if (!response.ok) throw new Error((await response.json()).error || 'Image save failed.');
          saved++;
        } else if (kind === 'markdown' || kind === 'text') {
          if (file.size > 1024 * 1024) throw new Error('Choose a text or Markdown file smaller than 1 MB.');
          const rawText = (await file.text()).replace(/\r\n?/g, '\n').trim();
          if (!rawText) throw new Error(`${file.name || 'Document'} is empty.`);
          const heading = kind === 'markdown' ? /^#[ \t]+(.+)$/m.exec(rawText)?.[1]?.trim() : '';
          const baseName = (file.name || 'Document').replace(/\.(md|markdown|txt)$/i, '').trim();
          const title = (heading || baseName || 'Saved document').slice(0, 200);
          if (rawText.length > 90000) throw new Error('Split this document into files of up to 90,000 characters each.');
          const note = rawText;
          const response = await libraryFetch('/api/items', {
            method: 'POST',
            headers: {'Content-Type': 'application/json'},
            body: JSON.stringify({id: cryptoApi.randomUUID(), title, note, collection}),
          });
          if (!response.ok) throw new Error((await response.json()).error || 'Document save failed.');
          saved++;
        } else if (kind === 'pdf') {
          if (file.size > 24 * 1024 * 1024) throw new Error('Choose a PDF smaller than 24 MB.');
          const data = await readFileDataUrl(file);
          const title = (file.name || 'Document.pdf').slice(0, 200);
          const response = await libraryFetch('/api/items', {
            method: 'POST',
            headers: {'Content-Type': 'application/json'},
            body: JSON.stringify({
              id: cryptoApi.randomUUID(),
              title,
              note: `PDF document: ${file.name || 'document.pdf'}`,
              collection,
              attachment: {name: file.name || 'document.pdf', mime: 'application/pdf', data},
            }),
          });
          if (!response.ok) throw new Error((await response.json()).error || 'PDF save failed.');
          saved++;
        }
      }
      if (fromDialog && saved) closeSavedCapture();
    } catch (error) { errorMessage = error.message; }
    finally { endCapture(); }
    if (saved) await loadCatalog(true);
    if (errorMessage) {
      const msg = (saved ? saved + ' saved. ' : '') + errorMessage;
      if (fromDialog && !saved && captureStatus) captureStatus.textContent = msg; else actionStatus(msg);
    } else {
      successStatus(saved === 1 ? 'File saved.' : `${saved} files saved.`);
    }
  }

  for (const [buttonId, inputId] of [
    ['#capture-take-photo', '#capture-camera-input'],
    ['#capture-add-image', '#capture-image-input'],
    ['#capture-add-document', '#capture-document-input'],
  ]) {
    const trigger = query(buttonId), picker = query(inputId);
    listen(trigger, 'click', () => { if (!state.captureSaving) picker?.click(); });
    listen(picker, 'change', () => {
      const picked = Array.from(picker.files || []);
      picker.value = '';
      if (picked.length) void captureDroppedOrPickedFiles(picked, captureCollection?.value || query('#collection-filter')?.value || '', {fromDialog: true});
    });
  }

  function imageCaptureEnabled() {
    if (isReadOnly()) return false;
    return state.libraryId && !doc?.querySelector('dialog[open]') && query('#archive-filter')?.value !== 'trash';
  }

  async function captureClipboardContent({blocks = null, text = '', files = []}, collection) {
    if (!blocks && !files.length) { await quickCaptureText(text, collection); return; }
    if (state.captureSaving) return;
    let content;
    try {
      content = blocks ? validateClipboardBlocks(blocks) : [{type: 'text', text}, ...files.map(file => ({type: 'file', file}))];
      const images = content.filter(block => block.type !== 'text');
      if (images.length > 12) throw Error('Paste up to 12 images at a time.');
      let total = 0;
      for (const block of images) {
        block.file = await validateEditorImageBlob(block.file || clipboardImage(block.dataURL, block.title));
        total += block.file.size;
        if (total > 24 * 1024 * 1024) throw Error('Paste images up to 24 MB in total.');
      }
    } catch (error) { actionStatus(error.message); return; }
    beginCapture('Saving pasted content…', true);
    let saved = null;
    try {
      const plain = content.filter(block => block.type === 'text').map(block => block.text).join('');
      const title = (plain.trim().split('\n')[0] || content.find(block => block.file)?.file.name || 'Pasted images').slice(0, 200);
      const create = await libraryFetch('/api/items', {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({id: cryptoApi.randomUUID(), title, note: plain || title, collection}),
      });
      saved = await create.json();
      if (!create.ok) throw Error(saved.error || 'Could not save this entry.');
      let revision = saved.item.revision;
      const pieces = [];
      for (const block of content) {
        if (block.type === 'text') { pieces.push(block.text); continue; }
        const image = await readCaptureImage(block.file);
        const response = await libraryFetch(`/api/items/${saved.source.id}/images`, {
          method: 'POST',
          headers: {'Content-Type': 'application/json'},
          body: JSON.stringify({revision, image}),
        });
        const result = await response.json();
        if (!response.ok) throw Error(result.error || 'Could not save this image.');
        revision = result.item.revision;
        pieces.push('\n\n' + imageMarkdown(result.path, block.title || block.file.name || 'Image') + '\n\n');
      }
      let body = pieces.join('').trim();
      if (content[0]?.type === 'text' && content[0].text.trim()) {
        const lines = body.split('\n');
        body = '# ' + lines.shift().replace(/^#[ \t]+/, '') + '\n\n' + lines.join('\n').replace(/^\n/, '');
      } else body = '# ' + title + '\n\n' + body;
      const response = await libraryFetch(`/api/items/${saved.source.id}`, {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({revision, body: body + '\n\n' + imageMarker + '\n'}),
      });
      const result = await response.json();
      if (!response.ok) throw Error(result.error || 'Could not finish saving these images.');
      saved = result;
      state.annotations[result.source.id] = result.item;
      replaceSources([...state.sources.filter(source => source.id !== result.source.id), result.source]);
      updateFilters();
      render();
      successStatus(collection ? `Entry saved in ${collection}.` : 'Entry saved.');
    } catch (error) {
      actionStatus(saved?.source?.id ? 'The entry was created, but some images could not be saved. ' + error.message : error.message);
    } finally {
      endCapture();
      if (saved?.source?.id) await loadCatalog(true);
    }
  }

  listen(doc, 'paste', event => {
    if (!imageCaptureEnabled() || isEditableNode(event.target) || isEditableNode(doc.activeElement)) return;
    let blocks;
    try { blocks = readClipboardHTML(event.clipboardData?.getData('text/html')); }
    catch (error) { event.preventDefault(); actionStatus(error.message); return; }
    const files = transferredImages(event.clipboardData), text = event.clipboardData?.getData('text/plain') || '';
    if (!blocks && !files.length && !text.trim()) return;
    event.preventDefault();
    captureClipboardContent({blocks, text, files}, query('#collection-filter')?.value || '');
  }, true);

  listen(doc, 'dragover', event => {
    if (isReadOnly()) return;
    if (event.dataTransfer?.types.includes('Files')) event.preventDefault();
  }, true);

  listen(doc, 'drop', event => {
    if (isReadOnly()) return;
    if (!event.dataTransfer?.types.includes('Files') || event.target.closest('#entry-rich')) return;
    event.preventDefault();
    if (!imageCaptureEnabled()) return;
    const files = transferredCapturableFiles(event.dataTransfer);
    if (!files.length) { actionStatus('Drop an image, PDF, Markdown (.md), or text (.txt) file here.'); return; }
    event.stopPropagation();
    const target = event.target.closest('[data-drop-collection]');
    captureDroppedOrPickedFiles(files, target?.dataset.dropCollection ?? query('#collection-filter')?.value ?? '');
  }, true);

  listen(query('#capture-paste'), 'click', async () => {
    if (state.captureSaving || captureReading) return;
    restorePendingCapture();
    if (pendingBatchCapture) { await saveBatchCapture(null, null); return; }
    if (pendingCapture) { openCapture(); return; }
    const collection = query('#collection-filter')?.value || '';
    const searchValue = search?.value || '';
    if (searchValue.trim()) { await quickCaptureText(searchValue, collection, searchValue); return; }
    captureReading = true;
    let text = '', html = '';
    try {
      updateCaptureButtons();
      if (nav?.clipboard?.read) {
        const items = await nav.clipboard.read();
        const images = [];
        for (const item of items) {
          const type = item.types.find(t => ['image/png', 'image/jpeg', 'image/gif', 'image/webp'].includes(t));
          if (type) images.push(await item.getType(type));
          if (item.types.includes('text/plain')) text += await (await item.getType('text/plain')).text();
          if (item.types.includes('text/html')) html += await (await item.getType('text/html')).text();
        }
        const blocks = readClipboardHTML(html);
        if (blocks || images.length) { await captureClipboardContent({blocks, text, files: images}, collection); return; }
      } else text = await nav?.clipboard?.readText() || '';
    } catch (error) {
      if (error.inntakeClipboardInvalid) { actionStatus(error.message); return; }
      // Safari can require a native paste gesture even when a URL is copied.
    } finally {
      captureReading = false;
      updateCaptureButtons();
      if (incomingLinks.length) queueMicrotask(reviewAddress);
    }
    if (state.captureSaving) return;
    if (!text.trim()) {
      search?.focus();
      search?.select();
      actionStatus('Paste text or a link here and choose Paste & save, or paste an image.');
      return;
    }
    await quickCaptureText(text, collection);
  });

  function dispose() {
    incomingLinks.length = 0;
    pendingCapture = null;
    pendingBatchCapture = null;
    for (const off of cleanups) off();
    cleanups.length = 0;
  }

  return {
    openCapture,
    quickCapture,
    quickCaptureText,
    savePendingBatch,
    saveBatchCapture,
    saveItemCapture,
    savePlaylistCapture,
    captureImages,
    captureDroppedOrPickedFiles,
    captureClipboardContent,
    readCaptureImage,
    updateCaptureButtons,
    getPendingBatchCapture: () => pendingBatchCapture,
    setPendingBatchCapture: value => { pendingBatchCapture = value; },
    dispose,
  };
}
