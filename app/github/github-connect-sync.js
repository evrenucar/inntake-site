import {conflictDecisionAllowed} from './sync-conflicts.js';
import {showTime} from './github-connect-render.js';

export function hasUnresolvedConflicts(conflicts, resolutions, mode) {
  return conflicts.some(c => {
    const key = mode === 'canonical' ? c.path : c.key;
    const picked = mode === 'canonical' ? resolutions[key] : resolutions[key]?.side;
    return !conflictDecisionAllowed(c, picked, mode === 'canonical');
  });
}

export async function readCanonicalJob(client, canonicalFollow) {
  const id = canonicalFollow?.id;
  try {
    return (await client.syncState(id))?.job || null;
  } catch (error) {
    if (!id || error.status !== 404) throw error;
    return (await client.syncState())?.job || null;
  }
}

export async function syncOrFollowCanonicalJob({client, state, payload, knownJob, reportProgress}) {
  let job = knownJob;
  if (!state.canonicalFollow) {
    if (!job) {
      const previous = await readCanonicalJob(client, state.canonicalFollow);
      if (previous?.status === 'running') {
        job = previous;
      } else {
        state.canonicalFollow = {id: null, previousId: previous?.id};
        try {
          const response = await client.syncCanonical({...payload, background: true});
          if (response && !response.job) {
            state.canonicalFollow = null;
            return response;
          }
          job = response?.job;
        } catch (error) {
          if (error.status) {
            state.canonicalFollow = null;
            throw error;
          }
          // The reply can be lost after the server starts work. Discover it with GET.
        }
      }
    }
    state.canonicalFollow ||= {id: job?.id, previousId: null};
  }

  let unavailable = 0;
  let missing = 0;
  const pause = delay => new Promise(resolve => setTimeout(resolve, delay));
  while (true) {
    if (!navigator.onLine) throw new Error('Offline · changes saved on this device');
    if (!job) {
      try {
        job = await readCanonicalJob(client, state.canonicalFollow);
        unavailable = 0;
      } catch (error) {
        if ((error.status && error.status < 500 && error.status !== 429) || ++unavailable >= 3) throw error;
        await pause(Math.max(2500 * unavailable, error.retryAfter || 0));
        continue;
      }
    }
    if (!job || typeof job.id !== 'string' || !job.id || job.id === state.canonicalFollow.previousId) {
      if (++missing >= 3) {
        state.canonicalFollow = null;
        throw new Error('Could not confirm the last sync. Try again.');
      }
      job = null;
      await pause(1500);
      continue;
    }

    state.canonicalFollow.id = job.id;
    if (job.status !== 'running') {
      state.canonicalFollow = null;
      if (job.status === 'complete' && job.result) return job.result;
      const failure = job.error || {};
      const error = new Error(failure.message || 'Could not finish syncing. Your edits are saved.');
      error.status = failure.status;
      error.code = failure.code;
      error.details = failure.details;
      error.retryAfter = failure.retryAfter;
      error.authRequired = failure.status !== 429 && (failure.status === 401 ||
        ['auth_required', 'missing_session', 'oauth_provider_error'].includes(failure.code));
      throw error;
    }
    missing = 0;
    const phase = {checking: 'Checking GitHub…', downloading: 'Downloading library', uploading: 'Uploading library', committing: 'Finishing sync…'}[job.phase];
    const progress = job.total > 0 && Number.isInteger(job.completed) ? ` · ${job.completed}/${job.total}` : '';
    reportProgress(phase ? phase + progress : 'Syncing…', {phase: job.phase, completed: job.completed || 0, total: job.total || 0});
    job = null;
    await pause(document.hidden ? 8000 : 2500);
  }
}

