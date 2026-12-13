export function playlistLabelForSource(source, videoId, linkedPlaylists = [], collections = null) {
  if (!videoId) return '';
  const cols = new Set(collections ?? source?.collections ?? (source?.collection ? [source.collection] : []));
  const active = linkedPlaylists.find(link =>
    Array.isArray(link.video_ids) && link.video_ids.includes(videoId) && (!link.collection || cols.has(link.collection))
  );
  if (active?.title) return active.title;
  const prov = /youtube\.com\/playlist\?list=([A-Za-z0-9_-]{2,150})/.exec(String(source?.fullText || ''));
  if (prov) {
    const byId = linkedPlaylists.find(link => link.id === prov[1]);
    return byId?.title || 'Playlist';
  }
  return '';
}

export function playlistVideoCount(count) {
  return `${count} ${count === 1 ? 'video' : 'videos'}`;
}

export function playlistPendingMessage(result, online = globalThis.navigator?.onLine !== false) {
  return !online ? 'Will resume when online.' : result?.retryAt > Date.now() ? 'Playlist paused. Will retry later.' : 'Importing playlist…';
}

export function playlistImportMessage(result, collection) {
  if (result.queued) return playlistPendingMessage(result);
  const dupNote = result.skippedDuplicates ? ` · ${result.skippedDuplicates} existing matched` : '';
  if (result.changed) return `Added ${playlistVideoCount(result.changed)}${collection ? ` to ${collection}` : ''}${dupNote}.`;
  return result.total ? 'These videos are already saved here (duplicates skipped).' : 'This playlist has no available videos to import.';
}

