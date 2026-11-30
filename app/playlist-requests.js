// Execution state stays on this device. GitHub carries linked-library data,
// never instructions for a connected Mac to perform the import.
import {playlistId, preparePlaylistItemIds, validatePlaylistRequest} from './youtube-playlist.js';
export {playlistId};
const validKey = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const linkedKey = (id, collection) => JSON.stringify([id, collection]);
const matches = (row, id, collection) => row.id === id && row.collection === collection;

// Owners persist patches under a short storage lock. Updates cannot resurrect
// cancelled jobs, and additions from another tab are never overwritten.
export function mergeDevicePlaylistState(saved, patch, now = Date.now()) {
  if (saved && (saved.version !== 1 || !Array.isArray(saved.jobs))) throw Error('The saved device playlist queue is invalid.');
  const jobs = new Map((saved?.jobs || []).map(job => [job.key, job]));
  for (const key of patch.remove || []) jobs.delete(key);
  for (const job of patch.add || []) if (!jobs.has(job.key)) jobs.set(job.key, {...job});
  for (const job of patch.update || []) if (jobs.has(job.key)) jobs.set(job.key, {...job});
  if (jobs.size > 64) throw Error('Wait for earlier playlist imports to finish.');
  const checked = {...saved?.checked};
  for (const [key, value] of Object.entries(patch.checked || {})) {
    if (value === null) delete checked[key]; else checked[key] = value;
  }
  return {version: 1, jobs: [...jobs.values()], checked, savedAt: now};
}

export function playlistRows(settings, jobs = []) {
  const rows = (settings.youtubePlaylists || []).map(link => {
    const {queued, ...saved} = link;
    // A shared legacy marker is not evidence of work running on this device.
    // Only the device jobs below may disable Refresh or display progress.
    return {...saved, count: link.video_ids?.length || 0};
  });
  for (const job of jobs) {
    const existing = rows.find(row => matches(row, job.id, job.collection));
    const pending = {request: job.action, error: job.error || '', queued: true, executor: 'device',
      phase: job.status, completed: job.checkpoint?.videos?.length || 0, total: job.checkpoint?.total ?? null};
    if (existing) Object.assign(existing, pending);
    else rows.push({...pending, collection: job.collection, id: job.id, title: job.checkpoint?.title || 'YouTube playlist', count: 0});
  }
  return rows;
}

