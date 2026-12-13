// Execution state stays on this device. GitHub carries linked-library data,
// never instructions for a connected Mac to perform the import.
import {playlistId, preparePlaylistItemIds, validatePlaylistRequest} from './youtube-playlist.js';
import {preferredVideoTitleLanguage, videoTitleLanguage} from './link-metadata.js';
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

// A stored UUID is authoritative. Legacy jobs without one remain name-bound.
export function resolvePlaylistTarget(data, job) {
  if (!job.collection && job.action === 'import') return '';
  if (job.targetId) {
    const found = Object.entries(data.settings?.collectionIds || {}).find(([, id]) => id === job.targetId)?.[0];
    return found && data.collections.includes(found) ? found : null;
  }
  return data.collections.includes(job.collection) ? job.collection : null;
}

function queueState(value) {
  if (value === undefined || value === null) return {version: 1, jobs: [], checked: {}};
  if (value.version !== 1 || !Array.isArray(value.jobs) || value.jobs.length > 64 || value.jobs.some(job =>
      !job || !validKey.test(job.key) || !/^[A-Za-z0-9_-]{2,150}$/.test(job.id) ||
      !['import', 'link', 'refresh'].includes(job.action) || !['pending', 'running', 'paused', 'error'].includes(job.status) ||
      typeof job.collection !== 'string' || job.collection.trim() !== job.collection || job.collection.length > 100 ||
      (!job.collection && job.action !== 'import') || (job.targetId !== undefined && !validKey.test(job.targetId)) ||
      (job.nextAt !== undefined && (typeof job.nextAt !== 'number' || !Number.isFinite(job.nextAt) || job.nextAt < 0)))) {
    throw Error('Saved playlist imports could not be read. Your library is still available.');
  }
  return value;
}

function infrastructureError(error) {
  if (error?.playlistInfrastructure) return error;
  const wrapped = new Error(error?.message || 'Browser storage is unavailable.');
  wrapped.playlistInfrastructure = true;
  return wrapped;
}