export function createPlaylistController({
  $,
  storage,
  isReadOnly,
  getLinkedPlaylists,
  itemCollections,
  youtubeVideoId,
  libraryFetch,
  loadCatalog,
  chooseCollection,
  actionStatus,
  successStatus,
  element,
  sourceLink,
  attachMenu,
  enableBackdropDismiss,
  document: doc = globalThis.document,
  window: win = globalThis.window,
  navigator: nav = globalThis.navigator,
} = {}) {
  const query = $ || (selector => doc.querySelector(selector));
  const playlistLinkDialog = query('#link-playlist-dialog');
  const playlistLinkForm = query('#link-playlist-form');
  const unlinkPlaylistDialog = query('#unlink-playlist-dialog');
  let playlistLinkCollection = '';
  let pendingUnlinkPlaylist = null;
  let playlistScheduleChecking = false;
  const cleanups = [];
  const listen = (target, type, fn, opts) => {
    if (!target) return;
    target.addEventListener(type, fn, opts);
    cleanups.push(() => target.removeEventListener(type, fn, opts));
  };

  function labelForSource(source, videoId = youtubeVideoId(source?.url)) {
    return playlistLabelForSource(source, videoId, getLinkedPlaylists() || [], itemCollections(source));
  }

  function syncPlaylistBadge(meta, source, video, sourceLabel) {
    const playlistLabel = video ? labelForSource(source, video) : '';
    let plBadge = meta?.querySelector('.playlist-source-badge');
    if (playlistLabel && meta) {
      plBadge ||= element('span', 'playlist-source-badge');
      const text = '▶ ' + playlistLabel;
      if (plBadge.textContent !== text) plBadge.textContent = text;
      plBadge.title = 'From YouTube playlist: ' + playlistLabel;
      if (sourceLabel && plBadge.nextSibling !== sourceLabel) sourceLabel.before(plBadge);
      else if (!sourceLabel && plBadge.parentElement !== meta) meta.append(plBadge);
    } else plBadge?.remove();
  }

  function playlistRefreshIntervalHours() {
    try {
      const n = Number(storage?.getItem('inntake-playlist-refresh-hours') || '0');
      return [0, 1, 6, 24, 168].includes(n) ? n : 0;
    } catch { return 0; }
  }

  function updatePlaylistRefreshStatus() {
    const select = query('#playlist-refresh-schedule'), status = query('#playlist-refresh-status');
    if (!select || !status) return;
    const hours = playlistRefreshIntervalHours();
    select.value = String(hours);
    const playlists = getLinkedPlaylists() || [];
    const count = playlists.length;
    const latest = playlists.map(l => Date.parse(l.synced_at || '')).filter(Number.isFinite).sort((a, b) => b - a)[0];
    if (!hours) {
      status.textContent = count ? `${count} linked ${count === 1 ? 'playlist' : 'playlists'} · Manual refresh only.` : 'Manual refresh only. Link a YouTube playlist to schedule automatic refreshes.';
    } else {
      const label = hours === 1 ? 'hourly' : hours === 6 ? 'every 6 hours' : hours === 24 ? 'daily' : 'weekly';
      const nextTime = latest ? new Date(latest + hours * 3600000).toLocaleString() : 'on next check';
      status.textContent = count
        ? `${count} linked ${count === 1 ? 'playlist' : 'playlists'} · Auto-refreshing ${label} (next: ${nextTime}).`
        : `Auto-refresh set to ${label} once a playlist is linked.`;
    }
  }

  const playlistRefreshSelect = query('#playlist-refresh-schedule');
  if (playlistRefreshSelect) {
    updatePlaylistRefreshStatus();
    listen(playlistRefreshSelect, 'change', event => {
      try { storage?.setItem('inntake-playlist-refresh-hours', String(Number(event.target.value) || 0)); } catch {}
      updatePlaylistRefreshStatus();
      void checkScheduledPlaylistRefresh();
    });
  }
  listen(query('#settings-open'), 'click', updatePlaylistRefreshStatus);

  async function checkScheduledPlaylistRefresh() {
    if (playlistScheduleChecking || isReadOnly()) return;
    const playlists = getLinkedPlaylists() || [];
    const hours = playlistRefreshIntervalHours();
    if (!hours || nav?.onLine === false || doc.hidden || !playlists.length) return;
    const intervalMs = hours * 3600000;
    const nowMs = Date.now();
    playlistScheduleChecking = true;
    try {
      let triggered = 0;
      for (const link of playlists) {
        if (link.queued || !link.collection) continue;
        const last = Date.parse(link.synced_at || '');
        const key = `inntake-pl-last:${link.collection}:${link.id}`;
        let localLast = 0;
        try { localLast = Number(storage?.getItem(key) || '0'); } catch {}
        const effectiveLast = Math.max(Number.isFinite(last) ? last : 0, localLast);
        if (effectiveLast && nowMs - effectiveLast < intervalMs) continue;
        try { storage?.setItem(key, String(nowMs)); } catch {}
        await requestPlaylistChange('refresh', link.id, link.collection);
        triggered++;
      }
      if (triggered) updatePlaylistRefreshStatus();
    } catch {}
    finally { playlistScheduleChecking = false; }
  }
  const scheduleTimer = setInterval(() => { void checkScheduledPlaylistRefresh(); }, 15 * 60 * 1000);

  async function requestPlaylistChange(action, playlist, collection, extra = {}) {
    if (isReadOnly()) return;
    const response = await libraryFetch('/api/youtube-playlist', {
      method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify({action, playlist, collection, ...extra})
    });
    const result = await response.json().catch(() => null);
    if (!response.ok || !result || typeof result.changed !== 'number') {
      throw new Error(result?.error || 'Could not finish the playlist request. Try again.');
    }
    return result;
  }

  async function performPlaylistUnlink(deleteItems) {
    if (!pendingUnlinkPlaylist) return;
    const {link, collection} = pendingUnlinkPlaylist;
    pendingUnlinkPlaylist = null;
    unlinkPlaylistDialog?.close();
    actionStatus(deleteItems ? 'Unlinking playlist and removing videos…' : 'Unlinking playlist…');
    try {
      const result = await requestPlaylistChange('unlink', link.id, collection, {deleteItems});
      await loadCatalog(true);
      successStatus(deleteItems
        ? `Playlist unlinked. ${playlistVideoCount(result.deletedCount || 0)} removed.`
        : 'Playlist unlinked. Videos kept.');
    } catch (error) { actionStatus(error.message); }
  }

  listen(query('#unlink-playlist-keep'), 'click', () => { void performPlaylistUnlink(false); });
  listen(query('#unlink-playlist-delete'), 'click', () => { void performPlaylistUnlink(true); });
  listen(query('#unlink-playlist-cancel'), 'click', () => { pendingUnlinkPlaylist = null; unlinkPlaylistDialog?.close(); });
  listen(query('#unlink-playlist-close'), 'click', () => { pendingUnlinkPlaylist = null; unlinkPlaylistDialog?.close(); });
  if (unlinkPlaylistDialog) enableBackdropDismiss?.(unlinkPlaylistDialog);

  function renderLinkedPlaylists(collection) {
    const list = query('#linked-playlists');
    const items = (getLinkedPlaylists() || []).filter(link => link.collection === collection);
    const autoHours = playlistRefreshIntervalHours();
    const key = JSON.stringify([collection, items, nav?.onLine, autoHours]);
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
      const autoText = autoHours ? ` · Auto ${autoHours < 24 ? autoHours + 'h' : autoHours === 24 ? 'daily' : 'weekly'}` : '';
      summary.setAttribute('aria-label', `${link.title}, ${savedCount}${autoText}`);
      summary.title = `${link.title} · ${savedCount}${autoText}`;
      const pendingLabel = link.phase === 'paused' ? (nav?.onLine === false ? 'Offline' : 'Paused') :
        link.completed ? `${link.completed}/${link.total ?? '…'}` : 'Importing';
      summary.append(element('span', 'playlist-name', link.title), element('span', 'playlist-size', link.error ? 'Retry' : link.queued ? pendingLabel : `${link.count} saved${autoHours ? ' · Auto' : ''}`));
      const options = element('div', 'collection-menu-options');
      const original = sourceLink({url: 'https://www.youtube.com/playlist?list=' + link.id}, link.title);
      original.setAttribute('aria-label', `Open ${link.title} on YouTube`);
      options.append(original);
      const refresh = element('button', '', link.error ? 'Retry' : 'Refresh');
      const isCancel = link.queued && !link.video_ids;
      const unlink = element('button', '', isCancel ? 'Cancel' : 'Unlink');
      if (link.error) options.append(element('p', 'hint', link.error));
      if (link.queued && !link.error) refresh.disabled = true;
      refresh.setAttribute('aria-label', `${refresh.textContent} ${link.title}`);
      refresh.addEventListener('click', async () => {
        menu.open = false;
        refresh.disabled = unlink.disabled = true;
        actionStatus('Checking playlist…');
        try {
          const result = await requestPlaylistChange(link.request || 'refresh', link.id, collection);
          await loadCatalog(true);
          successStatus(result.queued ? playlistPendingMessage(result, nav?.onLine !== false) : result.changed ? `Added ${playlistVideoCount(result.changed)}.` : 'Playlist is up to date.');
        } catch (error) { actionStatus(error.message); }
        finally { refresh.disabled = unlink.disabled = false; }
      });
      unlink.setAttribute('aria-label', `${unlink.textContent} ${link.title}`);
      unlink.addEventListener('click', async () => {
        menu.open = false;
        if (isCancel || !unlinkPlaylistDialog) {
          pendingUnlinkPlaylist = {link, collection};
          await performPlaylistUnlink(false);
          return;
        }
        pendingUnlinkPlaylist = {link, collection};
        query('#unlink-playlist-description').textContent = `Unlink “${link.title}” (${savedCount}) from ${collection}? Choose whether to keep its videos in this collection or delete them.`;
        unlinkPlaylistDialog.showModal();
      });
      options.append(refresh, unlink);
      attachMenu(menu, summary, options);
      row.append(menu);
      list.append(row);
    }
  }

  function openPlaylistLink(collection) {
    if (isReadOnly()) return;
    playlistLinkCollection = collection;
    playlistLinkForm.reset();
    playlistLinkForm.querySelector('[role="status"]').hidden = true;
    playlistLinkDialog.showModal();
  }

  const playlistLinkSubmit = playlistLinkForm?.querySelector('[type="submit"]');
  listen(query('#link-playlist-close'), 'click', () => { if (!playlistLinkSubmit?.disabled) playlistLinkDialog?.close(); });
  listen(playlistLinkDialog, 'cancel', event => { if (playlistLinkSubmit?.disabled) event.preventDefault(); });
  listen(playlistLinkForm, 'submit', async event => {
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
      successStatus(result.queued ? playlistPendingMessage(result, nav?.onLine !== false) : `Playlist linked · ${playlistVideoCount(result.total)}.`);
    } catch (error) { status.textContent = error.message; }
    finally { playlistLinkSubmit.disabled = input.readOnly = false; }
  });

  listen(win, 'inntake-playlist-progress', event => {
    const detail = event.detail;
    if (detail?.phase === 'unavailable') {
      actionStatus(detail.message || 'Playlist imports are paused. Your library is still available.');
      return;
    }
    if (!detail || typeof detail.id !== 'string' || typeof detail.collection !== 'string') return;
    const key = JSON.stringify([detail.id, detail.collection]);
    const row = Array.from(query('#linked-playlists').children).find(node => node.dataset.playlistKey === key);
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

  function dispose() {
    clearInterval(scheduleTimer);
    pendingUnlinkPlaylist = null;
    for (const off of cleanups) off();
    cleanups.length = 0;
  }

  return {
    playlistLabelForSource: labelForSource,
    playlistRefreshIntervalHours,
    updatePlaylistRefreshStatus,
    checkScheduledPlaylistRefresh,
    requestPlaylistChange,
    performPlaylistUnlink,
    renderLinkedPlaylists,
    openPlaylistLink,
    syncPlaylistBadge,
    dispose,
  };
}
