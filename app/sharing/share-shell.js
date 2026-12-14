import {resolveServiceOrigin} from '../github/service-origin.js';
import {createWorkspaceNavigation} from '../viewer/viewer-navigation.js';
import {
  CATEGORIES,
  SHARED_DRAFTS_PREFIX,
  parseShareFragment,
  stripSecretFromLocation,
  saveLocalMountDescriptor,
} from './share-mounts.js';
import {
  createShareClient,
  resolveSharedItemCollection,
  loadSharedSessionState,
  mergeSharedPage,
  createOfflineWriteQueue,
  hasLegacyEdits,
} from './share-client.js';
import {el} from './share-owner-ui.js';

export function safeWebUrl(value) {
  if (!value) return null;
  try {
    const u = new URL(String(value));
    return ['http:', 'https:'].includes(u.protocol) && !u.username && !u.password ? u : null;
  } catch { return null; }
}

export function readFileAsBase64(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = String(reader.result || '');
      const comma = result.indexOf(',');
      resolve(comma >= 0 ? result.slice(comma + 1) : '');
    };
    reader.onerror = () => reject(new Error('Could not read selected file.'));
    reader.readAsDataURL(file);
  });
}

export function readFileAsDataUri(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ''));
    reader.onerror = () => reject(new Error('Could not read selected image.'));
    reader.readAsDataURL(file);
  });
}