export function createDevicePlaylistQueue({
  client, readState, patchState, readLibrary, applySnapshot, unlink, migrateLegacy, claim = async () => {},
  report = () => {}, getLanguage = preferredVideoTitleLanguage, prepareItemIds = preparePlaylistItemIds,
  now = Date.now, uuid = () => crypto.randomUUID(),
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
  let state = {version: 1, jobs: [], checked: {}}, busy = false, disposed = false, active = null, wake;
  let problem = null, failures = 0, retryAt = 0, budgetUntil = 0, lastNotice = '';
  const foreign = new Map();
  const usable = () => !disposed && online() && visible();
  const emit = (job, detail) => { try { report({...job && {key: job.key, id: job.id, collection: job.collection, action: job.action}, ...detail}); } catch {} };
  function blocked(error) {
    problem = infrastructureError(error);
    retryAt = now() + Math.min(30000, 5000 * 2 ** Math.min(failures++, 3));
    clearTimer(wake); wake = undefined;
    if (lastNotice !== problem.message) {
      lastNotice = problem.message;
      emit(null, {phase: 'unavailable', message: 'Playlist imports paused. ' + problem.message});
    }
  }
  function recovered() { problem = null; failures = 0; retryAt = 0; lastNotice = ''; }
  async function storageWork(operation, signal) {
    try { return await operation(); } catch (error) {
      if (error?.playlistInput || signal?.aborted && error?.name === 'AbortError') throw error;
      throw infrastructureError(error);
    }
  }
  async function patch(value) { state = queueState(await storageWork(() => patchState(value))); return state; }
  async function refresh(adopt = false) {
    let next = queueState(await storageWork(readState));
    if (adopt && migrateLegacy) next = queueState(await storageWork(() => migrateLegacy(next)));
    state = next;
    for (const key of foreign.keys()) if (!state.jobs.some(job => job.key === key)) foreign.delete(key);
    return state;
  }
  const ready = Promise.resolve().then(() => refresh(true)).catch(blocked);
  function schedule() {
    clearTimer(wake); wake = undefined;
    if (!usable() || busy) return;
    const jobs = state.jobs.filter(job => job.status !== 'error');
    if (!jobs.length) return;
    const due = Math.min(...jobs.map(job => Math.max(job.nextAt || 0, foreign.get(job.key) || 0, budgetUntil)));
    const delay = Math.min(2147483647, Math.max(1, Math.max(due, problem ? retryAt : 0) - now()));
    wake = setTimer(start, delay); wake?.unref?.();
  }
  const cancelledMessage = reason => reason === 'collection' ? 'Playlist import cancelled: the collection was removed.' : 'Playlist unlinked. Videos kept.';
  async function cancelMissing(job, reason = 'collection') {
    await patch({remove: [job.key]});
    emit(job, {phase: 'cancelled', reason, message: cancelledMessage(reason)});
  }
  async function currentTarget(job) {
    const data = await storageWork(readLibrary), collection = resolvePlaylistTarget(data, job);
    if (collection === null) { await cancelMissing(job); return null; }
    if (job.action === 'refresh' && !(data.settings.youtubePlaylists || []).some(row => row.id === job.id && row.collection === collection)) {
      await cancelMissing(job, 'unlinked'); return null;
    }
    if (collection !== job.collection) {
      job = {...job, collection};
      await patch({update: [job]});
    }
    return job;
  }
  async function run(original) {
    const controller = new AbortController(); active = {job: original, controller};
    let job = original, running;
    try {
      job = await currentTarget(job);
      if (!job) return;
      active.job = job;
      running = {...job, status: 'running', error: ''};
      await patch({update: [running]});
      if (!state.jobs.some(row => row.key === job.key)) return;
      emit(job, {phase: 'reading', completed: job.checkpoint?.videos?.length || 0, total: job.checkpoint?.total ?? null});
      const snapshot = await client.read(job.id, {checkpoint: job.checkpoint, language: videoTitleLanguage(getLanguage()), signal: controller.signal,
        report: detail => emit(job, detail),
        async persist(checkpoint) {
          await patch({update: [{...running, checkpoint}]});
          if (!state.jobs.some(row => row.key === job.key)) throw new DOMException('Playlist import cancelled.', 'AbortError');
          running.checkpoint = checkpoint;
        },
      });
      if (controller.signal.aborted) throw new DOMException('Playlist import paused.', 'AbortError');
      job = await currentTarget({...running});
      if (!job) return;
      if (controller.signal.aborted) throw new DOMException('Playlist import paused.', 'AbortError');
      emit(job, {phase: 'saving', completed: snapshot.videos.length, total: snapshot.videos.length});
      const itemIds = await prepareItemIds(snapshot.videos.map(video => video.video_id));
      if (controller.signal.aborted) throw new DOMException('Playlist import paused.', 'AbortError');
      const result = await storageWork(() => applySnapshot(job, snapshot, itemIds, controller.signal), controller.signal);
      await patch({remove: [job.key], ...!result?.cancelled && {checked: {[linkedKey(job.id, result.collection ?? job.collection)]: now()}}});
      if (result?.cancelled && result.reason) emit(job, {phase: 'cancelled', reason: result.reason, message: cancelledMessage(result.reason)});
      else if (!result?.cancelled) emit(job, {phase: 'complete', collection: result.collection ?? job.collection, result});
    } catch (error) {
      if (error?.playlistInfrastructure) throw error;
      await refresh();
      const current = state.jobs.find(row => row.key === original.key);
      if (!current) return;
      if (!usable() || error?.name === 'AbortError' && controller.signal.aborted) {
        await patch({update: [{...current, status: 'paused', nextAt: 0, error: ''}]});
        emit(current, {phase: 'paused', reason: online() ? 'background' : 'offline'});
      } else {
        const attempts = (current.attempts || 0) + 1;
        const retry = error?.status === 429 || error instanceof TypeError || error?.status >= 500 || error?.name === 'AbortError';
        if (error?.status === 429) {
          const pauseMs = error.retryAfter > 0 ? error.retryAfter : 60000;
          budgetUntil = Math.max(budgetUntil, now() + pauseMs);
        }
        const nextAt = now() + Math.max(error?.retryAfter || 0, Math.min(10 * 60 * 1000, 3000 * 2 ** (attempts - 1)));
        const updated = {...current, attempts, nextAt, status: retry && attempts < 3 ? 'paused' : 'error', error: error.message || 'Could not read this playlist. Retry on this device.'};
        if (!retry) delete updated.checkpoint;
        await patch({update: [updated]}); emit(current, {phase: 'error', message: updated.error, retryAt: nextAt});
      }
    } finally { if (active?.job.key === original.key) active = null; }
  }
  async function pump() {
    await ready;
    if (!usable() || busy || problem && retryAt > now() || budgetUntil > now()) return;
    busy = true;
    try {
      await refresh(true);
      const job = state.jobs.find(row => row.status !== 'error' && (foreign.get(row.key) || 0) <= now() && (row.nextAt || 0) <= now());
      if (job) {
        const acquired = await lock(job.key, async () => {
          await refresh(); const latest = state.jobs.find(row => row.key === job.key);
          if (latest) await run(latest);
        });
        if (!acquired) foreign.set(job.key, now() + 3000);
        else foreign.delete(job.key);
      }
      recovered();
    } catch (error) { blocked(error); }
    finally { busy = false; schedule(); }
  }
  function start() { void pump().catch(blocked); }
  const sameTarget = (data, row, request) => row.id === request.id && resolvePlaylistTarget(data, row) === request.collection;
  const pendingResult = job => ({total: job.checkpoint?.videos?.length || 0, changed: 0, queued: true, executor: 'device', retryAt: Math.max(job.nextAt || 0, problem ? retryAt : 0, budgetUntil)});
  return {
    async enqueue(input) {
      await ready;
      await refresh(true);
      const data = await storageWork(readLibrary), request = validatePlaylistRequest(data, input);
      const previous = state.jobs.filter(row => sameTarget(data, row, request));
      if (request.action === 'unlink') {
        if (active && sameTarget(data, active.job, request)) active.controller.abort();
        await patch({remove: previous.map(row => row.key), checked: {[linkedKey(request.id, request.collection)]: null}});
        return unlink(request);
      }
      if (request.action === 'refresh' && !(data.settings.youtubePlaylists || []).some(row => matches(row, request.id, request.collection))) throw Error('This playlist is no longer linked.');
      // A one-time import must not discard an earlier request to keep a link.
      const pending = previous.find(row => row.status !== 'error' && (row.action === request.action || request.action === 'import'));
      if (pending) { start(); return pendingResult(pending); }
      if (active && sameTarget(data, active.job, request)) active.controller.abort();
      const key = uuid(); if (!validKey.test(key)) throw Error('Could not create an on-device playlist request.');
      const targetId = data.settings.collectionIds?.[request.collection];
      const job = {key, id: request.id, collection: request.collection, action: request.action,
        status: usable() ? 'pending' : 'paused', attempts: 0, nextAt: 0, createdAt: now(), ...targetId && {targetId}};
      if (previous[0]?.checkpoint) job.checkpoint = previous[0].checkpoint;
      await patch({remove: previous.map(row => row.key), add: [job]});
      await claim(request);
      recovered();
      emit(job, {phase: usable() ? 'queued' : 'paused', reason: online() ? 'background' : 'offline'});
      start();
      return pendingResult(job);
    },
    async snapshot() {
      await ready;
      if (!problem || retryAt <= now()) { try { await refresh(true); } catch (error) { blocked(error); } }
      return {...state, ...problem && {error: problem.message}};
    },
    resume: start,
    pause() { active?.controller.abort(); clearTimer(wake); },
    dispose() { disposed = true; active?.controller.abort(); clearTimer(wake); },
    async flush() { await pump(); while (busy) await new Promise(resolve => setTimer(resolve, 1)); if (problem) throw problem; },
  };
}
