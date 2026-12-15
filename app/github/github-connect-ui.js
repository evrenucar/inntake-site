import {SAFE_BRANCH, SAFE_REPO_NAME, SAFE_FULL_REPO, isSafeGitHubWebUrl} from './service-origin.js';
import {createAutoSync, createServiceClient} from './github-service-client.js';
import {readCanonicalJob, performSync} from './github-connect-sync.js';
import {canBindRepository, canCreateRepository, renderGitHubConnect} from './github-connect-render.js';

function validRepoName(value) {
  const name = String(value || '').trim();
  if (!SAFE_REPO_NAME.test(name) || ['.', '..'].includes(name)) {
    throw new Error('Enter a valid repository name (letters, numbers, ".", "_", "-").');
  }
  return name;
}

function validBranchName(value) {
  const branch = String(value || '').trim();
  if (!SAFE_BRANCH.test(branch) || branch.includes('..') || branch.endsWith('.') ||
      branch.split('/').some(p => !p || p.startsWith('.') || p.endsWith('.lock'))) {
    throw new Error('Enter a valid data branch name.');
  }
  return branch;
}

function queryShareCollectionId() {
  try {
    const raw = new URL(location.href).searchParams.get('shareCollectionId');
    return raw && raw.trim() && raw.trim().length <= 100 ? raw.trim() : null;
  } catch { return null; }
}

