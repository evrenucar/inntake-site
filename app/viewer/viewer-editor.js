import {collectionSearchRows, matchingCollections} from './collection-search.js';
import {createEntryImageEditor} from '../items/entry-image-editor.js';
import {fitVideoThumbnail,isProviderPreview} from '../items/entry-images.js';
import {renderEntryReference} from '../items/entry-reference.js';
import {setupEntryTranslation} from './entry-translation.js';

export function editorSnapshot(data) {
  return {
    body: data.body ?? '',
    category: data.category ?? '',
    collections: [...(data.collections || (data.collection ? [data.collection] : []))],
    core: Boolean(data.core),
    impact: data.impact ?? null,
    trashed: Boolean(data.trashed),
  };
}

export function isDraftEquivalentToSaved(source, draft, savedItem) {
  if (!source || !savedItem || !draft || typeof draft !== 'object' || Array.isArray(draft)) return false;
  if (savedItem.trashed || typeof draft.body !== 'string') return false;
  const allowed = ['body', 'category', 'collections', 'collection', 'core', 'impact', 'revision'];
  const keys = Object.keys(draft);
  if (!keys.length || keys.some(key => !allowed.includes(key))) return false;
  const a = editorSnapshot(savedItem);
  const b = editorSnapshot(draft);
  return a.body === b.body && a.category === b.category && a.core === b.core && a.impact === b.impact
    && a.collections.length === b.collections.length && a.collections.every((name, index) => name === b.collections[index]);
}

