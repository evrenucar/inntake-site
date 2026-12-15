import {downloadCopy, setupCollectionExports} from './collection-export-ui.js';
import {collectionSearchRows, matchingCollections} from './collection-search.js';
import {setupEncryptedBackup} from './encrypted-backup-ui.js';
import {setupAddressSettings} from './address-settings.js';

// Keep account details, notes and collection names out of the search index.
const destinations = [
  ['Library style', '#library-style', 'appearance colors theme motion'],
  ['Save from the address bar', '#address-capture-settings', 'library shortcut capture links url ask save immediately device override default collection'],
  ['Video title language', '#video-title-language', 'library youtube translation'],
  ['Playlist collections', '#playlist-collection-settings', 'library youtube play collection queue videos'],
  ['Playlist auto-refresh', '#playlist-refresh-schedule', 'library youtube schedule'],
  ['Refresh library', '#refresh', 'library data reload'],
  ['Full ZIP backup', '#backup-download', 'library download export'],
  ['Encrypted backup', '#encrypted-backup', 'recovery key verify unlock download private archive'],
  ['Readable Markdown copy', '#markdown-library', 'backup export all obsidian vault download'],
  ['Export collections', '#collection-export', 'backup subcollection pdf print html png image markdown obsidian zip'],
  ['Import backup', '#backup-import', 'restore zip json'],
  ['Local folder', '#folder-sync-panel', 'sync icloud permission reconnect automatic'],
  ['Google Drive', '#gdrive-sync-panel', 'sync account connect sign in'],
  ['GitHub', '#github-sync-panel', 'sync repository account connect sign in'],
  ['Compare playlist settings', '#playlist-comparison', 'sync check devices diagnostic'],
  ['Shared collections', '#settings-sharing-panel', 'sharing links access manage revoke'],
  ['Report an issue', '#settings-report', 'about support feedback bug version'],
];
const searchRows = collectionSearchRows(destinations.map(([label]) => label), label => {
  const [, , keywords] = destinations.find(([name]) => name === label);
  return [keywords, label];
}).map((row, i) => ({...row, selector: destinations[i][1]}));

export function settingsMatches(text) {
  return text.trim() ? matchingCollections(searchRows, text) : [];
}

// A local comparison of the playlist switches only. This deliberately ignores
// all item content, provider details, sort order and unrelated collections.
export async function playlistComparison(names) {
  const enabled = [...new Set(names)].sort();
  if (!enabled.length) return 'No playlist collections enabled.';
  const input = new TextEncoder().encode(JSON.stringify(enabled));
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', input));
  const code = Array.from(hash.slice(0, 6), byte => byte.toString(16).padStart(2, '0')).join('').toUpperCase();
  return enabled.length + (enabled.length === 1 ? ' playlist' : ' playlists') + ' · ' + code.match(/.{4}/g).join(' ');
}