export async function performSync(ctx, manual, knownJob = null, {forceCheck = false} = {}) {
  const {
    state,
    client,
    mode,
    isEnabled,
    syncBrowserLibrary,
    readLocalBinding,
    readSyncDirty,
    prepareBrowserBinding,
    onSyncImported,
    onSyncComplete,
    setAttention,
    dispatchSyncState,
    setStatusMessage,
    reportProgress,
    render,
  } = ctx;

  if (!isEnabled()) return {pause: true};
  if (state.busy) return {pending: true};
  const binding = state.serviceStatus?.binding;
  if (!binding?.bound) return {pause: true};
  if (!navigator.onLine) {
    state.issue = 'offline';
    dispatchSyncState();
    setStatusMessage('Offline · changes saved on this device');
    return;
  }
  if (state.conflicts.length && !manual && !state.canonicalFollow && !knownJob) return {pause: true};
  if (state.conflicts.length && manual && !state.canonicalFollow && !knownJob) {
    if (hasUnresolvedConflicts(state.conflicts, state.resolutions, mode)) {
      setStatusMessage('Choose what to keep for each overlapping edit, then Sync now.', true);
      return {pause: true};
    }
  }

  const startingGeneration = state.editGeneration;
  state.busy = true;
  state.transferring = true;
  state.issue = '';
  dispatchSyncState();
  setStatusMessage('Syncing…');
  window.dispatchEvent(new CustomEvent('inntake-sync-progress', {detail: {phase: 'checking', completed: 0, total: 0}}));
  render();
  try {
    let result;
    if (mode === 'canonical') {
      try {
        const payload = {direction: 'both'};
        if (Object.keys(state.resolutions).length) payload.resolutions = state.resolutions;
        result = await syncOrFollowCanonicalJob({client, state, payload, knownJob, reportProgress});
      } catch (err) {
        if (err.status === 409 && err.code === 'sync_conflict' && Array.isArray(err.details?.conflicts)) {
          state.conflicts = err.details.conflicts;
          state.resolutions = Object.create(null);
          state.issue = 'conflict';
          setAttention('Review sync conflicts in Settings');
          setStatusMessage('These changed on both devices. Choose each version, then sync again.', true);
          return {pause: true};
        }
        throw err;
      }
      state.conflicts = [];
      state.resolutions = Object.create(null);
      state.dirty = state.editGeneration !== startingGeneration;
      state.issue = '';
      setAttention('');
      try { state.serviceStatus = await client.getStatus(); } catch {}
      if (result.downloaded > 0 || result.status === 'synced') onSyncImported?.();
      const syncedLabel = result.status === 'up_to_date'
        ? 'Up to date'
        : `Synced (${result.uploaded || 0} up, ${result.downloaded || 0} down) · ${showTime(result.syncedAt)}`;
      setStatusMessage(syncedLabel);
      return state.dirty ? {...result, pending: true} : result;
    }

    await prepareBrowserBinding?.(binding);
    const localBinding = await readLocalBinding?.();
    const targetKey = `${binding.repoFullName.toLowerCase()}#${binding.branch}`;
    if (localBinding && localBinding.binding && localBinding.binding !== targetKey) {
      throw new Error(`This browser library is bound to ${localBinding.binding}. Disconnect before syncing ${targetKey}.`);
    }
    result = await syncBrowserLibrary({
      client,
      binding,
      resolutions: state.resolutions,
      automatic: !manual,
      forceCheck,
      allowAdoption: manual,
      report: reportProgress,
      onMetadataPreview: detail => window.dispatchEvent(new CustomEvent('inntake-restore-preview', {detail})),
    });
    if (result?.conflicts) {
      state.conflicts = result.conflicts;
      state.resolutions = Object.create(null);
      state.issue = 'conflict';
      setAttention('Review sync conflicts in Settings');
      setStatusMessage('Some edits overlap. Review them, choose what to keep, then Sync now.', true);
      return {pause: true};
    }
    if (result?.retry) {
      state.dirty = true;
      return {pending: true};
    }
    state.conflicts = [];
    state.resolutions = Object.create(null);
    state.dirty = Boolean(await readSyncDirty?.());
    state.issue = '';
    setAttention('');
    if (!result?.unchanged && result?.localChanged !== false) onSyncImported?.();
    await onSyncComplete?.();
    // Direct sync polls GitHub itself; the authentication service is needed only when opening setup or renewing the in-memory token.
    if (await client.getTransport?.() !== 'github-direct') state.serviceStatus = await client.getStatus();
    else if (result?.timestamp && state.serviceStatus.binding) state.serviceStatus.binding.lastSyncedAt = result.timestamp;
    setStatusMessage(
      result?.unchanged
        ? 'Up to date'
        : `Synced ${result.items} ${result.items === 1 ? 'item' : 'items'} · ${showTime(result.timestamp)}`
    );
    return result;
  } catch (err) {
    if (!navigator.onLine) {
      state.issue = 'offline';
      setStatusMessage('Offline · changes saved on this device');
      return {pending: true};
    }
    if (err.code === 'workspace_owner') {
      state.issue = 'workspace';
      setStatusMessage(err.message, true);
      return {pause: true};
    }
    if (err.code === 'background_pause') {
      state.issue = 'paused';
      setStatusMessage('Sync paused · changes saved on this device');
      return {pending: true};
    }
    if (err.authRequired) {
      state.issue = 'auth';
      if (state.serviceStatus) state.serviceStatus.connected = false;
      setAttention('Reconnect GitHub in Settings');
      setStatusMessage('Reconnect GitHub in Settings. Your edits are saved.', true);
      return {pause: true};
    }
    if (err.status === 409 && err.code === 'remote_head_changed') {
      state.issue = 'waiting';
      setStatusMessage('Remote branch changed while syncing. Sync again to merge.', true);
      throw err;
    }
    state.issue = navigator.onLine ? 'waiting' : 'offline';
    setStatusMessage(manual || err.retryable ? (err.message || 'Could not sync. Your edits are saved.') : 'Changes saved on this device · retrying sync', true);
    throw err;
  } finally {
    state.busy = false;
    state.transferring = false;
    dispatchSyncState();
    window.dispatchEvent(new CustomEvent('inntake-sync-progress', {detail: {phase: 'idle', completed: 0, total: 0}}));
    render();
  }
}