export function createEditorController({
  $,
  element,
  editor,
  fields = {},
  getFields,
  storage,
  state,
  drafts,
  isReadOnly = () => globalThis.inntakeViewerCapabilities?.readOnly === true,
  libraryFetch,
  replaceSources = () => {},
  itemData = () => ({}),
  itemCollections = () => [],
  sortedCollections = () => [],
  collectionPath = name => (name ? [name] : []),
  collectionIconNode = () => null,
  paletteFor = () => null,
  localPath = () => null,
  resolvedLocalPath = async () => null,
  setSavedImage = () => {},
  youtubeVideoId = () => null,
  entryProjection = source => ({title: source?.title || '', body: source?.fullText || ''}),
  activeEntryImages = () => [],
  showOverview = () => {},
  sourceLink,
  updateDraftPreview = () => {},
  refreshSavedPreview = () => false,
  openImageViewer = () => {},
  copySingleImage,
  videoThumbnail = () => false,
  readCaptureImage = async () => null,
  syncWorkspaceLayout = () => {},
  updateFilters = () => {},
  render = () => {},
  actionStatus = () => {},
  successStatus = () => {},
  updatePlaylistRefreshStatus,
  checkScheduledPlaylistRefresh,
  document: doc = globalThis.document,
  window: win = globalThis.window,
  navigator: nav = globalThis.navigator,
  setTimeout: setT = globalThis.setTimeout,
  clearTimeout: clearT = globalThis.clearTimeout,
} = {}) {
  const query = $ || (selector => doc?.querySelector?.(selector) || null);
  const currentFields = () => (getFields ? getFields() : fields);
  const cleanups = [];
  const listen = (target, type, fn, opts) => {
    if (!target?.addEventListener) return;
    target.addEventListener(type, fn, opts);
    cleanups.push(() => target.removeEventListener?.(type, fn, opts));
  };

  let autosaveTimer;
  let saveInFlight = null;
  let editorTransition = 0;

  function persistDrafts() {
    if (isReadOnly()) return true;
    if (!state.libraryId) return false;
    try {
      storage.setItem(`personal-library-drafts-${state.libraryId}`, JSON.stringify([...drafts]));
      return true;
    } catch {
      actionStatus('Draft backup is unavailable in this browser. Keep this tab open or use Copy draft.');
      return false;
    }
  }

  function showRecoveredDrafts() {
    if (!drafts.size || isReadOnly()) return;
    let pruned = false;
    for (const [id, draft] of [...drafts]) {
      const source = state.sources.find(item => item.id === id);
      if (source && state.annotations[source.id] && isDraftEquivalentToSaved(source, draft, itemData(source))) {
        drafts.delete(id);
        pruned = true;
      }
    }
    if (pruned && typeof storage?.setItem === 'function') {
      try { persistDrafts(); } catch {}
    }
    if (!drafts.size) return;
    const available = state.sources.filter(source => drafts.has(source.id) && !itemData(source).trashed);
    const unavailable = drafts.size - available.length;
    const title = source => source.title || 'Untitled entry';
    const message = available.length === 1
      ? `Recovered an unsaved draft for “${title(available[0])}”.`
      : available.length
        ? `Recovered ${available.length} unsaved drafts.`
        : '';
    const retained = unavailable
      ? `${unavailable} ${unavailable === 1 ? 'draft for a missing or deleted entry is' : 'drafts for missing or deleted entries are'} still kept on this device.`
      : '';
    actionStatus([message, retained].filter(Boolean).join(' '));
    const status = query('#action-status');
    if (available.length) {
      let choice;
      if (available.length > 1) {
        choice = element('select');
        choice.setAttribute('aria-label', 'Recovered draft entry');
        for (const source of available) {
          const option = element('option', '', title(source));
          option.value = source.id;
          choice.append(option);
        }
        status.append(doc.createTextNode(' '), choice);
      }
      const review = element('button', 'secondary-action', 'Review');
      review.type = 'button';
      review.addEventListener('click', async () => {
        const id = choice ? choice.value : available[0].id;
        const source = state.sources.find(item => item.id === id);
        if (!source || itemData(source).trashed) { showRecoveredDrafts(); return; }
        if (await openEditor(source)) actionStatus('');
      });
      status.append(doc.createTextNode(' '), review);
    }
    const dismiss = element('button', 'secondary-action', 'Dismiss');
    dismiss.type = 'button';
    dismiss.addEventListener('click', () => actionStatus(''));
    status.append(doc.createTextNode(' '), dismiss);
  }

  function checkedCollections() {
    const box = query('#edit-collections');
    const selected = new Set([...(box?.querySelectorAll('input[type="checkbox"]:checked') || [])].map(input => input.value));
    const previous = drafts.get(state.editing?.id)?.collections || (state.editing ? itemCollections(state.editing) : []);
    return [...previous.filter(name => selected.has(name)), ...[...selected].filter(name => !previous.includes(name))];
  }

  function updateEditorCollections(names) {
    const value = query('#edit-collection-value');
    if (!value) return;
    const label = names.length ? names.join(', ') : 'All items';
    const key = JSON.stringify([names, state.collectionIcons?.[names[0]], names.length ? paletteFor(names[0]) : null, state.iconLibraryLoaded]);
    if (value.dataset.memberships !== key) {
      value.textContent = label;
      if (names.length) value.prepend(collectionIconNode(names[0]));
      value.dataset.memberships = key;
    }
    value.title = names.map((name, index) => (index ? 'Linked: ' : 'Primary: ') + collectionPath(name).join(' / ')).join('\n');
    const linked = query('#entry-membership-summary');
    if (linked) {
      linked.hidden = names.length < 2;
      linked.textContent = names.length > 1 ? 'Primary: ' + names[0] + ' · Also in ' + names.slice(1).join(', ') : '';
    }
  }

  function filterEditorCollections() {
    const box = query('#edit-collections');
    if (!box) return;
    const list = query('#edit-collection-options') || box;
    const input = query('#edit-collection-search');
    const emptyEl = query('#edit-collection-empty');
    const choices = box._choices || [];
    const queryText = input?.value?.trim() || '';
    const rowsByName = new Map();
    for (const label of list.querySelectorAll('.check[data-collection]')) rowsByName.set(label.dataset.collection, label);
    if (!queryText) {
      for (const name of choices) {
        const label = rowsByName.get(name);
        if (!label) continue;
        label.hidden = false;
        list.append(label);
      }
      if (emptyEl) emptyEl.hidden = true;
      return;
    }
    const matches = matchingCollections(collectionSearchRows(choices, collectionPath), queryText, Math.max(choices.length, 60));
    const matchedNames = new Set(matches.map(row => row.name));
    for (const row of matches) {
      const label = rowsByName.get(row.name);
      if (!label) continue;
      label.hidden = false;
      list.append(label);
    }
    for (const [name, label] of rowsByName) if (!matchedNames.has(name)) label.hidden = true;
    if (emptyEl) emptyEl.hidden = matches.length > 0;
  }

  function renderCollectionChecks(names) {
    const box = query('#edit-collections');
    if (!box) return;
    const list = query('#edit-collection-options') || box;
    const choices = [...new Set([...sortedCollections(), ...names])];
    const key = JSON.stringify([choices.map(name => [name, collectionPath(name), state.collectionIcons?.[name], paletteFor(name)]), state.iconLibraryLoaded]);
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
      const check = element('input');
      check.type = 'checkbox';
      check.value = name;
      check.checked = names.includes(name);
      check.addEventListener('change', () => updateEditorCollections(checkedCollections()));
      label.append(check, collectionIconNode(name), doc.createTextNode(collectionPath(name).join(' / ')));
      list.append(label);
    }
    filterEditorCollections();
    updateEditorCollections(names);
  }

  function editorSaveState(message, recover = false) {
    const status = query('#save-status');
    if (status && status.textContent !== message) status.textContent = message;
    const recovery = query('#editor-recovery');
    if (recovery && recovery.hidden !== !recover) recovery.hidden = !recover;
  }

  const richContainer = query('#entry-rich');
  const translation = setupEntryTranslation({query, doc, win, listen, sourceLink, entryProjection, state});
  if (translation) cleanups.push(translation.close);
  const undoCropButton = query('#entry-undo-crop');
  let undoCrop = null;
  function showCropUndo(action = null) {
    undoCrop = action;
    if (undoCropButton) undoCropButton.hidden = !action;
  }
  function updateMediaActions() {
    const actions = query('#editor-media-actions');
    if (actions && richContainer) actions.hidden = !richContainer.querySelector('.entry-image-figure');
  }
  function viewImages(index = 0) {
    if (!state.editing) return;
    const images = richEntry.getImages?.() || activeEntryImages(state.editing);
    if (images.length) openImageViewer({...state.editing, images}, index);
  }
  const richEntry = richContainer
    ? createEntryImageEditor({
        container: richContainer,
        input: currentFields().body,
        readOnly: () => isReadOnly(),
        onChange: () => {
          showCropUndo();
          updateMediaActions();
          captureDraft();
        },
        onOpenImage: viewImages,
        onCopyImage: copySingleImage,
        onError: error => editorSaveState(error.message || 'Image editing failed. Your note is still here.', true),
        previewImage(source) {
          const path = source.linkPreview?.image?.replace(/^\/files\//, '');
          if (path?.startsWith('sources/')) return {path, title: source.title || 'Link preview'};
          if (isReadOnly()) return null;
          const video = youtubeVideoId(source.url);
          if (!video) return null;
          const thumbnail = `https://i.ytimg.com/vi/${video}/hqdefault.jpg`;
          return {path: thumbnail, title: source.title || 'Video preview',
            persist: () => win?.inntakeSaveVideoPreview?.(source.id, thumbnail)};
        },
        async resolveImage(image, path) {
          const remote = isProviderPreview(path);
          if (image) {
            if (remote || videoThumbnail(state.editing, {path})) {
              image.addEventListener('load', () => fitVideoThumbnail(image), {once:true});
            }
            setSavedImage(image, remote ? null : path, {thumbnail: false, fallback: remote ? path : null, entryId: state.editing?.id});
            return;
          }
          if (remote) {
            const url = await win?.inntakeRemoteThumbnailUrl?.(path);
            if (!url) throw Error('This preview is not cached on this device. Reconnect or add an image file to crop it.');
            return url;
          }
          return resolvedLocalPath(path);
        },
        async upload(file, id) {
          if (!state.editing || state.editing.id !== id) throw Error('Reopen the original entry to add this image.');
          if (!await saveDraft(state.editing)) throw Error('Save or resolve the current draft before adding an image.');
          editorSaveState('Adding image…');
          const image = await readCaptureImage(file);
          const response = await libraryFetch(`/api/items/${id}/images`, {
            method: 'POST',
            headers: {'Content-Type': 'application/json'},
            body: JSON.stringify({revision: state.editorRevision, image}),
          });
          const result = await response.json();
          if (!response.ok) throw Error(result.error || 'Could not add this image.');
          state.annotations[id] = result.item;
          if (result.source) replaceSources(state.sources.map(value => value.id === id ? result.source : value));
          if (state.editing?.id === id) state.editorRevision = result.item.revision;
          if (drafts.has(id)) drafts.get(id).revision = result.item.revision;
          return result.path;
        },
      })
    : {load() {}, refresh() {}, async flush() {}, reset() {}, addFiles() {}};

  listen(query('#entry-add-image'), 'click', () => query('#entry-image-file')?.click());
  listen(query('#entry-image-file'), 'change', event => {
    richEntry.addFiles([...event.target.files || []]);
    event.target.value = '';
  });
  listen(query('#editor-fullscreen-image'), 'click', () => viewImages());
  listen(undoCropButton, 'click', () => {
    const revert = undoCrop;
    showCropUndo();
    revert?.();
  });

  async function applyImageCrop(source, index, rect, isCurrent, preview) {
    if (isReadOnly() || !richEntry.cropImage) throw Error('This entry is read only.');
    const latest = state.sources.find(item => item.id === source.id);
    if (!isCurrent() || !latest || (state.editing?.id !== source.id && !await openEditor(latest))) {
      throw Error('Reopen the entry before cropping.');
    }
    const images = richEntry.getImages();
    if (source.images.length !== images.length || images.some((image,i) => source.images[i]?.path !== image.path)) {
      throw Error('The images in this entry changed. Reopen it to try again.');
    }
    const revert = await richEntry.cropImage(index, images[index].path, rect, isCurrent, preview);
    showCropUndo(revert);
    const saved = await saveDraft(latest);
    if (state.editing?.id === source.id) {
      const target = richContainer.querySelectorAll('.entry-image-figure')[index];
      target?.scrollIntoView({block:'nearest'});
      if (saved) editorSaveState('Crop saved');
    }
    return saved;
  }

  async function openEditor(source) {
    source = state.sources.find(item => item.id === source.id) || source;
    const transition = ++editorTransition;
    if (state.editing && state.editing.id !== source.id && !await prepareEditorNavigation(state.editing)) return false;
    if (transition !== editorTransition) return false;
    if (state.editing?.id !== source.id) {
      translation?.close();
      showCropUndo();
      if (editor) editor.scrollTop = 0;
      const entryMedia = query('#entry-media');
      if (entryMedia) { entryMedia.replaceChildren(); entryMedia.hidden = true; }
      const context = query('#entry-context');
      if (context) context.open = false;
      const picker = query('#edit-collection-picker');
      if (picker) picker.open = false;
    }
    state.editing = source;
    const refNode = query('#entry-reference');
    if (refNode) renderEntryReference(refNode, source, {onStatus: message => successStatus(message)});
    if (query('#entry-context')?.open) showOverview(source);
    const data = drafts.get(source.id) || itemData(source);
    if (data.body === undefined) {
      data.body = (source.fullText || '') + (data.notes ? '\n\n## Recovered unsaved notes\n' + data.notes : '');
    }
    state.editorRevision = data.revision;
    state.editorBaseline = data.revision === itemData(source).revision ? editorSnapshot(itemData(source)) : null;
    const activeFields = currentFields();
    for (const [key, input] of Object.entries(activeFields)) {
      if (!input) continue;
      if (key === 'collections') { if (!isReadOnly()) renderCollectionChecks(data.collections || itemCollections(source)); }
      else if (key === 'core') input.checked = Boolean(data[key]);
      else input.value = key === 'impact' ? data[key] ?? '' : data[key] || '';
    }
    richEntry.load(source, data.body);
    const media = query('#entry-media');
    if (media && sourceLink) {
      const pdfs = (source.attachments || []).filter(file => /\.pdf$/i.test(file.path));
      media.replaceChildren(...pdfs.map(file => sourceLink({path: file.path}, pdfs.length === 1 ? 'Open PDF ↗' : 'Open ' + file.title + ' ↗')));
      media.hidden = !pdfs.length;
    }
    updateMediaActions();
    const addImgBtn = query('#entry-add-image');
    if (addImgBtn) addImgBtn.hidden = isReadOnly();
    const entryLink = query('#entry-link');
    if (entryLink) entryLink.href = localPath(source.path);
    const editorTitle = query('#editor-title');
    if (editorTitle) editorTitle.textContent = entryProjection(source).title;
    if (activeFields.body) activeFields.body.readOnly = isReadOnly();
    editorSaveState(
      isReadOnly() ? 'Read only' : drafts.has(source.id) ? 'Recovered unsaved changes.' : 'Autosave on',
      !isReadOnly() && drafts.has(source.id)
    );
    if (editor) editor.hidden = false;
    doc?.body?.classList.add('editor-open');
    syncWorkspaceLayout();
    return true;
  }

  let deferredRefresh = null;
  listen(richContainer, 'compositionend', () => {
    const id = deferredRefresh;
    deferredRefresh = null;
    // The rich editor's compositionend handler captures the finished text first.
    if (id && state.editing?.id === id) refreshCleanEditor(state.editing);
  });

  function refreshCleanEditor(source) {
    const latest = itemData(source);
    if (latest.revision === state.editorRevision) return;
    if (richEntry.composing) {
      deferredRefresh = source.id;
      return;
    }
    if (drafts.has(source.id)) {
      if (state.editorBaseline && JSON.stringify(editorSnapshot(latest)) === JSON.stringify(editorSnapshot(state.editorBaseline))) {
        drafts.get(source.id).revision = latest.revision;
        state.editorRevision = latest.revision;
        state.editorBaseline = editorSnapshot(latest);
        persistDrafts();
        editorSaveState('Waiting to save…');
        return;
      }
      editorSaveState('Entry changed elsewhere. Copy any draft, then load the latest entry to merge changes.', true);
      return;
    }
    const activeFields = currentFields();
    const input = activeFields.body;
    const before = input.value, scrollTop = input.scrollTop, scrollLeft = input.scrollLeft;
    const selected = doc.activeElement === input ? [input.selectionStart, input.selectionEnd, input.selectionDirection] : null;
    for (const [key, field] of Object.entries(activeFields)) {
      if (key === 'collections') renderCollectionChecks(latest.collections || itemCollections(source));
      else if (key === 'core') field.checked = Boolean(latest[key]);
      else if (field.value !== String(key === 'impact' ? latest[key] ?? '' : latest[key] || '')) {
        field.value = key === 'impact' ? latest[key] ?? '' : latest[key] || '';
      }
    }
    if (selected) {
      input.setSelectionRange(
        globalThis.inntakeEntryText.mapSelection(before, input.value, selected[0]),
        globalThis.inntakeEntryText.mapSelection(before, input.value, selected[1]),
        selected[2]
      );
    }
    input.scrollTop = scrollTop;
    input.scrollLeft = scrollLeft;
    state.editorRevision = latest.revision;
    state.editorBaseline = editorSnapshot(latest);
    richEntry.refresh(source);
    updateMediaActions();
    editorSaveState('Autosave on');
  }

  function captureDraft() {
    if (isReadOnly()) return;
    if (!state.editing) return;
    const activeFields = currentFields();
    const data = Object.fromEntries(Object.entries(activeFields).map(([key, input]) => [
      key,
      key === 'core'
        ? input.checked
        : key === 'collections'
          ? checkedCollections()
          : key === 'impact'
            ? (input.value === '' ? null : Number(input.value))
            : input.value,
    ]));
    data.revision = drafts.get(state.editing.id)?.revision ?? state.editorRevision;
    if (!state.saving && data.revision === itemData(state.editing).revision
        && state.annotations[state.editing.id] && isDraftEquivalentToSaved(state.editing, data, itemData(state.editing))) {
      drafts.delete(state.editing.id);
      clearT(autosaveTimer);
      persistDrafts();
      updateDraftPreview(state.editing);
      editorSaveState('Autosave on');
      return;
    }
    drafts.set(state.editing.id, data);
    win?.dispatchEvent?.(new Event('inntake-draft-input'));
    updateDraftPreview(state.editing);
    persistDrafts();
    editorSaveState('Waiting to save…');
    clearT(autosaveTimer);
    const source = state.editing;
    autosaveTimer = setT(() => saveDraft(source), 500);
  }

  async function saveDraft(source) {
    if (isReadOnly()) return true;
    clearT(autosaveTimer);
    while (state.itemMutationInFlight?.id === source.id) {
      const flight = state.itemMutationInFlight;
      try { await flight.promise; } catch { return false; }
      if (state.itemMutationInFlight === flight) state.itemMutationInFlight = null;
    }
    while (saveInFlight) {
      if (!await saveInFlight) return false;
    }
    const draft = drafts.get(source.id);
    if (!draft) return true;
    state.saving = true;
    const saveBtn = query('#save-item');
    if (saveBtn) saveBtn.disabled = true;
    // A fast local save should not flash a third status between typing and Saved.
    const savingNotice = setT(() => {
      if (state.editing?.id === source.id && drafts.get(source.id) === draft) editorSaveState('Saving…');
    }, 350);
    const request = (async () => {
      try {
        const response = await libraryFetch(`/api/items/${source.id}`, {
          method: 'POST',
          headers: {'Content-Type': 'application/json'},
          body: JSON.stringify(draft),
          inntakeDraft: true,
        });
        const result = await response.json();
        if (!response.ok) throw new Error(result.error || 'Could not save. Your draft is still here.');
        state.annotations[source.id] = result.item;
        if (result.source) replaceSources(state.sources.map(value => value.id === source.id ? result.source : value));
        if (drafts.get(source.id) === draft) drafts.delete(source.id);
        else if (drafts.has(source.id)) drafts.get(source.id).revision = result.item.revision;
        if (state.editing?.id === source.id) {
          state.editorRevision = result.item.revision;
          state.editorBaseline = editorSnapshot(result.item);
        }
        persistDrafts();
        if (state.editing?.id === source.id) editorSaveState(drafts.has(source.id) ? 'Waiting to save…' : 'Saved');
        actionStatus(result.warning || '');
        if (!refreshSavedPreview(source)) {
          updateFilters();
          render();
        }
        return true;
      } catch (error) {
        if (state.editing?.id === source.id) {
          editorSaveState(`${error.message} Retry saving, or copy your draft before loading the latest entry.`, true);
        }
        actionStatus('Changes are not saved yet. Your draft is retained; use Copy draft if you need to merge changes.');
        return false;
      } finally { clearT(savingNotice); }
    })();
    saveInFlight = request;
    const success = await request;
    if (saveInFlight === request) {
      saveInFlight = null;
      state.saving = false;
      if (saveBtn) saveBtn.disabled = false;
    }
    if (!success) return false;
    return drafts.has(source.id) ? saveDraft(source) : true;
  }

  async function prepareEditorNavigation(source) {
    await richEntry.flush();
    if (await saveDraft(source)) return true;
    // Keep unresolved text/metadata drafts durable before allowing navigation.
    if (drafts.has(source.id) && persistDrafts()) {
      actionStatus('Unsaved draft kept on this device. Reopen this entry to review it.');
      return true;
    }
    editorSaveState('Could not save or back up this draft. Keep this entry open or copy the draft before leaving.', true);
    return false;
  }

  async function closeEditor() {
    const transition = ++editorTransition;
    if (state.editing && !await prepareEditorNavigation(state.editing)) return false;
    if (transition !== editorTransition) return false;
    if (editor) editor.hidden = true;
    translation?.close();
    doc?.body?.classList.remove('editor-open');
    syncWorkspaceLayout();
    state.editing = null;
    state.editorBaseline = null;
    richEntry.reset();
    render();
    const entryMedia = query('#entry-media');
    if (entryMedia) { entryMedia.replaceChildren(); entryMedia.hidden = true; }
    return true;
  }

  for (const input of Object.values(currentFields())) listen(input, 'input', captureDraft);

  const editorCollectionPicker = query('#edit-collection-picker');
  const editorCollectionSearch = query('#edit-collection-search');
  listen(editorCollectionSearch, 'input', event => { event.stopPropagation(); filterEditorCollections(); });
  listen(editorCollectionSearch, 'change', event => event.stopPropagation());
  listen(editorCollectionSearch, 'keydown', event => {
    if (event.isComposing) return;
    if (event.key === 'Escape' && editorCollectionSearch.value) {
      event.preventDefault();
      event.stopPropagation();
      editorCollectionSearch.value = '';
      filterEditorCollections();
      return;
    }
    if (event.key === 'Enter') {
      event.preventDefault();
      event.stopPropagation();
      if (!editorCollectionSearch.value.trim()) return;
      const first = (query('#edit-collection-options') || query('#edit-collections'))?.querySelector('.check:not([hidden]) input[type="checkbox"]');
      if (!first) return;
      first.checked = !first.checked;
      const EventCtor = win?.Event || globalThis.Event;
      first.dispatchEvent(new EventCtor('change', {bubbles: true}));
      first.dispatchEvent(new EventCtor('input', {bubbles: true}));
    }
  });
  listen(editorCollectionPicker, 'toggle', () => {
    if (!editorCollectionSearch) return;
    if (editorCollectionPicker.open) {
      editorCollectionSearch.focus({preventScroll: true});
    } else if (editorCollectionSearch.value) {
      editorCollectionSearch.value = '';
      filterEditorCollections();
    }
  });
  listen(doc, 'pointerdown', event => {
    if (editorCollectionPicker && !editorCollectionPicker.contains(event.target)) editorCollectionPicker.open = false;
  });
  listen(editorCollectionPicker, 'keydown', event => {
    if (event.key === 'Escape' && editorCollectionPicker.open) {
      event.stopPropagation();
      editorCollectionPicker.open = false;
      editorCollectionPicker.querySelector('summary')?.focus();
    }
  });

  listen(query('#close-editor'), 'click', closeEditor);
  listen(query('#close-editor-bottom'), 'click', closeEditor);
  listen(query('#entry-context'), 'toggle', () => {
    if (query('#entry-context')?.open && state.editing) {
      showOverview(state.sources.find(source => source.id === state.editing.id) || state.editing);
    }
  });
  listen(query('#save-item'), 'click', async () => {
    if (!state.editing) return;
    captureDraft();
    await saveDraft(state.editing);
  });
  listen(doc, 'keydown', event => {
    if (event.key === 'Escape' && editor && !editor.hidden && !doc.querySelector('dialog[open]')) closeEditor();
  });
  listen(query('#edit-form'), 'submit', async event => {
    event.preventDefault();
    if (!state.editing) return;
    captureDraft();
    await saveDraft(state.editing);
  });

  listen(query('#copy-draft'), 'click', async () => {
    if (!state.editing) return;
    const data = drafts.get(state.editing.id) || itemData(state.editing);
    const text = [
      state.editing.title,
      ...Object.entries(data).filter(([key]) => key !== 'revision').map(([key, value]) => `${key}: ${value}`),
    ].join('\n\n');
    const saveStatus = query('#save-status');
    try {
      await nav.clipboard.writeText(text);
      if (saveStatus) saveStatus.textContent = 'Draft copied';
    } catch {
      if (saveStatus) saveStatus.textContent = 'Clipboard unavailable. Select and copy the fields manually.';
    }
  });

  listen(query('#reload-entry'), 'click', async () => {
    if (!state.editing || state.saving) return;
    if (drafts.has(state.editing.id) && !win.confirm('Discard this unsaved draft and load the latest saved entry? Use Copy draft first if you want to merge it.')) return;
    const id = state.editing.id;
    // Fetch successfully before discarding the draft.
    try {
      const response = await libraryFetch('/api/catalog', {cache: 'no-store'});
      if (!response.ok) throw new Error('Could not load the latest entry. Your draft is still here.');
      const catalog = await response.json();
      const source = catalog.sources.find(value => value.id === id);
      if (!source) throw new Error('The entry is unavailable. Your draft is still here.');
      drafts.delete(id);
      persistDrafts();
      state.annotations = catalog.items;
      replaceSources(catalog.sources);
      state.collectionParents = catalog.collectionParents || {};
      state.pinnedCollections = catalog.pinnedCollections || [];
      state.collectionAppearance = catalog.collectionAppearance || {};
      state.collectionOrder = catalog.collectionOrder || [];
      state.linkedPlaylists = catalog.youtubePlaylists || [];
      if (typeof updatePlaylistRefreshStatus === 'function') updatePlaylistRefreshStatus();
      if (typeof checkScheduledPlaylistRefresh === 'function') void checkScheduledPlaylistRefresh();
      state.collectionIcons = catalog.collectionIcons || {};
      state.collectionIconRevision = catalog.collectionIconsRevision ?? null;
      state.catalogVersion = catalog.version;
      await openEditor(source);
      updateFilters();
      render();
    } catch (error) { editorSaveState(error.message, true); }
  });

  function dispose() {
    clearT(autosaveTimer);
    richEntry.reset();
    for (const off of cleanups) off();
    cleanups.length = 0;
  }

  return {
    openEditor,
    applyImageCrop,
    refreshCleanEditor,
    editorSaveState,
    captureDraft,
    saveDraft,
    prepareEditorNavigation,
    closeEditor,
    showRecoveredDrafts,
    persistDrafts,
    renderCollectionChecks,
    filterEditorCollections,
    updateEditorCollections,
    checkedCollections,
    dispose,
  };
}