export function initSharedView({shareClient: providedClient} = {}) {
  const $ = sel => document.querySelector(sel);
  const frag = parseShareFragment(location.hash);
  let activeToken = frag.token;
  let activeCollectionId = frag.collectionId;
  let invitation = frag.invitation;
  let readOnly = frag.readOnly;
  let sharedWorkspace = frag.workspace;
  const endpointOrigin = frag.endpoint || resolveServiceOrigin();
  stripSecretFromLocation(location, history);

  const clientForSelection = () => providedClient || createShareClient({origin: endpointOrigin, sharedWorkspace});
  let shareClient = clientForSelection();
  let state = null;
  let currentCollectionId = activeCollectionId;
  let editingSource = null;
  let editingItem = null;
  let activeCategory = '';
  let simulatedPendingState = null;
  const objectUrls = new Map();

  const authBar = $('#shared-auth-bar');
  const accessPrompt = $('#shared-access-prompt');
  const cardsEl = $('#cards');
  const more = $('#shared-more');
  let generation = 0;
  const rowsEl = $('#rows');
  const emptyEl = $('#empty');
  const countEl = $('#count');
  const statusEl = $('#action-status');
  const titleEl = $('#view-title');
  const searchEl = $('#search');
  const treeEl = $('#collection-tree');
  const editorEl = $('#editor');
  const captureDialog = $('#capture-dialog');
  const imageDialog = $('#image-viewer');
  // The shared page has its own drawer and no personal drag or search state.
  const inactive = () => false;
  createWorkspaceNavigation({
    $, editor: editorEl, isDraggingItem: inactive, isDraggingCollection: inactive,
    isTouchDragActive: inactive, isInlineCollectionSearchOpen: inactive, hasCancelCurrentDrag: inactive,
    arrangeCollectionColumns: inactive, scheduleTitleFit: () => {},
  });

  function revokeObjectUrls() {
    for (const attachment of objectUrls.values()) URL.revokeObjectURL(attachment.url);
    objectUrls.clear();
  }
  window.addEventListener('pagehide', revokeObjectUrls);
  // Two invitations can differ only by their fragment. Start a fresh session
  // when following another link in this tab, including a switch to read-only.
  window.addEventListener('hashchange', () => {
    revokeObjectUrls();
    document.body.hidden = true;
    location.reload();
  }, {once:true});

  function setStatus(msg) {
    if (!statusEl) return;
    statusEl.textContent = msg || '';
    statusEl.hidden = !msg;
  }

  const guestId = () => state?.guest?.githubUser?.id;

  function localScope() {
    const id = currentCollectionId || activeCollectionId || 'shared';
    return sharedWorkspace ? [sharedWorkspace, guestId(), id].join(':') : id;
  }

  function draftKey() { return SHARED_DRAFTS_PREFIX + localScope(); }

  function loadDrafts() {
    try { return JSON.parse(localStorage.getItem(draftKey()) || '{}'); } catch { return {}; }
  }

  function saveDraftLocal(itemId, draft) {
    const all = loadDrafts();
    if (draft === null) delete all[itemId];
    else all[itemId] = draft;
    try { localStorage.setItem(draftKey(), JSON.stringify(all)); } catch {}
  }

  async function resolveAttachmentObjectUrl(itemId, relPath) {
    const key = `${state.scope}:${currentCollectionId}:${itemId}:${relPath}`;
    if (objectUrls.has(key)) return objectUrls.get(key);
    const source = state.itemsData?.sources?.find(src => src.id === itemId);
    const col = resolveSharedItemCollection(state.collections, source, currentCollectionId);
    if (!col) throw new Error('This item is no longer in an accessible collection.');
    const {blob, safeInline, filename} = await shareClient.fetchSharedAttachment(state.scope, col.collection_id, itemId, relPath);
    const url = URL.createObjectURL(blob);
    objectUrls.set(key, {url, safeInline, filename});
    return objectUrls.get(key);
  }

  function renderAuthControls() {
    if (!authBar) return;
    authBar.replaceChildren();
    if (!state || (invitation && !state.authorized && !state.guest?.authenticated)) return;

    const badges = el('div', 'shared-auth-status');
    if (state.guest?.authenticated && state.guest?.githubUser) {
      const simSuffix = state.health?.simulated ? ' (Simulation)' : '';
      badges.append(el('span', 'hint', `Signed in as @${state.guest.githubUser.login}${simSuffix}`));
      badges.append(el('span', 'hint', state.canEdit ? ' · Editor access' : state.authorized ? ' · Read-only access' : ' · No collection access'));
      const signOutBtn = el('button', 'secondary-action', 'Sign out');
      signOutBtn.type = 'button';
      signOutBtn.addEventListener('click', async () => {
        await shareClient.guestLogout();
        await reloadSharedState();
      });
      authBar.append(badges, signOutBtn);
    } else {
      badges.append(el('span', 'hint', state.authorized ? 'Public read-only link' : 'Not signed in'));
      authBar.append(badges);
      if (!readOnly && (state.health?.simulated || state.health?.liveConfigured)) {
        const signInBtn = el('button', '', 'Sign in with GitHub to edit');
        signInBtn.type = 'button';
        signInBtn.addEventListener('click', startGuestLogin);
        authBar.append(signInBtn);
      }
    }

    if (state.authorized && currentCollectionId && state.health?.transport !== 'github-direct') {
      const mountBtn = el('button', 'secondary-action', 'Add to my library');
      mountBtn.type = 'button';
      mountBtn.addEventListener('click', addToMyLibrary);
      authBar.append(mountBtn);
    }

    if (!state.canEdit) return;
    if (sharedWorkspace && hasLegacyEdits(localStorage, currentCollectionId)) {
      authBar.append(el('span', 'hint', 'Older offline edits are on this device. Open your original invitation with the account you used to review and sync them.'));
    }
    const expectedUserId = guestId();
    const scope = localScope();
    const queue = createOfflineWriteQueue(localStorage, scope);
    const queued = queue.list();
    if (queued.length) {
      const retryBtn = el('button', 'secondary-action', `Sync ${queued.length} saved offline edit${queued.length === 1 ? '' : 's'}`);
      retryBtn.type = 'button';
      retryBtn.addEventListener('click', async () => {
        if (scope !== localScope() || !state.canEdit || retryBtn.disabled) return;
        retryBtn.disabled = true;
        setStatus('Reauthorizing and replaying saved edits…');
        const res = await queue.replayAll({shareClient, expectedUserId});
        retryBtn.disabled = false;
        if (scope !== localScope() || !state.canEdit) return;
        if (res.reauthRequired) {
          setStatus(res.error || 'Sign in again to sync saved edits.');
          renderAccessPrompt(res.error || 'Sign in again to sync saved edits.');
        } else if (res.error) {
          setStatus(res.error);
        } else {
          setStatus(`Synced ${res.completed} saved edit${res.completed === 1 ? '' : 's'}.`);
          await reloadSharedState();
        }
      });
      authBar.append(retryBtn);
    }
  }

  function selectionPath() {
    const selection = new URLSearchParams();
    if (currentCollectionId) selection.set('collection', currentCollectionId);
    if (invitation) selection.set('invite', 'editor');
    if (readOnly) selection.set('view', 'read');
    if (sharedWorkspace) selection.set('workspace', sharedWorkspace);
    const hash = selection.toString();
    return location.pathname + location.search + (hash ? '#' + hash : '');
  }

  async function startGuestLogin() {
    try {
      setStatus('Starting GitHub guest sign-in…');
      const start = await shareClient.startGuestGitHubAuth(selectionPath());
      if (start?.simulated && start?.state) {
        simulatedPendingState = start.state;
        renderAccessPrompt('Simulation mode · complete guest sign-in as @demo-editor:');
      } else if (start?.authorizeUrl) {
        location.assign(start.authorizeUrl);
      }
    } catch (err) {
      setStatus(err.message || 'Could not start GitHub guest sign-in.');
    }
  }

  async function completeSimulation(outcome) {
    if (!simulatedPendingState) return;
    try {
      const res = await shareClient.simulateGuestGitHubComplete(simulatedPendingState, outcome);
      simulatedPendingState = null;
      if (res?.status === 'cancelled') setStatus('Guest sign-in cancelled.');
      else setStatus(`Signed in as @${res?.githubUser?.login || 'demo-editor'} (Simulation).`);
      await reloadSharedState();
    } catch (err) {
      simulatedPendingState = null;
      setStatus(err.message || 'Simulated guest sign-in failed.');
    }
  }

  async function addToMyLibrary() {
    if (!state?.authorized || !currentCollectionId) return;
    setStatus('Creating local library shortcut…');
    try {
      const descriptor = await shareClient.getSharedMountDescriptor(state.scope, currentCollectionId);
      const endpoint = descriptor.sourceEndpoint || endpointOrigin || location.origin;
      const saved = saveLocalMountDescriptor(localStorage, descriptor, endpoint, null);
      // Also persist in recipient's own server mounts if same-origin loopback owner is active.
      try {
        await shareClient.saveLocalMount({descriptor, local_parent_id: null, operation_id: crypto.randomUUID()});
      } catch {}
      setStatus(`Added "${saved.collection_name}" to your library sidebar (live shortcut, same collection ID).`);
    } catch (err) {
      setStatus(err.message || 'Could not add shortcut to your library.');
    }
  }

  function renderAccessPrompt(customMessage = '') {
    if (!accessPrompt) return;
    accessPrompt.replaceChildren();
    const showPrompt = Boolean(!state?.authorized || simulatedPendingState || customMessage);
    accessPrompt.hidden = !showPrompt;
    if (!showPrompt) return;

    const msg = customMessage || state?.message || 'Enter a share link or sign in with GitHub.';
    accessPrompt.append(el('p', 'hint', msg));

    if (simulatedPendingState) {
      const approve = el('button', '', 'Approve as @demo-editor (Simulation)');
      approve.type = 'button';
      approve.addEventListener('click', () => completeSimulation('approve'));
      const cancel = el('button', 'secondary-action', 'Cancel');
      cancel.type = 'button';
      cancel.addEventListener('click', () => completeSimulation('cancel'));
      const fail = el('button', 'secondary-action', 'Simulate error');
      fail.type = 'button';
      fail.addEventListener('click', () => completeSimulation('error'));
      accessPrompt.append(approve, document.createTextNode(' '), cancel, document.createTextNode(' '), fail);
      return;
    }

    if (invitation) {
      if (!state?.guest?.authenticated && (state?.health?.simulated || state?.health?.liveConfigured)) {
        const signIn = el('button', '', 'Sign in with GitHub');
        signIn.type = 'button';
        signIn.addEventListener('click', startGuestLogin);
        accessPrompt.append(signIn);
      }
      return;
    }

    const form = el('form', 'share-row');
    const input = el('input');
    input.type = 'text';
    input.placeholder = 'Paste share link (#collection=...&token=...) or token';
    input.autocomplete = 'off';
    input.spellcheck = false;
    input.setAttribute('aria-label', 'Share link or token');
    const openBtn = el('button', '', 'Open shared collection');
    openBtn.type = 'submit';
    form.append(input, openBtn);
    form.addEventListener('submit', async event => {
      event.preventDefault();
      const raw = input.value.trim();
      if (!raw) return;
      if (raw.includes('#')) {
        const parsed = parseShareFragment(raw.slice(raw.indexOf('#')));
        if (parsed.collectionId) currentCollectionId = activeCollectionId = parsed.collectionId;
        activeToken = parsed.token;
        invitation = parsed.invitation;
        readOnly = parsed.readOnly;
        sharedWorkspace = parsed.workspace;
      } else {
        activeToken = raw;
        invitation = false;
        readOnly = true;
        sharedWorkspace = undefined;
      }
      shareClient = clientForSelection();
      history.replaceState(null, '', selectionPath());
      input.value = '';
      await reloadSharedState();
    });
    accessPrompt.append(form);

    if (!readOnly && (state?.health?.simulated || state?.health?.liveConfigured)) {
      const signInBtn = el('button', 'secondary-action', 'Sign in with GitHub');
      signInBtn.type = 'button';
      signInBtn.addEventListener('click', startGuestLogin);
      accessPrompt.append(signInBtn);
    }
  }

  function renderTree() {
    if (!treeEl) return;
    treeEl.replaceChildren();
    const list = el('ul');
    for (const col of state?.collections || []) {
      const li = el('li');
      const row = el('div', 'collection-row' + (col.collection_id === currentCollectionId ? ' selected' : ''));
      const btn = el('button', 'collection-chip', col.name);
      btn.type = 'button';
      btn.addEventListener('click', async () => {
        if (document.body.classList.contains('compact-navigation')) $('#navigation-toggle').click();
        if (currentCollectionId === col.collection_id) return;
        if (!editorEl.hidden) $('#close-editor').click();
        currentCollectionId = col.collection_id;
        activeCategory = '';
        searchEl.value = '';
        setStatus('');
        await reloadSharedState();
      });
      row.append(btn);
      li.append(row);
      list.append(li);
    }
    treeEl.append(list);
  }

  function renderCategories() {
    const nav = $('#categories');
    if (!nav) return;
    nav.replaceChildren();
    for (const [key, label] of [['', 'All'], ...CATEGORIES]) {
      const btn = el('button', '', label);
      btn.type = 'button';
      btn.setAttribute('aria-pressed', String(key === activeCategory));
      btn.addEventListener('click', () => {
        activeCategory = key;
        for (const option of nav.querySelectorAll('button')) option.setAttribute('aria-pressed', String(option === btn));
        renderItems();
      });
      nav.append(btn);
    }
  }

  function filteredSources() {
    const words = (searchEl?.value || '').toLowerCase().trim().split(/\s+/).filter(Boolean);
    const all = state?.itemsData?.sources || [];
    const items = state?.itemsData?.items || {};
    return all.filter(src => {
      const it = items[src.id] || {};
      if (activeCategory && it.category !== activeCategory) return false;
      if (!words.length) return true;
      const hay = [src.title, src.summary, src.url, it.notes, src.fullText, it.body].join(' ').toLowerCase();
      return words.every(w => hay.includes(w));
    });
  }

  function renderItems() {
    if (!cardsEl || !rowsEl) return;
    const sources = filteredSources();
    const items = state?.itemsData?.items || {};
    const canEdit = Boolean(state?.canEdit);
    $('.capture-desk').hidden = $('.toolbar').hidden = !state?.authorized;
    more.hidden = !state?.authorized || !state.itemsData?.next;

    $('#capture-open').disabled = !canEdit;
    $('#capture-open').hidden = !canEdit;
    $('#capture-paste').disabled = !canEdit;
    titleEl.textContent = state?.collection?.name || 'Shared collection';
    countEl.textContent = state?.authorized
      ? `${sources.length} ${sources.length === 1 ? 'item' : 'items'}${more.hidden ? '' : ' loaded'}${canEdit ? ' · Editor' : ' · Read-only'}`
      : 'Restricted';

    cardsEl.replaceChildren();
    rowsEl.replaceChildren();
    emptyEl.hidden = sources.length > 0 || !state?.authorized;
    if (!emptyEl.hidden) {
      const filtered = activeCategory || searchEl.value.trim();
      emptyEl.replaceChildren(
        el('h2', '', !more.hidden ? 'No matches in the items loaded so far.' : filtered ? 'No matching items.' : 'This shared collection has no items yet.'),
        el('p', 'hint', !more.hidden ? 'Load more to continue browsing.' : filtered ? 'Try another search or category.' : canEdit ? 'Use Add to contribute a link, note, image, or file.' : 'Sign in with GitHub if you have editor access.')
      );
    }

    for (const src of sources) {
      const it = items[src.id] || {};
      const card = el('article', 'card');
      card.dataset.sourceId = src.id;
      card.addEventListener('click', ev => {
        if (!ev.target.closest('button, a, summary, details')) openSharedEditor(src);
      });

      if (src.images?.length) {
        const media = el('div', 'card-media');
        const img = el('img', 'photo');
        img.alt = src.images[0].title || src.title;
        img.loading = 'lazy';
        resolveAttachmentObjectUrl(src.id, src.images[0].path).then(att => {
          if (att.safeInline) img.src = att.url;
        }).catch(() => {});
        media.append(img);
        card.append(media);
      }

      const meta = el('div', 'source');
      const web = safeWebUrl(src.url);
      meta.append(el('span', 'source-label', web ? web.hostname.replace(/^www\./, '') : (src.images?.length ? 'Image' : 'Note')));
      if (web) {
        const ext = el('a', 'external-link', '↗');
        ext.href = web.href;
        ext.target = '_blank';
        ext.rel = 'noopener noreferrer';
        meta.append(ext);
      }
      card.append(meta);

      const h2 = el('h2');
      const titleBtn = el('button', 'card-title', src.title);
      titleBtn.type = 'button';
      titleBtn.addEventListener('click', () => openSharedEditor(src));
      h2.append(titleBtn);
      card.append(h2);

      if (src.summary) card.append(el('p', 'summary', src.summary));
      if (it.notes) {
        const noteP = el('p', 'attached-note compact-note');
        noteP.append(el('span', 'note-label', 'Notes'), document.createTextNode(it.notes));
        card.append(noteP);
      }

      const footer = el('div', 'card-footer');
      const footerStart = el('div', 'card-footer-start');
      const catLabel = CATEGORIES.find(([k]) => k === it.category)?.[1] || 'No category';
      footerStart.append(el('span', 'category-label', catLabel));
      footer.append(footerStart);

      const itemCollection = resolveSharedItemCollection(state.collections, src, currentCollectionId, 'editor');
      if (canEdit && itemCollection) {
        const actions = el('span', 'item-actions');
        const editBtn = el('button', 'edit-button', 'Edit');
        editBtn.type = 'button';
        editBtn.addEventListener('click', () => openSharedEditor(src, 'edit'));
        const removeBtn = el('button', 'secondary-action', `Remove from ${itemCollection.name}`);
        removeBtn.type = 'button';
        removeBtn.addEventListener('click', () => removeMembership(src));
        actions.append(editBtn, removeBtn);
        footer.append(actions);
      }
      card.append(footer);
      cardsEl.append(card);
    }
  }

  async function removeMembership(src) {
    const it = state?.itemsData?.items?.[src.id];
    const col = resolveSharedItemCollection(state.collections, src, currentCollectionId, 'editor');
    if (!it?.revision || !col) return;
    const opId = crypto.randomUUID();
    if (navigator.onLine === false) {
      createOfflineWriteQueue(localStorage, localScope()).enqueue({
        operation_id: opId,
        kind: 'remove_membership',
        collectionId: col.collection_id,
        itemId: src.id,
        payload: {revision: it.revision},
        label: `Remove ${src.title} from ${col.name}`,
      });
      setStatus('Offline · removal queued safely with operation ID. Reauthorize when online to sync.');
      renderAuthControls();
      return;
    }
    try {
      setStatus(`Removing from ${col.name}…`);
      await shareClient.removeSharedMembership(col.collection_id, src.id, it.revision, opId, guestId());
      if (editingSource?.id === src.id) editorEl.hidden = true;
      await reloadSharedState();
      setStatus(`Removed from ${col.name}. Other memberships and the item remain preserved.`);
    } catch (err) {
      if (err.authRequired || err.forbidden) {
        setStatus('Session expired or access revoked. Sign in again.');
        await reloadSharedState();
      } else {
        setStatus(err.message || 'Could not remove membership.');
      }
    }
  }

  function openSharedEditor(src, mode = 'overview') {
    setStatus('');
    editingSource = src;
    editingItem = state?.itemsData?.items?.[src.id] || {};
    $('#editor-title').textContent = src.title;
    const overview = $('#entry-overview');
    const editForm = $('#edit-form');
    const editTab = $('#edit-tab');
    const overviewTab = $('#overview-tab');

    const canEdit = Boolean(state?.canEdit);
    editTab.hidden = !canEdit;
    const activeMode = canEdit && mode === 'edit' ? 'edit' : 'overview';
    overview.hidden = activeMode !== 'overview';
    editForm.hidden = activeMode !== 'edit';
    overviewTab.setAttribute('aria-pressed', String(activeMode === 'overview'));
    editTab.setAttribute('aria-pressed', String(activeMode === 'edit'));

    overview.replaceChildren();
    const web = safeWebUrl(src.url);
    if (web) {
      const a = el('a', 'sync-guide-link', 'Open link ↗');
      a.href = web.href;
      a.target = '_blank';
      a.rel = 'noopener noreferrer';
      overview.append(a);
    }
    if (src.images?.length) {
      const img = el('img', 'link-preview-image');
      img.alt = src.title;
      resolveAttachmentObjectUrl(src.id, src.images[0].path).then(att => {
        if (att.safeInline) {
          img.src = att.url;
          img.addEventListener('click', () => {
            if (!imageDialog) return;
            $('#viewer-image').src = att.url;
            $('#viewer-caption').textContent = src.title;
            imageDialog.showModal();
          });
        }
      }).catch(() => {});
      overview.append(img);
    }
    if (src.attachments?.length) {
      const attSection = el('div', 'source-links');
      attSection.append(el('h3', '', 'Attachments'));
      for (const att of src.attachments) {
        const dlBtn = el('button', 'secondary-action', `Download ${att.title || att.path.split('/').at(-1)}`);
        dlBtn.type = 'button';
        dlBtn.addEventListener('click', async () => {
          try {
            const fetched = await resolveAttachmentObjectUrl(src.id, att.path);
            const a = document.createElement('a');
            a.href = fetched.url;
            a.download = fetched.filename;
            document.body.append(a);
            a.click();
            a.remove();
          } catch (err) {
            setStatus(err.message || 'Could not download attachment.');
          }
        });
        attSection.append(dlBtn);
      }
      overview.append(attSection);
    }
    const noteText = src.fullText || editingItem.notes || src.summary || editingItem.body || '';
    if (noteText) overview.append(el('pre', 'preview-note', noteText));

    if (canEdit) {
      const drafts = loadDrafts();
      const draft = drafts[src.id];
      $('#edit-category').value = draft?.category ?? editingItem.category ?? '';
      $('#edit-core').checked = Boolean(draft?.core ?? editingItem.core);
      $('#edit-body').value = draft?.body ?? editingItem.body ?? src.fullText ?? '';
      $('#save-status').textContent = draft ? 'Saved offline draft ready' : 'Ready';
    }
    editorEl.hidden = false;
    document.body.classList.add('editor-open');
  }

  more.addEventListener('click', async () => {
    const current = generation, cursor = state?.itemsData?.next;
    if (!cursor || more.disabled) return;
    more.disabled = true;
    more.textContent = 'Loading…';
    try {
      const page = await shareClient.listSharedItems(state.scope, currentCollectionId, true, cursor);
      if (generation !== current) return;
      state.itemsData = mergeSharedPage(state.itemsData, page);
      renderItems();
    } catch (error) {
      if (generation !== current) return;
      if (error.authRequired || error.forbidden || error.conflict) await reloadSharedState();
      setStatus(error.message || 'Could not load more items.');
    } finally {
      more.disabled = false;
      more.textContent = 'Load more items';
    }
  });

  async function reloadSharedState(savedItem = null) {
    const current = ++generation;
    const previousGuest = guestId();
    revokeObjectUrls();
    try {
      const fresh = await loadSharedSessionState({
        shareClient,
        collectionId: currentCollectionId || activeCollectionId,
        token: activeToken,
        invitation,
        readOnly,
      });
      if (generation !== current) return;
      const data = fresh.itemsData;
      if (savedItem && fresh.canEdit && data?.next && !data.items[savedItem.id]) {
        const {source, item} = await shareClient.getSharedItem(fresh.scope, savedItem.collectionId, savedItem.id);
        if (generation !== current) return;
        fresh.itemsData = mergeSharedPage(data, {sources:[source], items:{[source.id]:item}, next:data.next});
      }
      state = fresh;
      if (state.collection?.collection_id) currentCollectionId = state.collection.collection_id;
    } catch (err) {
      if (generation !== current) return;
      state = {authorized: false, scope: 'none', canEdit: false, message: err.message || 'Could not load shared collection.'};
    }
    const changedAccount = previousGuest != null && previousGuest !== guestId();
    if (changedAccount) {
      $('#capture-form')?.reset();
      if (captureDialog?.open) captureDialog.close();
      $('#edit-body').value = '';
    }
    if ((!state?.canEdit || changedAccount) && editingSource) {
      editorEl.hidden = true;
      editingSource = null;
      editingItem = null;
      document.body.classList.remove('editor-open');
    }
    renderAuthControls();
    renderAccessPrompt();
    renderTree();
    renderCategories();
    renderItems();
  }

  $('#close-editor')?.addEventListener('click', () => {
    editorEl.hidden = true;
    editingSource = editingItem = null;
    document.body.classList.remove('editor-open');
  });
  $('#overview-tab')?.addEventListener('click', () => {
    if (editingSource) openSharedEditor(editingSource, 'overview');
  });
  $('#edit-tab')?.addEventListener('click', () => {
    if (editingSource && state?.canEdit) openSharedEditor(editingSource, 'edit');
  });
  $('#viewer-close')?.addEventListener('click', () => imageDialog?.close());

  $('#edit-form')?.addEventListener('submit', async event => {
    event.preventDefault();
    if (!editingSource || !state?.canEdit || $('#save-item').disabled) return;
    const col = resolveSharedItemCollection(state.collections, editingSource, currentCollectionId, 'editor');
    if (!col) return;
    const patch = {
      revision: editingItem.revision,
      category: $('#edit-category').value,
      core: $('#edit-core').checked,
      body: $('#edit-body').value,
    };
    const opId = crypto.randomUUID();
    if (navigator.onLine === false) {
      saveDraftLocal(editingSource.id, {...patch, operation_id: opId});
      createOfflineWriteQueue(localStorage, localScope()).enqueue({
        operation_id: opId,
        kind: 'update',
        collectionId: col.collection_id,
        itemId: editingSource.id,
        payload: patch,
        label: `Edit ${editingSource.title}`,
      });
      $('#save-status').textContent = 'Offline · draft saved safely with operation ID';
      renderAuthControls();
      return;
    }
    const submitted = editingSource;
    const controls = [...event.currentTarget.elements];
    controls.forEach(control => { control.disabled = true; });
    try {
      $('#save-status').textContent = 'Saving…';
      await shareClient.updateSharedItem(col.collection_id, submitted.id, patch, opId, guestId());
      if (editingSource === submitted) saveDraftLocal(submitted.id, null);
      await reloadSharedState({id:submitted.id, collectionId:col.collection_id});
      const updated = state.itemsData?.sources?.find(s => s.id === submitted.id);
      if (updated && editingSource === submitted) {
        openSharedEditor(updated, 'edit');
        $('#save-status').textContent = 'Saved';
      }
    } catch (err) {
      if (editingSource === submitted) {
        saveDraftLocal(submitted.id, {...patch, operation_id: opId});
        $('#save-status').textContent = err.message || 'Could not save changes.';
      }
      if (err.authRequired || err.forbidden) await reloadSharedState();
    } finally {
      controls.forEach(control => { control.disabled = false; });
    }
  });

  $('#shared-upload-attachment')?.addEventListener('change', async event => {
    const file = event.target.files?.[0];
    if (!file || !editingSource || !state?.canEdit) return;
    const col = resolveSharedItemCollection(state.collections, editingSource, currentCollectionId, 'editor');
    if (!col) return;
    const opId = crypto.randomUUID(), submitted = editingSource, actor = guestId();
    try {
      const content_base64 = await readFileAsBase64(file);
      if (editingSource !== submitted || actor !== guestId()) return;
      const payload = {filename: file.name, content_base64, revision: editingItem.revision};
      if (navigator.onLine === false) {
        createOfflineWriteQueue(localStorage, localScope()).enqueue({
          operation_id: opId,
          kind: 'attachment',
          collectionId: col.collection_id,
          itemId: editingSource.id,
          payload,
          label: `Upload ${file.name}`,
        });
        setStatus('Offline · attachment queued safely with operation ID.');
        renderAuthControls();
        return;
      }
      setStatus(`Uploading ${file.name}…`);
      await shareClient.uploadSharedAttachment(col.collection_id, submitted.id, payload, opId, actor);
      await reloadSharedState({id:submitted.id, collectionId:col.collection_id});
      const updated = state.itemsData?.sources?.find(s => s.id === submitted.id);
      if (updated && editingSource === submitted) openSharedEditor(updated, 'overview');
      setStatus(`Attached ${file.name}.`);
    } catch (err) {
      setStatus(err.message || 'Could not upload attachment.');
    } finally {
      event.target.value = '';
    }
  });

  $('#capture-open')?.addEventListener('click', () => {
    if (!state?.canEdit) return;
    $('#capture-status').textContent = '';
    captureDialog?.showModal();
  });
  $('#capture-close')?.addEventListener('click', () => captureDialog?.close());
  $('#capture-form')?.addEventListener('submit', async event => {
    event.preventDefault();
    if (!state?.canEdit || !currentCollectionId) return;
    const form = event.currentTarget, actor = guestId(), destination = currentCollectionId;
    const url = form.elements.url.value.trim();
    const title = form.elements.title.value.trim();
    const note = form.elements.note.value.trim();
    const category = form.elements.category.value;
    const file = form.elements.file?.files?.[0] || null;
    const payload = {id: crypto.randomUUID()};
    if (title) payload.title = title;
    if (url) payload.url = url;
    if (note) payload.note = note;
    if (category) payload.category = category;
    if (file) {
      if (['image/png', 'image/jpeg', 'image/gif', 'image/webp'].includes(file.type) && !url) {
        payload.image = await readFileAsDataUri(file);
      } else {
        payload.attachment = {filename: file.name, content_base64: await readFileAsBase64(file)};
      }
    }
    if (actor !== guestId() || destination !== currentCollectionId || !state.canEdit) return;
    const opId = crypto.randomUUID();
    if (navigator.onLine === false) {
      createOfflineWriteQueue(localStorage, localScope()).enqueue({
        operation_id: opId,
        kind: 'create',
        collectionId: currentCollectionId,
        payload,
        label: title || url || file?.name || 'New shared item',
      });
      $('#capture-status').textContent = 'Offline · saved locally with operation ID. Sync when back online.';
      renderAuthControls();
      return;
    }
    try {
      $('#capture-status').textContent = 'Saving…';
      await shareClient.createSharedItem(currentCollectionId, payload, opId, actor);
      form.reset();
      captureDialog.close();
      await reloadSharedState({id:payload.id, collectionId:currentCollectionId});
      setStatus('Item added to shared collection.');
    } catch (err) {
      $('#capture-status').textContent = err.message || 'Could not save item.';
      if (err.authRequired || err.forbidden) await reloadSharedState();
    }
  });

  searchEl?.addEventListener('input', renderItems);
  for (const [key, , label] of CATEGORIES) {
    const opt = el('option', '', label);
    opt.value = key;
    $('#edit-category')?.append(opt);
    $('#capture-category')?.append(opt.cloneNode(true));
  }

  reloadSharedState();
}

if (typeof document !== 'undefined' && document.documentElement?.hasAttribute('data-shared-shell')) {
  initSharedView();
}