export function enableBackdropDismiss(dialog, canClose = () => true) {
  if (!dialog || 'closedBy' in dialog) return;
  // Older browsers retarget backdrop clicks to the dialog element itself.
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

export function preferredVideoTitleLanguage(storage = globalThis.localStorage) {
  try {
    const value = storage?.getItem('inntake-video-title-language');
    return ['en', 'tr', 'es', 'de', 'fr', 'ja'].includes(value) ? value : 'en';
  } catch { return 'en'; }
}

export function activateSettingsSection(section, settingsDialog = globalThis.document?.querySelector('#settings-dialog')) {
  const panes = [...(settingsDialog?.querySelectorAll('.settings-pane[data-settings-pane]') || [])];
  if (!panes.length) return false;
  const active = panes.find(pane => pane.dataset.settingsPane === section) ||
    panes.find(pane => pane.dataset.settingsPane === 'appearance') || panes[0];
  for (const pane of panes) {
    if (!pane.hidden && pane !== active) pane.dispatchEvent?.(new Event('inntake-leave-settings'));
    pane.hidden = pane !== active;
  }
  for (const button of settingsDialog.querySelectorAll('#settings-nav button[data-settings-section]')) {
    if (button.dataset.settingsSection === active.dataset.settingsPane) button.setAttribute('aria-current', 'page');
    else button.removeAttribute('aria-current');
  }
  const content = settingsDialog.querySelector?.('.settings-panes');
  if (content) content.scrollTop = 0;
  const search = settingsDialog.querySelector?.('#settings-search');
  if (search && section !== 'search') search.value = '';
  return true;
}

export function jumpToSettingsSection(selector, settingsDialog = globalThis.document?.querySelector('#settings-dialog')) {
  const target = settingsDialog?.querySelector(selector);
  if (!target || target.hidden) return false;
  const pane = target.closest?.('.settings-pane[data-settings-pane]');
  if (pane) activateSettingsSection(pane.dataset.settingsPane, settingsDialog);
  if (target.tagName === 'DETAILS') target.open = true;
  else { const panel = target.closest?.('details'); if (panel) panel.open = true; }
  target.scrollIntoView?.({behavior: globalThis.matchMedia?.('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth', block: 'start'});
  return true;
}

export function createSettingsController({
  $,
  element,
  storage,
  state,
  isReadOnly = () => globalThis.inntakeViewerCapabilities?.readOnly === true,
  browserLocalViewer = false,
  libraryFetch,
  loadCatalog = async () => {},
  loadShareModule,
  getServerCapabilities = () => null,
  setCsrfToken,
  getCanonicalConnectController = () => null,
  collectionNames = () => [],
  sortedCollections = collectionNames,
  collectionPath = name => (name ? [name] : []),
  drafts, itemData, itemCollections,
  collectionIconNode = () => null,
  actionStatus = () => {},
  successStatus = () => {},
  document: doc = globalThis.document,
  window: win = globalThis.window,
  location: loc = globalThis.location,
  navigator: nav = globalThis.navigator,
  history: hist = globalThis.history,
} = {}) {
  const query = $ || (selector => doc?.querySelector?.(selector) || null);
  const settingsDialog = query('#settings-dialog');
  const videoTitleLanguageSelect = query('#video-title-language');
  const cleanups = [];
  const listen = (target, type, fn, opts) => {
    if (!target?.addEventListener) return;
    target.addEventListener(type, fn, opts);
    cleanups.push(() => target.removeEventListener?.(type, fn, opts));
  };
  const refreshExports = browserLocalViewer ? setupCollectionExports({
    query, doc, win, listen, state, sortedCollections, collectionPath, itemData, itemCollections,
    drafts, libraryFetch, isReadOnly,
  }) : null;

  const refreshAddressSettings = browserLocalViewer && !isReadOnly() && !new URLSearchParams(loc?.search).has('library')
    ? setupAddressSettings({query, storage, state, listen, win, libraryFetch, loadCatalog, sortedCollections, collectionPath, element})
    : null;

  if (videoTitleLanguageSelect) {
    videoTitleLanguageSelect.value = preferredVideoTitleLanguage(storage);
    listen(videoTitleLanguageSelect, 'change', event => {
      try { storage?.setItem('inntake-video-title-language', event.target.value); }
      catch {
        videoTitleLanguageSelect.value = preferredVideoTitleLanguage(storage);
        actionStatus('Could not save the video title language on this device.');
      }
    });
  }

  function syncSettingsNavVisibility() {
    if (!settingsDialog) return;
    for (const button of settingsDialog.querySelectorAll('#settings-nav button[data-settings-target]')) {
      const target = settingsDialog.querySelector(button.dataset.settingsTarget);
      button.hidden = !target || target.hidden;
    }
  }

  listen(query('#settings-open'), 'click', () => {
    if (videoTitleLanguageSelect) videoTitleLanguageSelect.value = preferredVideoTitleLanguage(storage);
    syncSettingsNavVisibility();
    activateSettingsSection('appearance', settingsDialog);
    settingsDialog?.showModal();
  });
  listen(query('#settings-close'), 'click', () => settingsDialog?.close());

  function showSection(section) {
    activateSettingsSection(section, settingsDialog);
    if (section === 'library') refreshAddressSettings?.();
    if (section === 'backup') refreshExports?.();
    if (section === 'sharing') void renderSettingsSharingPanel();
  }

  listen(query('#settings-nav'), 'click', event => {
    const button = event.target?.closest?.('button[data-settings-target]');
    if (!button) return;
    if (button.dataset.settingsSection) showSection(button.dataset.settingsSection);
    else jumpToSettingsSection(button.dataset.settingsTarget, settingsDialog);
  });

  listen(settingsDialog, 'inntake-settings-section', event => {
    if (typeof event.detail === 'string') showSection(event.detail);
  });

  const search = query('#settings-search'), matches = query('#settings-matches');
  if (search && matches && !isReadOnly()) {
    search.hidden = false;
    let previous = 'appearance';
    const reset = () => {
      activateSettingsSection(previous, settingsDialog);
      matches.replaceChildren();
    };
    listen(search, 'input', () => {
      const active = settingsDialog.querySelector('.settings-pane:not([hidden])')?.dataset.settingsPane;
      if (active && active !== 'search') previous = active;
      if (!search.value.trim()) { reset(); return; }
      const results = [];
      for (const {name, selector} of settingsMatches(search.value)) {
        const target = query(selector);
        const pane = target?.closest('.settings-pane')?.dataset.settingsPane;
        if (!pane) continue;
        if (selector === '#collection-export') {
          if (!refreshExports || !collectionNames().length) continue;
        } else if (target.hidden) continue;
        const nav = query('#settings-nav [data-settings-section="' + pane + '"]');
        if (!nav || nav.hidden) continue;
        const button = element('button', 'settings-match', name);
        button.type = 'button';
        button.append(element('small', '', nav.textContent.trim()));
        button.addEventListener('click', () => {
          showSection(pane);
          if (!jumpToSettingsSection(selector, settingsDialog)) return;
          const focus = target.matches('button, input, select, a') ? target :
            target.querySelector('summary, button:not([disabled]), input:not([hidden]), select, a');
          (focus || query('#settings-title'))?.focus({preventScroll:true});
        });
        results.push(button);
      }
      matches.replaceChildren(...results);
      query('#settings-search-status').textContent = results.length
        ? results.length + (results.length === 1 ? ' setting' : ' settings') : 'No settings found. Try a different word.';
      activateSettingsSection('search', settingsDialog);
    });
    listen(settingsDialog, 'keydown', event => {
      if (!search.value || event.isComposing) return;
      const buttons = [...matches.children];
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        reset();
        search.focus();
      } else if (event.target === search && event.key === 'Enter') {
        event.preventDefault();
        buttons[0]?.click();
      } else if ((event.target === search || buttons.includes(event.target)) &&
          ['ArrowDown','ArrowUp'].includes(event.key)) {
        event.preventDefault();
        const index = buttons.indexOf(event.target) + (event.key === 'ArrowDown' ? 1 : -1);
        (buttons[index] || search).focus();
      }
    });
  }

  function openSettingsAt(section = 'appearance') {
    if (isReadOnly() || !settingsDialog) return;
    if (videoTitleLanguageSelect) videoTitleLanguageSelect.value = preferredVideoTitleLanguage(storage);
    syncSettingsNavVisibility();
    showSection(section);
    if (!settingsDialog.open) settingsDialog.showModal();
  }

  listen(query('#sync-indicator'), 'click', () => {
    if (isReadOnly()) return;
    openSettingsAt('sync');
    if (query('#sync-indicator')?.dataset?.state === 'permission') {
      const panel = query('#folder-sync-panel');
      if (panel) panel.open = true;
      query('#folder-sync-reconnect')?.focus?.();
    }
  });

  function sharedCollectionUrl(name, repo) {
    const url = browserLocalViewer ? new URL(loc.pathname, loc.origin) : new URL('https://inntake.app/app/');
    url.searchParams.set('library', String(repo).toLowerCase());
    url.searchParams.set('collection', name);
    return url.href;
  }

  async function renderSettingsSharingPanel() {
    const list = query('#settings-sharing-list');
    if (!list) return;
    list.replaceChildren(element('p', 'hint', 'Loading shared collections…'));
    const cards = [];

    try {
      const pubs = typeof win?.__inntakeListPublications === 'function' ? await win.__inntakeListPublications() : [];
      const activePubs = pubs.filter(row => row.state !== 'stopped');
      for (const pub of activePubs) {
        const card = element('div', 'settings-sharing-card');
        const row = element('div', 'settings-sharing-row');
        const title = element('span', 'settings-sharing-title');
        title.append(collectionIconNode(pub.name), element('span', '', pub.name));
        const badge = element('span', 'settings-sharing-badge', pub.state === 'published' ? 'Unlisted link' : pub.state);
        badge.dataset.state = pub.state;
        row.append(title, badge);
        card.append(row);
        const subPath = collectionNames().includes(pub.name) ? collectionPath(pub.name).join(' / ') : pub.name;
        card.append(element('p', 'hint', `${subPath}${pub.repoFullName ? ' · ' + pub.repoFullName : ''}${pub.publishedAt ? ' · Updated ' + new Date(pub.publishedAt).toLocaleString() : ''}`));
        const actions = element('div', 'settings-sharing-actions');
        if (pub.url) {
          const copy = element('button', 'secondary-action', 'Copy link');
          copy.type = 'button';
          copy.addEventListener('click', async () => {
            try { await nav.clipboard.writeText(pub.url); successStatus('Share link copied.'); }
            catch { actionStatus('Open Manage to copy this link.'); }
          });
          actions.append(copy);
          const openLink = element('a', 'secondary-action', 'Open ↗');
          openLink.href = pub.url;
          openLink.target = '_blank';
          openLink.rel = 'noopener noreferrer';
          actions.append(openLink);
        }
        if (typeof win?.__inntakeOpenPublication === 'function' && collectionNames().includes(pub.name)) {
          const manage = element('button', 'secondary-action', 'Manage');
          manage.type = 'button';
          manage.addEventListener('click', () => { settingsDialog?.close(); void openShareDialog(pub.name, pub.provider); });
          actions.append(manage);
        }
        if (typeof win?.__inntakeStopPublication === 'function') {
          const stopBtn = element('button', 'delete-action', 'Delete shared version');
          stopBtn.type = 'button';
          stopBtn.addEventListener('click', async () => {
            stopBtn.disabled = true;
            stopBtn.textContent = 'Removing…';
            try {
              await win.__inntakeStopPublication(pub.rootId, pub.provider);
              await loadCatalog(true);
              await renderSettingsSharingPanel();
              successStatus(`Stopped sharing “${pub.name}”.`);
            } catch (error) {
              stopBtn.disabled = false;
              stopBtn.textContent = 'Delete shared version';
              actionStatus(error.message || 'Could not stop sharing.');
            }
          });
          actions.append(stopBtn);
        }
        card.append(actions);
        cards.push(card);
      }
    } catch {}

    for (const [name, repo] of Object.entries(state.currentSharedRepositories || {})) {
      const card = element('div', 'settings-sharing-card');
      const row = element('div', 'settings-sharing-row');
      const title = element('span', 'settings-sharing-title');
      title.append(collectionIconNode(name), element('span', '', name));
      const badge = element('span', 'settings-sharing-badge', 'Collaborative repo');
      badge.dataset.state = 'collaborative';
      row.append(title, badge);
      card.append(row);
      card.append(element('p', 'hint', `GitHub repository: ${repo} · Collaborators with GitHub repo access can edit.`));
      const actions = element('div', 'settings-sharing-actions');
      const openBtn = element('a', 'secondary-action', 'Open shared view ↗');
      openBtn.href = sharedCollectionUrl(name, repo);
      actions.append(openBtn);
      if (state.browserSharingAvailable) {
        const manage = element('button', 'secondary-action', 'Manage collaborators');
        manage.type = 'button';
        manage.addEventListener('click', async () => {
          settingsDialog?.close();
          try {
            await openCollectionAccess(name);
          } catch (err) { actionStatus(err.message || 'Could not open collaborator controls.'); }
        });
        actions.append(manage);
      }
      const revoke = element('button', 'delete-action', 'Revoke link');
      revoke.type = 'button';
      revoke.addEventListener('click', async () => {
        revoke.disabled = true;
        try {
          const res = await libraryFetch('/api/collections', {
            method: 'POST',
            headers: {'Content-Type': 'application/json'},
            body: JSON.stringify({action: 'revokeSharedRepo', name, revision: state.collectionIconRevision}),
          });
          const body = await res.json();
          if (!res.ok) throw Error(body.error || 'Could not revoke shared link.');
          await loadCatalog(true);
          await renderSettingsSharingPanel();
          successStatus(`Removed shared repository link for “${name}”.`);
        } catch (err) {
          revoke.disabled = false;
          actionStatus(err.message || 'Could not revoke shared link.');
        }
      });
      actions.append(revoke);
      card.append(actions);
      cards.push(card);
    }

    try {
      const mounts = JSON.parse(storage?.getItem('inntake-collection-mounts-v1') || '[]');
      if (Array.isArray(mounts)) {
        for (const mount of mounts) {
          if (!mount?.collection_id || !mount?.collection_name) continue;
          const card = element('div', 'settings-sharing-card');
          const row = element('div', 'settings-sharing-row');
          const title = element('span', 'settings-sharing-title', mount.collection_name);
          const badge = element('span', 'settings-sharing-badge', mount.role ? `Collaborative (${mount.role})` : 'Collaborative');
          badge.dataset.state = 'collaborative';
          row.append(title, badge);
          card.append(row);
          card.append(element('p', 'hint', `Shared with you · ID ${mount.collection_id}`));
          const actions = element('div', 'settings-sharing-actions');
          const removeMount = element('button', 'delete-action', 'Remove access');
          removeMount.type = 'button';
          removeMount.addEventListener('click', () => {
            const next = mounts.filter(m => m.collection_id !== mount.collection_id);
            storage?.setItem('inntake-collection-mounts-v1', JSON.stringify(next));
            void renderSettingsSharingPanel();
            successStatus(`Removed shared collection “${mount.collection_name}”.`);
          });
          actions.append(removeMount);
          card.append(actions);
          cards.push(card);
        }
      }
    } catch {}

    list.replaceChildren();
    if (!cards.length) {
      list.append(element('p', 'hint', 'No shared collections yet. Use the ⋯ menu on any collection in the sidebar to share an unlisted link or collaborate.'));
    } else {
      list.append(...cards);
    }
  }

  listen(win, 'inntake-metadata-saved', () => {
    if (settingsDialog?.open) void renderSettingsSharingPanel();
  });

  const backupDownload = query('#backup-download');
  const backupRestore = query('#backup-restore');
  const backupStatus = query('#backup-status');

  const comparison = query('#playlist-comparison');
  if (comparison && !isReadOnly() && win?.crypto?.subtle) {
    comparison.hidden = false;
    const result = query('#playlist-comparison-result');
    let request = 0;
    const clear = () => { request++; result.textContent = ''; };
    listen(settingsDialog, 'close', clear);
    listen(comparison.closest('[data-settings-pane]'), 'inntake-leave-settings', clear);
    listen(query('#playlist-comparison-check'), 'click', async () => {
      const id = ++request;
      if (!state.catalogAvailable || state.organizing) {
        result.textContent = 'Wait for the library to finish loading and saving, then check again.';
        return;
      }
      const snapshot = state.playlistCollections;
      try {
        const summary = await playlistComparison(snapshot);
        if (id !== request) return;
        result.textContent = snapshot === state.playlistCollections
          ? (win.inntakeVersion ? 'v' + win.inntakeVersion + ' · ' : '') + summary
          : 'Settings changed. Check again.';
      } catch {
        if (id === request) result.textContent = 'Could not compare settings on this device.';
      }
    });
  }

  function checkSaved() {
    if (state.saving || state.captureSaving || drafts?.size) throw Error('Finish saving your edits before continuing.');
  }
  async function exportZip() {
    checkSaved();
    const response = await libraryFetch('/api/backup.zip');
    if (!response.ok) {
      const error = await response.json().catch(() => null);
      throw new Error(error?.error || 'Could not export this library.');
    }
    return response.blob();
  }
  async function importZip(file, type) {
    const response = await libraryFetch('/api/restore', {
      method: 'POST', headers: {'Content-Type': type}, body: file,
    });
    const result = await response.json().catch(() => null);
    if (!response.ok || !Number.isSafeInteger(result?.added)) throw new Error(result?.error || 'Could not import this backup.');
    await loadCatalog(true);
    return result.added ? `Imported ${result.added} ${result.added === 1 ? 'item' : 'items'}.` : 'No new items to import.';
  }

  if (browserLocalViewer && !isReadOnly() && backupDownload) {
    const clearBackup = setupEncryptedBackup({query, doc, win, listen, dialog:settingsDialog, exportZip, importZip, checkSaved});
    if (clearBackup) cleanups.push(clearBackup);
    let exportingBackup = false;
    listen(backupDownload, 'click', async event => {
      event.preventDefault();
      if (exportingBackup) return;
      exportingBackup = true;
      if (backupStatus) backupStatus.textContent = 'Preparing ZIP backup…';
      try {
        downloadCopy(doc, await exportZip(), 'library', 'zip');
        if (backupStatus) backupStatus.textContent = 'ZIP download started.';
      } catch (error) { if (backupStatus) backupStatus.textContent = error.message; }
      finally { exportingBackup = false; }
    });
  }

  listen(backupRestore, 'change', async () => {
    const file = backupRestore.files[0];
    if (!file) return;
    const type = /\.json$/i.test(file.name) || file.type === 'application/json' ? 'application/json' : 'application/zip';
    backupRestore.disabled = true;
    if (backupStatus) backupStatus.textContent = 'Importing backup…';
    try {
      const message = await importZip(file, type);
      if (backupStatus) backupStatus.textContent = message;
    } catch (error) { if (backupStatus) backupStatus.textContent = error.message; }
    finally {
      backupRestore.disabled = false;
      backupRestore.value = '';
    }
  });

  if (settingsDialog) enableBackdropDismiss(settingsDialog);

  const macSync = query('#mac-sync');
  async function refreshMacSync() {
    if (!macSync || isReadOnly()) return;
    try {
      const response = await libraryFetch('/api/workspace-sync');
      if (!response.ok) { macSync.hidden = true; return; }
      const {remote, connected, status, conflict} = await response.json();
      const states = {conflict, waiting: 'Changes saved locally. Sync will retry.', syncing: 'Syncing…'};
      const statusEl = query('#mac-sync-status');
      if (statusEl) statusEl.textContent = connected ? (states[status] || 'Automatic sync is on.') : '';
      macSync.hidden = !remote;
      if (getServerCapabilities()?.accessServer) macSync.querySelector('summary').textContent = 'Existing GitHub sync';
      if (remote) query('#mac-sync-repo').textContent = new URL(remote).pathname.slice(1).replace(/\.git$/, '') + ' · inntake-library';
    } catch { macSync.hidden = true; }
  }

  if (macSync && !isReadOnly()) {
    listen(query('#settings-open'), 'click', refreshMacSync);
    let appBound = false;
    listen(win, 'inntake-sync-state', () => {
      const bound = Boolean(getCanonicalConnectController()?.getStatus()?.binding?.bound);
      if (bound === appBound) return;
      appBound = bound;
      if (settingsDialog?.open) refreshMacSync();
    });
    listen(query('#mac-sync-now'), 'click', async event => {
      const button = event.currentTarget;
      const status = query('#mac-sync-status');
      button.disabled = true;
      if (status) status.textContent = 'Syncing…';
      try {
        const response = await libraryFetch('/api/workspace-sync', {
          method: 'POST', headers: {'Content-Type': 'application/json'}, body: '{}',
        });
        const result = await response.json();
        if (!response.ok) throw new Error(result.error || 'Sync failed. Try again.');
        if (status) status.textContent = 'Up to date.';
        await loadCatalog(true);
      } catch (error) { if (status) status.textContent = error.message; }
      finally { button.disabled = false; }
    });
  }

  listen(query('#share-dialog-close'), 'click', () => query('#share-dialog')?.close());

  async function openShareDialog(collectionName, provider) {
    if (isReadOnly()) return;
    if (browserLocalViewer && win?.__inntakeOpenPublication) {
      const editors = state.browserSharingAvailable ? id => openCollectionAccess(collectionName, id) : null;
      return win.__inntakeOpenPublication(collectionName, provider, editors);
    }
    return openCollectionAccess(collectionName);
  }

  async function openCollectionAccess(collectionName, collectionId = state.collectionIds[collectionName] || null) {
    if (isReadOnly()) return;
    if (!state.browserSharingAvailable) { actionStatus('Collection sharing is not available on this connection.'); return; }
    const mod = await loadShareModule();
    const client = mod.createShareClient({
      getOwnerCsrfToken: () => getServerCapabilities()?.csrfToken || null,
      setOwnerCsrfToken: token => setCsrfToken?.(token),
    });
    await mod.openShareModal({
      collectionName,
      collectionId,
      shareClient: client,
      isBrowserLocal: browserLocalViewer,
      syncBoundWorkspace: browserLocalViewer
        ? () => win?.__inntakeSyncBoundWorkspace?.()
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
          const u = new URL(loc.href);
          u.searchParams.set('shareCollectionId', shareRef);
          hist.replaceState(null, '', u.pathname + u.search + u.hash);
        } catch {}
        win.dispatchEvent(new Event('inntake-connection-changed'));
        getCanonicalConnectController()?.refresh?.().catch(() => {});
        const settings = query('#settings-dialog');
        if (settings && !settings.open) settings.showModal();
        const panel = query(browserLocalViewer ? '#github-sync-panel' : '#github-connect-panel');
        if (panel) {
          panel.hidden = false;
          panel.open = true;
          activateSettingsSection('sync', settingsDialog);
          panel.scrollIntoView?.({block: 'nearest'});
        }
      },
      onOpenSettings: () => {
        const settings = query('#settings-dialog');
        if (settings && !settings.open) settings.showModal();
      },
    });
  }

  let resumingShare = false;
  async function maybeResumePendingShare() {
    if (isReadOnly() || !state.browserSharingAvailable || resumingShare) return;
    const mod = await loadShareModule().catch(() => null);
    const pending = mod?.readPendingShareIntent();
    if (!pending) return;
    resumingShare = true;
    try {
      const client = mod.createShareClient({
        getOwnerCsrfToken: () => getServerCapabilities()?.csrfToken || null,
        setOwnerCsrfToken: token => setCsrfToken?.(token),
      });
      const health = await client.probeHealth();
      if (!health.available) return;
      const status = await client.getOwnerStatus();
      if (status?.binding?.bound && status?.binding?.verified) {
        mod.clearPendingShareIntent();
        try {
          const u = new URL(loc.href);
          if (u.searchParams.has('shareCollectionId')) {
            u.searchParams.delete('shareCollectionId');
            hist.replaceState(null, '', u.pathname + u.search + u.hash);
          }
        } catch {}
        if (settingsDialog?.open) settingsDialog.close();
        await openCollectionAccess(pending.collectionName, pending.collectionId || undefined);
      }
    } catch {}
    finally { resumingShare = false; }
  }

  listen(win, 'inntake-connection-changed', () => { maybeResumePendingShare(); });
  listen(win, 'inntake-sync-state', event => {
    if (event.detail === 'synced' || event.detail === 'pending') maybeResumePendingShare();
  });

  function dispose() {
    for (const off of cleanups) off();
    cleanups.length = 0;
  }

  return {
    openSettingsAt,
    renderSettingsSharingPanel,
    refreshMacSync,
    openShareDialog,
    maybeResumePendingShare,
    dispose,
  };
}