export function createDevicePlaylistQueue({
  client, readState, patchState, readLibrary, applySnapshot, unlink, migrateLegacy, claim = async () => {},
  report = () => {}, now = Date.now, uuid = () => crypto.randomUUID(),
  online = () => globalThis.navigator?.onLine !== false, visible = () => globalThis.document?.hidden !== true,
  lock = async (key, operation) => {
    if (!globalThis.navigator?.locks) { await operation(); return true; }
    return navigator.locks.request('inntake-device-playlist:' + key, {ifAvailable: true}, async held => {
      if (!held) return false; await operation(); return true;
    });
  },
  setTimer = setTimeout, clearTimer = clearTimeout,
} = {}) {
  if (!client?.read || !readState || !patchState || !readLibrary || !applySnapshot || !unlink) throw Error('Device playlist storage and client callbacks are required.');
  let state = {version: 1, jobs: [], checked: {}}, busy = false, disposed = false, active = null, wake, initialError;
  const foreign = new Map();
  const ready = Promise.resolve().then(async () => {
    state = await readState() || state;
    if (migrateLegacy) state = await migrateLegacy(state);
    if (state.version !== 1 || !Array.isArray(state.jobs)) throw Error('The saved device playlist queue is invalid.');
  }).catch(error => { initialError = error; });
  const usable = () => !disposed && online() && visible();
  const emit = (job, detail) => { try { report({key: job.key, id: job.id, collection: job.collection, ...detail}); } catch {} };
  async function patch(value) { state = await patchState(value); return state; }
  async function refresh(adopt = false) {
    state = await readState() || {version: 1, jobs: [], checked: {}};
    // Sync and restore may bring legacy intent after this queue was created.
    // Its owner persists device jobs and exact acknowledgments atomically.
    if (adopt && migrateLegacy) state = await migrateLegacy(state);
    for (const key of foreign.keys()) if (!state.jobs.some(job => job.key === key)) foreign.delete(key);
    return state;
  }
  function schedule() {
    clearTimer(wake); wake = undefined;
    if (!usable() || busy) return;
    const jobs = state.jobs.filter(job => job.status !== 'error');
    if (!jobs.length) return;
    const delay = Math.max(1, Math.min(...jobs.map(job => Math.max(job.nextAt || 0, foreign.get(job.key) || 0))) - now());
    wake = setTimer(() => { void pump(); }, delay); wake?.unref?.();
  }
  async function run(job) {
    const controller = new AbortController(); active = {job, controller};
    const running = {...job, status: 'running', error: ''};
    await patch({update: [running]});
    if (!state.jobs.some(row => row.key === job.key)) return;
    emit(job, {phase: 'reading', completed: job.checkpoint?.videos?.length || 0, total: job.checkpoint?.total ?? null});
    try {
      const snapshot = await client.read(job.id, {checkpoint: job.checkpoint, signal: controller.signal,
        report: detail => emit(job, detail),
        async persist(checkpoint) {
          await patch({update: [{...running, checkpoint}]});
          if (!state.jobs.some(row => row.key === job.key)) throw new DOMException('Playlist import cancelled.', 'AbortError');
          running.checkpoint = checkpoint;
        },
      });
      if (controller.signal.aborted) throw new DOMException('Playlist import paused.', 'AbortError');
      emit(job, {phase: 'saving', completed: snapshot.videos.length, total: snapshot.videos.length});
      const itemIds = await preparePlaylistItemIds(snapshot.videos.map(video => video.video_id));
      if (controller.signal.aborted) throw new DOMException('Playlist import paused.', 'AbortError');
      const result = await applySnapshot(job, snapshot, itemIds, controller.signal);
      await patch({remove: [job.key], checked: {[linkedKey(job.id, job.collection)]: now()}});
      if (!result?.cancelled) emit(job, {phase: 'complete', result});
    } catch (error) {
      await refresh();
      const current = state.jobs.find(row => row.key === job.key);
      if (!current) return;
      if (!usable() || error?.name === 'AbortError' && controller.signal.aborted) {
        await patch({update: [{...current, status: 'paused', nextAt: 0, error: ''}]});
        emit(job, {phase: 'paused', reason: online() ? 'background' : 'offline'});
      } else {
        const attempts = (current.attempts || 0) + 1;
        const retry = error?.status === 429 || error instanceof TypeError || error?.status >= 500 || error?.name === 'AbortError';
        const nextAt = now() + Math.max(error?.retryAfter || 0, Math.min(10 * 60 * 1000, 3000 * 2 ** (attempts - 1)));
        const updated = {...current, attempts, nextAt, status: retry && attempts < 3 ? 'paused' : 'error', error: error.message || 'Could not read this playlist. Retry on this device.'};
        if (!retry) delete updated.checkpoint;
        await patch({update: [updated]}); emit(job, {phase: 'error', message: updated.error, retryAt: nextAt});
      }
    } finally { if (active?.job.key === job.key) active = null; }
  }
  async function pump() {
    await ready;
    if (initialError || !usable() || busy) return;
    busy = true;
    try {
      await refresh(true);
      const job = state.jobs.find(row => row.status !== 'error' && (foreign.get(row.key) || 0) <= now() && (row.nextAt || 0) <= now());
      if (!job) return;
      const acquired = await lock(job.key, async () => {
        await refresh(); const latest = state.jobs.find(row => row.key === job.key);
        if (latest) await run(latest);
      });
      // Another tab can close or pause after refusing this lock. Recheck at a
      // bounded foreground cadence instead of excluding the job indefinitely.
      if (!acquired) foreign.set(job.key, now() + 3000);
      else foreign.delete(job.key);
    } finally { busy = false; schedule(); }
  }
  return {
    async enqueue(input) {
      await ready; if (initialError) throw initialError;
      await refresh(true);
      const data = await readLibrary(), request = validatePlaylistRequest(data, input);
      const previous = state.jobs.filter(row => matches(row, request.id, request.collection));
      if (request.action === 'unlink') {
        if (active && matches(active.job, request.id, request.collection)) active.controller.abort();
        await patch({remove: previous.map(row => row.key), checked: {[linkedKey(request.id, request.collection)]: null}});
        return unlink(request);
      }
      if (request.action === 'refresh' && !(data.settings.youtubePlaylists || []).some(row => matches(row, request.id, request.collection))) throw Error('This playlist is no longer linked.');
      const pending = previous.find(row => row.action === request.action && row.status !== 'error');
      if (pending) {
        // This request may have just been adopted from sync while the queue
        // was idle. Enqueue must start it without requiring another catalog.
        void pump();
        return {total: pending.checkpoint?.videos?.length || 0, changed: 0, queued: true, executor: 'device', retryAt: pending.nextAt || 0};
      }
      if (active && matches(active.job, request.id, request.collection)) active.controller.abort();
      const key = uuid(); if (!validKey.test(key)) throw Error('Could not create an on-device playlist request.');
      const job = {key, id: request.id, collection: request.collection, action: request.action, status: usable() ? 'pending' : 'paused', attempts: 0, nextAt: 0, createdAt: now()};
      if (previous[0]?.checkpoint) job.checkpoint = previous[0].checkpoint;
      await patch({remove: previous.map(row => row.key), add: [job]});
      await claim(request);
      emit(job, {phase: usable() ? 'queued' : 'paused', reason: online() ? 'background' : 'offline'});
      void pump();
      return {total: job.checkpoint?.videos?.length || 0, changed: 0, queued: true, executor: 'device'};
    },
    async snapshot() { await ready; if (initialError) throw initialError; await refresh(true); return state; },
    resume() { void pump(); },
    pause() { active?.controller.abort(); clearTimer(wake); },
    dispose() { disposed = true; active?.controller.abort(); clearTimer(wake); },
    async flush() { await pump(); while (busy) await new Promise(resolve => setTimer(resolve, 1)); },
  };
}