export function mountGitHubConnect(container, {
  client,
  mode = 'canonical',
  isEnabled = () => true,
  onSyncImported,
  onServiceAvailability,
  syncBrowserLibrary,
  readLocalBinding,
  writeLocalBinding,
  readAutoOption,
  writeAutoOption,
  readSyncDirty,
  prepareBrowserBinding,
  canReplaceLocalBinding = async () => false,
  onSyncComplete,
  onSetupCancelled,
  onStatusChange,
  onConnectionChanged,
} = {}) {
  if (!container) return null;

  const state = {
    serviceStatus: null,
    connectionProblem: '',
    // Display context only; never used as server authority or a sync binding.
    localConnection: null,
    installations: [],
    repositories: [],
    selectedInstId: null,
    selectedRepoFullName: '',
    simulatedPendingState: null,
    editingSetup: false,
    branchOverride: '',
    repoDraft: '',
    modeDraft: '',
    fallbackDetails: null,
    conflicts: [],
    resolutions: Object.create(null),
    busy: false,
    transferring: false,
    issue: '',
    dirty: false,
    editGeneration: 0,
    canonicalFollow: null,
    autoEnabled: true,
    pendingShareId: queryShareCollectionId(),
    lastErrorText: '',
    lastSuccessText: '',
  };

  const settingsButton = document.querySelector('#settings-open');
  function setAttention(message) {
    if (!settingsButton) return;
    settingsButton.dataset.syncAttention = message ? 'true' : 'false';
    settingsButton.title = message || '';
  }

  function dispatchSyncState() {
    if (!isEnabled()) return;
    let nextState = '';
    const bound = Boolean(state.serviceStatus?.binding?.bound && state.serviceStatus?.binding?.verified);
    if (state.issue) nextState = state.issue;
    else if (!bound) nextState = 'local';
    else if (!navigator.onLine) nextState = 'offline';
    else if (state.transferring || (state.busy && !state.serviceStatus.binding.lastSyncedAt)) nextState = 'syncing';
    else if (!state.autoEnabled && state.dirty) nextState = 'paused';
    else nextState = state.dirty ? 'pending' : 'synced';
    window.dispatchEvent(new CustomEvent('inntake-sync-state', {detail: nextState}));
  }

  function setStatusMessage(text, isError = false) {
    if (isError) {
      state.lastErrorText = text;
      state.lastSuccessText = '';
    } else {
      state.lastSuccessText = text;
      state.lastErrorText = '';
    }
    const statusEl = container.querySelector('[data-role="connect-status"]');
    if (statusEl) statusEl.textContent = text;
  }

  function reportProgress(message, progress) {
    setStatusMessage(message);
    if (progress) window.dispatchEvent(new CustomEvent('inntake-sync-progress', {detail: progress}));
  }

  function effectiveShareCollectionId() {
    return state.serviceStatus?.onboarding?.intent?.shareCollectionId || state.pendingShareId || null;
  }

  async function persistShareCollectionIdIfNeeded() {
    if (!state.pendingShareId || !state.serviceStatus || state.serviceStatus.onboarding?.intent?.shareCollectionId === state.pendingShareId) return;
    try {
      const updated = await client.updateOnboarding({shareCollectionId: state.pendingShareId});
      if (updated?.onboarding) state.serviceStatus.onboarding = updated.onboarding;
    } catch {}
  }

  async function loadRepositoriesForSelected() {
    const previousRepo = state.selectedRepoFullName;
    state.repositories = [];
    state.selectedRepoFullName = '';
    const create = state.serviceStatus?.onboarding?.intent?.mode === 'create' && !state.serviceStatus?.onboarding?.fallback;
    if (!state.serviceStatus?.connected || create || !state.selectedInstId) return;
    try {
      const result = await client.listInstallationRepositories(state.selectedInstId);
      state.repositories = (result.repositories || []).filter(r => r.eligible);
      const wanted = state.serviceStatus.onboarding?.intent?.selectedRepo || previousRepo;
      const match = state.repositories.find(r => r.fullName.toLowerCase() === wanted.toLowerCase());
      state.selectedRepoFullName = match?.fullName || (!wanted && state.repositories.length === 1 ? state.repositories[0].fullName : '');
    } catch (err) {
      state.repositories = [];
      state.selectedRepoFullName = '';
      if (err.authRequired) {
        state.serviceStatus.connected = false;
        state.issue = 'auth';
        setAttention('Reconnect GitHub in Settings');
        setStatusMessage(err.message || 'GitHub session expired. Reconnect GitHub.', true);
      } else {
        setStatusMessage(err.message || 'Could not inspect GitHub repositories.', true);
      }
    }
  }

  async function loadInstallationsAndRepos() {
    if (!state.serviceStatus?.connected) {
      state.installations = [];
      state.repositories = [];
      return;
    }
    try {
      const instRes = await client.listInstallations();
      state.installations = instRes.installations || [];
      const create = state.serviceStatus.onboarding?.intent?.mode === 'create' && !state.serviceStatus.onboarding?.fallback;
      const candidates = state.installations.filter(create ? canCreateRepository : canBindRepository);
      const preferred = candidates.find(i => i.id === state.selectedInstId) || (candidates.length === 1 ? candidates[0] : null);
      state.selectedInstId = preferred?.id || null;
      await loadRepositoriesForSelected();
    } catch (err) {
      state.installations = [];
      state.repositories = [];
      state.selectedInstId = null;
      state.selectedRepoFullName = '';
      if (err.authRequired) {
        state.serviceStatus.connected = false;
        state.issue = 'auth';
        setAttention('Reconnect GitHub in Settings');
        setStatusMessage(err.message || 'GitHub session expired. Reconnect GitHub.', true);
      } else {
        setStatusMessage(err.message || 'Could not inspect GitHub installations.', true);
      }
    }
  }

  const syncContext = {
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
  };

  const runSync = (manual, knownJob = null) => performSync(syncContext, manual, knownJob);

  const scheduler = createAutoSync({
    available: () => Boolean(
      isEnabled() && state.serviceStatus?.binding?.bound &&
      state.serviceStatus?.binding?.verified &&
      (mode !== 'canonical' || !state.busy) &&
      state.issue !== 'auth' && state.issue !== 'workspace' &&
      (state.canonicalFollow || (state.issue !== 'conflict' && state.autoEnabled)) &&
      navigator.onLine &&
      !document.hidden
    ),
    work: () => runSync(false),
  });

  async function manualSync() {
    scheduler.stop();
    try {
      const res = await runSync(true);
      if (res?.pause) scheduler.pause();
      else scheduler.resume(res?.pending ? 1200 : 45000, {resetBackoff: true});
    } catch { scheduler.schedule(15000); }
  }

  function rememberCreateIntent(onboardingId, intent) {
    try {
      if (intent.mode === 'create' && !state.serviceStatus?.binding?.bound) {
        sessionStorage.setItem('inntake-create-intent', JSON.stringify([onboardingId, intent.repoName, intent.branch]));
      } else {
        sessionStorage.removeItem('inntake-create-intent');
      }
    } catch {}
  }

  async function openManualRepositorySetup(url) {
    if (state.busy || state.serviceStatus?.binding?.bound || !isSafeGitHubWebUrl(url) || new URL(url).origin !== 'https://github.com') return;
    const onboarding = state.serviceStatus.onboarding;
    const selectedRepo = onboarding.createdRepoFullName || state.serviceStatus.githubUser.login + '/' + onboarding.intent.repoName;
    state.busy = true;
    rememberCreateIntent(onboarding.onboardingId, {mode: 'use_existing'});
    try {
      setStatusMessage('Saving repository setup…');
      render();
      const result = await client.updateOnboarding({mode: 'use_existing', selectedRepo});
      if (result?.onboarding?.intent?.mode !== 'use_existing') throw new Error();
      state.serviceStatus.onboarding = result.onboarding;
      state.modeDraft = 'use_existing';
      try { sessionStorage.setItem('inntake-oauth-return', result.onboarding.onboardingId); } catch {}
      location.assign(url);
    } catch {
      setStatusMessage('Could not save repository setup. Try again.', true);
    } finally {
      state.busy = false;
      render();
    }
  }

  async function startOAuth(intentOverride = {}) {
    if (state.busy) return;
    state.busy = true;
    state.fallbackDetails = null;
    setStatusMessage('Starting GitHub sign-in…');
    render();
    try {
      const intent = {
        mode: intentOverride.mode || state.serviceStatus?.onboarding?.intent?.mode || 'create',
        repoName: validRepoName(intentOverride.repoName ?? state.serviceStatus?.onboarding?.intent?.repoName ?? 'inntake-library'),
        branch: validBranchName(intentOverride.branch ?? state.serviceStatus?.onboarding?.intent?.branch ?? 'inntake-library'),
        shareCollectionId: effectiveShareCollectionId(),
        selectedRepo: intentOverride.selectedRepo ?? state.serviceStatus?.onboarding?.intent?.selectedRepo ?? null,
        returnTo: location.pathname + location.search,
      };
      const start = await client.startConnect(intent);
      onConnectionChanged?.();
      // Only the tab whose user expressly chose Create can finish it after the redirect.
      try { sessionStorage.setItem('inntake-oauth-return', start.onboardingId); } catch {}
      rememberCreateIntent(start.onboardingId, intent);
      state.editingSetup = false;
      if (start.simulated && start.state) {
        state.simulatedPendingState = start.state;
        setStatusMessage('Simulation sign-in ready. Choose Approve or Cancel.');
      } else if (isSafeGitHubWebUrl(start.authorizeUrl)) {
        location.assign(start.authorizeUrl);
        return;
      } else {
        throw new Error('Server returned an unexpected authorization URL.');
      }
    } catch (err) {
      setStatusMessage(err.message || 'Could not start GitHub sign-in.', true);
    } finally {
      state.busy = false;
      render();
    }
  }

  async function finishSimulation(outcome) {
    if (!state.simulatedPendingState || state.busy) return;
    state.busy = true;
    render();
    try {
      const res = await client.simulateComplete(state.simulatedPendingState, outcome);
      state.simulatedPendingState = null;
      state.busy = false;
      if (res.status === 'cancelled') {
        try { sessionStorage.removeItem('inntake-create-intent'); } catch {}
      }
      await refresh();
      if (res.status === 'cancelled') {
        setStatusMessage('GitHub sign-in cancelled. Local library untouched.');
      }
    } catch (err) {
      state.simulatedPendingState = null;
      await refresh();
      setStatusMessage(err.message || 'Simulated sign-in failed.', true);
    } finally {
      state.busy = false;
      render();
    }
  }

  async function createAndBind(repoNameValue, branchValue) {
    if (state.busy) return;
    state.busy = true;
    state.fallbackDetails = null;
    setStatusMessage('Creating private library repository…');
    render();
    try {
      const repoName = validRepoName(repoNameValue);
      const branch = validBranchName(branchValue);
      if (mode === 'browser') {
        const localBinding = await readLocalBinding?.();
        if (localBinding?.binding && !await canReplaceLocalBinding()) {
          throw new Error(`This browser library is already connected to ${localBinding.binding}. Disconnect first.`);
        }
      }
      const res = await client.createPrivateLibrary({
        installationId: state.selectedInstId,
        repoName,
        branch,
      });
      await refresh();
      if (mode === 'browser') await prepareBrowserBinding?.(state.serviceStatus.binding, true);
      setStatusMessage(res.created ? 'Created private repository. Syncing…' : 'Resumed private repository. Syncing…');
      state.busy = false;
      await manualSync();
    } catch (err) {
      if (err.status === 409 && err.code === 'fallback_required') {
        state.fallbackDetails = err.details?.fallback || null;
        await refresh();
        setStatusMessage('Finish granting access on GitHub, then check access here.', true);
      } else {
        setStatusMessage(err.message || 'Could not create private repository.', true);
      }
    } finally {
      state.busy = false;
      render();
    }
  }

  async function bindSelectedRepo(branchValue, detectBranch) {
    if (state.busy) return;
    state.busy = true;
    state.fallbackDetails = null;
    setStatusMessage('Verifying and binding private repository…');
    render();
    try {
      let branch = validBranchName(branchValue);
      const picked = state.repositories.find(r => r.fullName === state.selectedRepoFullName);
      if (!picked || !picked.eligible) {
        throw new Error('Choose an eligible private repository owned by your GitHub account.');
      }
      if (mode === 'browser') {
        const localBinding = await readLocalBinding?.();
        const prefix = picked.fullName.toLowerCase() + '#';
        if (detectBranch && localBinding?.binding?.startsWith(prefix)) {
          branch = validBranchName(localBinding.binding.slice(prefix.length));
          detectBranch = false;
        }
        const nextKey = prefix + branch;
        if (localBinding?.binding && localBinding.binding !== nextKey && !await canReplaceLocalBinding()) {
          throw new Error(`This browser library is connected to ${localBinding.binding}. Disconnect before binding ${nextKey}.`);
        }
      }
      await client.bindExistingRepository({
        installationId: state.selectedInstId,
        repoFullName: picked.fullName,
        repoId: picked.id,
        branch,
        detectBranch,
      });
      await refresh();
      if (mode === 'browser') await prepareBrowserBinding?.(state.serviceStatus.binding, true);
      setStatusMessage('Repository verified. Syncing…');
      state.busy = false;
      await manualSync();
    } catch (err) {
      setStatusMessage(err.message || 'Could not bind repository.', true);
    } finally {
      state.busy = false;
      render();
    }
  }

  async function cancelSetup() {
    if (state.busy) return;
    state.busy = true;
    state.simulatedPendingState = null;
    state.fallbackDetails = null;
    render();
    try {
      try { sessionStorage.removeItem('inntake-create-intent'); } catch {}
      await client.cancelOnboarding();
      await onSetupCancelled?.();
      state.editingSetup = true;
      await refresh();
      setStatusMessage('GitHub onboarding cancelled. Local library preserved.');
    } catch (err) {
      setStatusMessage(err.message || 'Could not cancel onboarding.', true);
    } finally {
      state.busy = false;
      render();
    }
  }

  async function disconnectRepo() {
    if (state.busy) return;
    state.busy = true;
    scheduler.stop();
    render();
    try {
      await client.unbindRepository();
      state.serviceStatus = null;
      state.localConnection = null;
      state.connectionProblem = '';
      onConnectionChanged?.();
      state.editingSetup = true;
      state.modeDraft = 'use_existing';
      if (mode === 'browser') await writeLocalBinding?.(null);
      state.conflicts = [];
      state.resolutions = Object.create(null);
      state.issue = '';
      setAttention('');
      await refresh();
      setStatusMessage('Repository disconnected. Local library preserved.');
    } catch (err) {
      setStatusMessage(err.message || 'Could not disconnect repository.', true);
    } finally {
      state.busy = false;
      render();
    }
  }

  async function signOut() {
    if (state.busy) return;
    state.busy = true;
    scheduler.stop();
    render();
    try {
      await client.logout();
      if (state.serviceStatus) state.serviceStatus.connected = false;
      state.issue = 'auth';
      scheduler.pause();
      onConnectionChanged?.();
      state.installations = [];
      state.repositories = [];
      state.simulatedPendingState = null;
      await refresh();
      setStatusMessage('Signed out of GitHub on this server. Local library preserved.');
    } catch (err) {
      setStatusMessage(err.message || 'Could not sign out.', true);
    } finally {
      state.busy = false;
      render();
    }
  }

  const renderActions = {
    onRefresh: force => refresh(force),
    onStartOAuth: intent => startOAuth(intent),
    onManualSync: manualSync,
    onDisconnectRepo: disconnectRepo,
    onSignOut: signOut,
    onCancelSetup: cancelSetup,
    onFinishSimulation: finishSimulation,
    onCreateAndBind: createAndBind,
    onBindSelectedRepo: bindSelectedRepo,
    onOpenManualRepositorySetup: openManualRepositorySetup,
    onEditSetup: () => { state.editingSetup = true; render(); },
    onSelectRepo: value => { state.selectedRepoFullName = value; },
    onBranchInput: value => { state.branchOverride = value; },
    onRepoDraftInput: value => { state.repoDraft = value; },
    onModeDraftChange: value => { state.modeDraft = value; },
    onSelectInstallation: async id => {
      state.selectedInstId = id;
      await loadRepositoriesForSelected();
      render();
    },
    onResolutionChange: (conflict, key, side) => {
      if (mode === 'canonical') state.resolutions[key] = side;
      else state.resolutions[key] = {pair: conflict.pair, side};
    },
    onToggleAuto: async enabled => {
      state.autoEnabled = enabled;
      await writeAutoOption?.(state.autoEnabled);
      dispatchSyncState();
      scheduler.schedule();
    },
    onSubmitConnect: async ({mode: draftMode, repoName, branch, signedIn}) => {
      const draft = {
        mode: draftMode,
        repoName,
        branch,
        shareCollectionId: effectiveShareCollectionId(),
      };
      if (!signedIn) { await startOAuth(draft); return; }
      try {
        draft.repoName = validRepoName(draft.repoName);
        const res = await client.updateOnboarding({...draft, resume: true});
        state.serviceStatus.onboarding = res.onboarding;
        rememberCreateIntent(res.onboarding.onboardingId, draft);
        state.editingSetup = false;
        state.fallbackDetails = null;
        await refresh();
      } catch (err) { setStatusMessage(err.message, true); }
    },
  };

  function render() {
    onStatusChange?.(state.serviceStatus);
    renderGitHubConnect(container, state, {mode, isEnabled}, renderActions);
  }

  async function refresh(force = false) {
    let health;
    try {
      health = await client.probeHealth(force === true);
      if (!health.available) throw new Error(health.error || 'The sign-in service is temporarily unavailable. Changes are saved on this device; try again.');
      state.autoEnabled = await readAutoOption?.() ?? true;
      state.dirty = Boolean(await readSyncDirty?.());
      state.serviceStatus = await client.getStatus({force: force === true});
      if (state.connectionProblem && state.lastErrorText === state.connectionProblem) state.lastErrorText = '';
      state.connectionProblem = '';
      if (state.issue === 'waiting' || state.issue === 'auth') state.issue = '';
      onServiceAvailability?.(true, health);
    } catch (error) {
      // A transport failure is not a disconnect. Keep the last server-verified
      // status; cold starts may show local repository context, never authorize from it.
      state.localConnection = null;
      try {
        const saved = await readLocalBinding?.();
        if (saved?.mode === 'service' && SAFE_FULL_REPO.test(saved.repo || '') && SAFE_BRANCH.test(saved.branch || ''))
          state.localConnection = {repoFullName: saved.repo, branch: saved.branch};
      } catch {}
      if (error.authRequired) {
        if (state.serviceStatus) state.serviceStatus.connected = false;
        state.issue = 'auth';
        scheduler.pause();
        setAttention('Reconnect GitHub in Settings');
        state.connectionProblem = 'Reconnect GitHub in Settings. Your edits are saved.';
      } else {
        if (!['auth', 'workspace', 'conflict'].includes(state.issue)) state.issue = navigator.onLine ? 'waiting' : 'offline';
        state.connectionProblem = error.message || 'Could not check the GitHub connection. Changes are saved on this device; try again.';
      }
      onServiceAvailability?.(health?.available === true, health);
      setStatusMessage(state.connectionProblem, true);
      dispatchSyncState();
      render();
      return false;
    }
    onStatusChange?.(state.serviceStatus);
    const onboarding = state.serviceStatus.onboarding;
    try {
      const url = new URL(location.href);
      const setupReturn = mode === 'browser' && url.searchParams.get('github') === 'setup';
      if (setupReturn) {
        // GitHub's post-install Setup URL may open in a fresh tab. This marker
        // restores the view only; installation/repo authority comes from the service.
        for (const key of ['github', 'installation_id', 'setup_action']) url.searchParams.delete(key);
        history.replaceState(history.state, '', url.pathname + url.search + url.hash);
      }
      const oauthReturn = onboarding && ['authenticated', 'awaiting_installation', 'awaiting_fallback_install', 'cancelled'].includes(onboarding.status) &&
        sessionStorage.getItem('inntake-oauth-return') === onboarding.onboardingId;
      if (oauthReturn || (setupReturn && state.serviceStatus.connected && state.serviceStatus.githubUser)) {
        sessionStorage.removeItem('inntake-oauth-return');
        const panel = container.closest('details');
        if (panel) panel.open = true;
        const dialog = container.closest('dialog');
        if (dialog && !dialog.open) dialog.showModal();
      }
    } catch {}
    await persistShareCollectionIdIfNeeded();
    if (state.serviceStatus.connected && !state.serviceStatus.binding?.bound) {
      await loadInstallationsAndRepos();
      const flow = state.serviceStatus.onboarding;
      let approved;
      try { approved = JSON.parse(sessionStorage.getItem('inntake-create-intent')); } catch {}
      const intent = flow?.intent;
      if (intent?.mode === 'create' && (flow.fallback || !state.installations.some(canCreateRepository))) {
        rememberCreateIntent(flow.onboardingId, {mode: 'use_existing'});
        approved = null;
      }
      if (!state.busy && isEnabled() && state.selectedInstId && flow?.status === 'authenticated' &&
          intent?.mode === 'create' && Array.isArray(approved) && approved[0] === flow.onboardingId &&
          approved[1] === intent.repoName && approved[2] === intent.branch) {
        try { sessionStorage.removeItem('inntake-create-intent'); } catch {}
        await createAndBind(intent.repoName, intent.branch);
        return true;
      }
    }
    if (state.serviceStatus.binding?.bound && state.serviceStatus.binding?.verified) {
      if (mode === 'canonical' && !state.busy && navigator.onLine) {
        try {
          const job = await readCanonicalJob(client, state.canonicalFollow);
          if (job?.status === 'running') {
            runSync(false, job).then(result => {
              if (result?.pause) scheduler.pause();
              else scheduler.resume(result?.pending ? 1200 : 45000);
            }).catch(() => scheduler.schedule(15000));
            return true;
          }
        } catch {}
      }
      scheduler.resume();
    } else scheduler.stop();
    dispatchSyncState();
    render();
    return true;
  }

  window.addEventListener('inntake-draft-input', scheduler.typing);
  window.addEventListener('inntake-local-edit', event => {
    state.dirty = true;
    state.editGeneration++;
    dispatchSyncState();
    scheduler.edited(event);
  });
  window.addEventListener('online', () => {
    if (state.issue === 'offline') state.issue = '';
    dispatchSyncState();
    scheduler.schedule();
  });
  window.addEventListener('offline', () => {
    scheduler.stop();
    if (state.serviceStatus?.binding?.bound) {
      state.issue = 'offline';
      setStatusMessage('Offline · changes saved on this device');
    }
    dispatchSyncState();
  });
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) scheduler.stop();
    else scheduler.schedule();
  });
  window.addEventListener('pageshow', () => scheduler.schedule());

  return {
    refresh,
    manualSync,
    // A pull may check an existing connection, but must never adopt a library
    // or apply conflict choices that are waiting for confirmation in Settings.
    refreshConnected() {
      const {connected, binding} = state.serviceStatus || {};
      if (!isEnabled() || !connected || !binding?.bound || !binding.verified) return null;
      if (state.busy) return {pending: true};
      if (state.conflicts.length || ['auth', 'workspace', 'conflict'].includes(state.issue)) return {pause: true};
      // Check the remote now without enabling manual setup or owner adoption.
      return performSync(syncContext, false, null, {forceCheck:true});
    },
    scheduler,
    getStatus: () => state.serviceStatus,
    isBusy: () => state.busy,
  };
}

export async function initCanonicalGitHubConnect({
  onSyncImported,
  getCsrfToken,
  setCsrfToken,
} = {}) {
  const panel = document.querySelector('#github-connect-panel');
  const root = panel?.querySelector('.github-connect-root');
  if (!panel || !root) return null;

  const autoKey = 'inntake-canonical-auto-sync-v1';
  const client = createServiceClient({getCsrfToken, setCsrfToken});
  const controller = mountGitHubConnect(root, {
    client,
    mode: 'canonical',
    onSyncImported,
    readAutoOption: () => {
      try { return localStorage.getItem(autoKey) !== 'false'; } catch { return true; }
    },
    writeAutoOption: value => {
      try { localStorage.setItem(autoKey, value ? 'true' : 'false'); } catch {}
    },
    onServiceAvailability: available => {
      panel.hidden = !available;
    },
  });
  await controller?.refresh();
  return controller;
}
