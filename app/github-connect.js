// Client and UI controller for Inntake Library Access Service (GitHub App OAuth, onboarding, binding, and sync).
// Uses session cookies + CSRF. Direct browser sync receives only a short-lived,
// one-repo installation token in memory, never App secrets or user OAuth tokens.
import {renderSyncConflict, conflictDecisionAllowed} from './sync-conflicts.js';

export function createAutoSync({work, available, clock = Date.now, timers = globalThis}) {
  let timer, running = false, pending = false, blocked = false, failures = 0, retryAt = 0;
  function stop() { timers.clearTimeout(timer); timer = undefined; }
  function schedule(delay = 0) {
    stop();
    if (blocked || !available()) return;
    if (running) { pending = true; return; }
    timer = timers.setTimeout(tick, Math.max(delay, retryAt - clock()));
  }
  async function tick() {
    if (!available() || blocked || running) return;
    running = true;
    pending = false;
    try {
      const result = await work();
      blocked = !!result?.pause;
      pending ||= !!result?.pending;
      failures = 0;
      retryAt = 0;
    } catch (error) {
      failures++;
      retryAt = clock() + Math.max(error.retryAfter || 0, Math.min(900000, 5000 * 2 ** Math.min(failures - 1, 8)));
    } finally {
      running = false;
      schedule(pending ? 1200 : failures ? 0 : 45000);
    }
  }
  return {schedule, stop, pause() { blocked = true; stop(); }, resume(delay = 0, {resetBackoff = false} = {}) { blocked = false; if (resetBackoff) { retryAt = 0; failures = 0; } schedule(delay); }};
}

const SAFE_BRANCH = /^[a-z\d][a-z\d._/-]{0,127}$/i;
const SAFE_REPO_NAME = /^[a-z\d][a-z\d_.-]{0,99}$/i;
const SAFE_FULL_REPO = /^[a-z\d][a-z\d-]{0,38}\/[a-z\d_.-]{1,100}$/i;

function isSafeGitHubWebUrl(value) {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && url.hostname === 'github.com' && !url.username && !url.password;
  } catch { return false; }
}

export function resolveServiceOrigin(config = globalThis.__INNTAKE_ACCESS_CONFIG__) {
  if (!config || !config.serviceOrigin) return '';
  const {serviceOrigin, allowedOrigins} = config;
  if (!Array.isArray(allowedOrigins) || !allowedOrigins.includes(serviceOrigin)) {
    throw new Error('Access service origin is not in the explicit allowlist.');
  }
  let parsed;
  try { parsed = new URL(serviceOrigin); }
  catch { throw new Error('Invalid access service origin.'); }
  const loopback = parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost';
  const validScheme = parsed.protocol === 'https:' || (parsed.protocol === 'http:' && loopback);
  if (!validScheme || parsed.origin !== serviceOrigin || parsed.username || parsed.password || parsed.pathname !== '/' || parsed.search || parsed.hash) {
    throw new Error('Invalid access service origin.');
  }
  return parsed.origin;
}

// Large first uploads keep running on the broker after a phone backgrounds Safari.
export function createArchivePush(request, {pause = ms => new Promise(resolve => setTimeout(resolve, ms))} = {}) {
  let pending = null;
  return async payload => {
    const signature = JSON.stringify(payload);
    let job;
    if (!pending) {
      pending = {id: crypto.randomUUID(), signature};
      try {
        const response = await request('/api/github/sync/push', {
          method: 'POST', body: {...payload, background: true, requestId: pending.id}, timeoutMs: 10000,
        });
        if (!response?.job) { pending = null; return response; }
        job = response.job;
      } catch (error) {
        if (error.status) { pending = null; throw error; }
        // A lost reply is followed by a read, never a second upload.
      }
    }
    const samePayload = pending.signature === signature;
    let unavailable = 0;
    while (true) {
      if (globalThis.navigator?.onLine === false) throw new TypeError('Offline · changes saved on this device');
      if (!job) {
        try {
          job = (await request('/api/github/browser-jobs/' + encodeURIComponent(pending.id), {timeoutMs: 6000}))?.job;
          unavailable = 0;
        } catch (error) {
          if (error.status === 404) pending = null;
          if ((error.status && error.status < 500 && error.status !== 429) || ++unavailable >= 3) throw error;
          await pause(Math.max(2500 * unavailable, error.retryAfter || 0));
          continue;
        }
      }
      if (!job || job.id !== pending.id) throw new Error('Could not confirm this sync. Your edits are saved.');
      if (job.status === 'complete') {
        pending = null;
        if (!samePayload) {
          const error = new Error('The previous sync finished. Check GitHub again to merge your latest edits.');
          error.status = 409; error.code = 'remote_head_changed'; throw error;
        }
        return job.result;
      }
      if (job.status === 'failed') {
        pending = null;
        const error = new Error(job.error?.message || 'Could not finish syncing. Your edits are saved.');
        Object.assign(error, job.error || {});
        error.authRequired = error.status === 401;
        throw error;
      }
      if (job.status !== 'running') throw new Error('Unknown sync status. Your edits are saved.');
      job = null;
      await pause(globalThis.document?.hidden ? 8000 : 2500);
    }
  };
}

let sharedCsrfToken = null;
export function getSharedCsrfToken() { return sharedCsrfToken; }
export function setSharedCsrfToken(token) {
  sharedCsrfToken = typeof token === 'string' && token ? token : null;
}

let sharedServiceClient = null;
let sharedServiceOptions = null;
export function getSharedServiceClient(options = {}) {
  const {network, origin, getCsrfToken, setCsrfToken, workspaceAccount, invalidateWorkspaceConnection} = options;
  const isDefault = network === undefined && origin === undefined && getCsrfToken === undefined && setCsrfToken === undefined;
  if (!isDefault) return createServiceClient(options);
  if (sharedServiceClient && (!workspaceAccount || !sharedServiceOptions.workspaceAccount || sharedServiceOptions.workspaceAccount === workspaceAccount)) {
    if (workspaceAccount && !sharedServiceOptions.workspaceAccount) {
      sharedServiceOptions = {workspaceAccount, invalidateWorkspaceConnection: invalidateWorkspaceConnection || sharedServiceOptions.invalidateWorkspaceConnection};
      sharedServiceClient = createServiceClient({
        workspaceAccount: sharedServiceOptions.workspaceAccount,
        invalidateWorkspaceConnection: () => sharedServiceOptions.invalidateWorkspaceConnection?.(),
        getCsrfToken: getSharedCsrfToken,
        setCsrfToken: setSharedCsrfToken,
      });
    } else if (invalidateWorkspaceConnection && !sharedServiceOptions.invalidateWorkspaceConnection) {
      sharedServiceOptions.invalidateWorkspaceConnection = invalidateWorkspaceConnection;
    }
    return sharedServiceClient;
  }
  sharedServiceOptions = {workspaceAccount, invalidateWorkspaceConnection};
  sharedServiceClient = createServiceClient({
    workspaceAccount: sharedServiceOptions.workspaceAccount,
    invalidateWorkspaceConnection: () => sharedServiceOptions.invalidateWorkspaceConnection?.(),
    getCsrfToken: getSharedCsrfToken,
    setCsrfToken: setSharedCsrfToken,
  });
  return sharedServiceClient;
}

export function createServiceClient({
  network = globalThis.fetch?.bind(globalThis),
  origin = resolveServiceOrigin(),
  workspaceAccount, invalidateWorkspaceConnection,
  getCsrfToken,
  setCsrfToken,
} = {}) {
  if (typeof network !== 'function') throw new Error('Network fetch implementation is required.');
  let csrfToken = getCsrfToken?.() || null;
  let transport = null;
  let cachedHealth = null;
  let probingHealth = null;
  let cachedStatus = null;
  let statusInFlight = null;
  let credentialEpoch = 0;
  const credentialListeners = new Set();
  function clearSyncCredentials() {
    credentialEpoch++;
    transport = null;
    cachedStatus = null;
    statusInFlight = null;
    for (const clear of credentialListeners) clear();
  }
  globalThis.window?.addEventListener?.('inntake-connection-changed', clearSyncCredentials);

  function readCsrf() {
    return csrfToken || getCsrfToken?.() || null;
  }
  function updateCsrf(token) {
    if (typeof token === 'string' && token) {
      csrfToken = token;
      setCsrfToken?.(token);
    }
  }

  function urlFor(path) {
    if (typeof path !== 'string' || !path.startsWith('/') || path.startsWith('//')) {
      throw new Error('Invalid service route.');
    }
    return origin + path;
  }

  function credentialsMode() {
    if (!origin || typeof location === 'undefined') return 'same-origin';
    return origin === location.origin ? 'same-origin' : 'include';
  }

  // Stable labels distinguish transport failures without exposing URLs, tokens or library data.
  async function serviceResponse(path, init, timeoutMs = 30000) {
    const labels = {
      '/api/health': ['service_health', 'connection check'],
      '/api/auth/session': ['service_session', 'session check'],
      '/api/github/status': ['service_status', 'account check'],
      '/api/github/sync/token': ['service_sync_token', 'sync access'],
    };
    const [stage, label] = labels[path] || ['service_request', 'request'];
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await network(urlFor(path), {...init, signal: controller.signal});
      let data;
      try { data = await response.json(); }
      catch (cause) {
        // Headers already establish an HTTP denial/rate limit even if its body is lost.
        if (!response.ok) return {response, data: null};
        if (cause instanceof SyntaxError) throw Object.assign(new Error(`The sign-in service returned an invalid response (${label}). Changes are saved on this device.`, {cause}),
          {code: 'service_payload', stage});
        throw cause;
      }
      return {response, data};
    } catch (cause) {
      if (cause.code === 'service_payload') throw cause;
      const message = controller.signal.aborted ? 'The sign-in service timed out' : 'Could not reach the sign-in service';
      throw Object.assign(new Error(`${message} (${label}). Changes are saved on this device; try again.`, {cause}),
        {code: 'service_network', stage, retryable: true});
    } finally { clearTimeout(timer); }
  }

  async function probeHealth(force = false) {
    if (!force && cachedHealth?.available) {
      transport = cachedHealth.transport;
      return cachedHealth;
    }
    if (!force && probingHealth) return probingHealth;
    const work = (async () => {
      transport = null;
      cachedHealth = null;
      try {
        const {response, data} = await serviceResponse('/api/health', {
          method: 'GET',
          cache: 'no-store',
          credentials: credentialsMode(),
          redirect: 'error',
          referrerPolicy: 'no-referrer',
        });
        if (!response.ok) return {available: false, status: response.status, app: null};
        if (!data || data.app !== 'inntake-library-access') {
          return {available: false, status: response.status, app: data?.app || null};
        }
        const declaredTransport = data.capabilities?.transport;
        const nonLiveArchive = data.providerMode === 'simulation' || data.simulated === true || (data.providerMode === 'live' && data.liveConfigured === false);
        transport = declaredTransport === 'github-direct' ? 'github-direct' :
          nonLiveArchive && (declaredTransport === undefined || declaredTransport === 'archive') ? 'archive' : null;
        cachedHealth = {
          available: true,
          app: data.app,
          version: data.version,
          libraryId: data.libraryId || null,
          providerMode: data.providerMode || 'live',
          simulated: data.simulated === true,
          liveConfigured: data.liveConfigured === true,
          collectionSharing: data.capabilities?.collectionSharing !== false,
          linkPreviews: data.capabilities?.linkPreviews === true,
          publicPlaylistRelay: data.capabilities?.publicPlaylistRelay === true,
          transport,
        };
        return cachedHealth;
      } catch (error) {
        return {available: false, status: 0, app: null, error: error?.message || 'Service unreachable.', code: error.code, stage: error.stage};
      }
    })();
    probingHealth = work;
    try { return await work; } finally { if (probingHealth === work) probingHealth = null; }
  }

  async function ensureSession(force = false) {
    if (force) { csrfToken = null; setCsrfToken?.(null); }
    const existing = !force ? readCsrf() : null;
    if (existing) { csrfToken = existing; return {csrfToken: existing}; }
    const {response, data} = await serviceResponse('/api/auth/session', {
      method: 'GET',
      cache: 'no-store',
      credentials: credentialsMode(),
      redirect: 'error',
      referrerPolicy: 'no-referrer',
      headers: {Accept: 'application/json'},
    });
    if (!response.ok) {
      const err = new Error(data?.error || 'Could not initialize service session.');
      err.status = response.status;
      err.code = data?.code || 'session_error';
      err.authRequired = response.status === 401 || ['auth_required', 'missing_session'].includes(data?.code);
      throw err;
    }
    updateCsrf(data?.csrfToken);
    return data;
  }

  async function request(path, {method = 'GET', body, retriedCsrf = false, timeoutMs = 30000} = {}) {
    const upper = method.toUpperCase();
    const mutating = !['GET', 'HEAD', 'OPTIONS'].includes(upper);
    if (mutating) {
      cachedStatus = null;
      statusInFlight = null;
      if (!readCsrf()) await ensureSession();
    }
    const headers = {Accept: 'application/json'};
    const activeCsrf = readCsrf();
    if (mutating) {
      headers['Content-Type'] = 'application/json';
      if (activeCsrf) headers['X-CSRF-Token'] = activeCsrf;
    }
    const init = {
      method: upper,
      cache: 'no-store',
      credentials: credentialsMode(),
      redirect: 'error',
      referrerPolicy: 'no-referrer',
      headers,
    };
    if (mutating) init.body = JSON.stringify(body === undefined ? {} : body);

    const {response, data} = await serviceResponse(path, init, timeoutMs);
    updateCsrf(data?.csrfToken);
    if (mutating) { cachedStatus = null; statusInFlight = null; }

    if (!response.ok) {
      if (mutating && response.status === 403 && data?.code === 'csrf_failed' && !retriedCsrf) {
        await ensureSession(true);
        return request(path, {method: upper, body, retriedCsrf: true, timeoutMs});
      }
      const err = new Error(data?.error || `Service request failed (${response.status}).`);
      err.status = response.status;
      err.code = data?.code || '';
      err.details = data || {};
      err.simulated = data?.simulated === true;
      err.notConfigured = response.status === 503 || data?.code === 'live_not_configured';
      const limited = response.status === 429 || response.headers?.has?.('retry-after');
      err.authRequired = !limited && (
        response.status === 401
        || ['auth_required', 'missing_session', 'oauth_provider_error'].includes(data?.code)
      );
      if (limited) {
        const retryAfterHeader = Number(response.headers?.get?.('retry-after'));
        err.retryAfter = Number.isFinite(retryAfterHeader) && retryAfterHeader > 0 ? retryAfterHeader * 1000 : 15000;
      }
      throw err;
    }
    return data;
  }

  const currentWorkspace = workspaceAccount && (options => workspaceAccount(() => request('/api/github/status'), options));
  async function setupRequest(path, body, allowAdoption = false) {
    if (!currentWorkspace && globalThis.location?.pathname?.startsWith('/app/')) throw Error('Could not verify the owner of this device library.');
    const check = await currentWorkspace?.({allowAdoption});
    await check?.();
    return request(path, {method: 'POST', body, retriedCsrf: Boolean(check)});
  }

  return {
    origin,
    requiresWorkspaceLease: Boolean(workspaceAccount) || globalThis.location?.pathname?.startsWith('/app/') === true,
    workspaceLease: currentWorkspace,
    workspaceGeneration: workspaceAccount?.generation,
    probeHealth,
    getTransport: async () => {
      const health = transport === null ? await probeHealth() : null;
      if (transport === null) {
        const error = new Error('Direct GitHub sync could not be verified. Changes are saved on this device. Try again later.');
        error.code = 'sync_transport_unavailable'; error.retryable = true;
        if (health?.code === 'service_network') { error.message = health.error; error.stage = health.stage; }
        if (health?.status >= 400) error.status = health.status;
        throw error;
      }
      return transport;
    },
    get credentialEpoch() { return credentialEpoch; },
    clearSyncCredentials,
    onCredentialsChanged: clear => { credentialListeners.add(clear); return () => credentialListeners.delete(clear); },
    getSyncToken: binding => request('/api/github/sync/token', {method: 'POST', body: binding}),
    getPublicationStatus: () => request('/api/github/publication/status'),
    createPublicationRepository: payload => setupRequest('/api/github/publication/create', payload),
    bindPublicationRepository: payload => setupRequest('/api/github/publication/bind', payload),
    unbindPublicationRepository: async () => { invalidateWorkspaceConnection?.(); clearSyncCredentials(); return request('/api/github/publication/unbind', {method: 'POST', body: {}}); },
    getPublicationToken: binding => request('/api/github/publication/token', {method: 'POST', body: binding}),
    ensureSession,
    request,
    getStatus: async ({force = false} = {}) => {
      const now = Date.now();
      const epoch = credentialEpoch;
      const gen = workspaceAccount?.generation?.();
      if (!force && cachedStatus && now - cachedStatus.at < 2500 &&
          cachedStatus.epoch === epoch && cachedStatus.generation === gen) {
        return cachedStatus.value;
      }
      if (!force && statusInFlight && statusInFlight.epoch === epoch && statusInFlight.generation === gen) {
        return statusInFlight.promise;
      }
      const pending = {epoch, generation: gen, promise: null};
      pending.promise = (async () => {
        const status = await request('/api/github/status');
        if (!status || typeof status !== 'object' || typeof status.connected !== 'boolean')
          throw Object.assign(new Error('The sign-in service returned an invalid account response. Changes are saved on this device.'), {code: 'service_payload', stage: 'service_status'});
        await workspaceAccount?.observeSession?.(status);
        const postGen = workspaceAccount?.generation?.();
        if (credentialEpoch === epoch) {
          cachedStatus = {value: status, at: Date.now(), epoch: credentialEpoch, generation: postGen};
        }
        return status;
      })();
      statusInFlight = pending;
      try { return await pending.promise; } finally { if (statusInFlight === pending) statusInFlight = null; }
    },
    getOnboarding: () => request('/api/github/onboarding'),
    updateOnboarding: patch => request('/api/github/onboarding', {method: 'PATCH', body: patch}),
    cancelOnboarding: () => request('/api/github/onboarding/cancel', {method: 'POST', body: {}}),
    startConnect: intent => { invalidateWorkspaceConnection?.(); clearSyncCredentials(); return request('/api/github/connect/start', {method: 'POST', body: intent}); },
    simulateComplete: (state, outcome = 'approve') =>
      request('/api/github/connect/simulate-complete', {method: 'POST', body: {state, outcome}}),
    listInstallations: () => request('/api/github/installations'),
    listInstallationRepositories: installationId =>
      request(`/api/github/installations/${Number(installationId)}/repositories`),
    createPrivateLibrary: payload => setupRequest('/api/github/repo/create', payload, true),
    bindExistingRepository: payload => setupRequest('/api/github/repo/bind', payload, true),
    unbindRepository: async () => { invalidateWorkspaceConnection?.(); clearSyncCredentials(); return request('/api/github/repo/unbind', {method: 'POST', body: {}}); },
    logout: async () => {
      invalidateWorkspaceConnection?.(); clearSyncCredentials();
      const res = await request('/api/auth/logout', {method: 'POST', body: {}});
      csrfToken = null; setCsrfToken?.(null);
      return res;
    },
    syncState: jobId => request('/api/github/sync/state' + (jobId ? '?job=' + encodeURIComponent(jobId) : ''), {timeoutMs: 6000}),
    syncCanonical: payload => request('/api/github/sync', {method: 'POST', body: payload || {}, timeoutMs: payload?.background ? 10000 : 60000}),
    pullArchive: payload => request('/api/github/sync/pull', {method: 'POST', body: payload || {}, timeoutMs: 60000}),
    pushArchive: createArchivePush(request),
  };
}

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = String(text);
  return node;
}

function showTime(iso) {
  if (!iso) return '';
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? '' : date.toLocaleString(undefined, {dateStyle: 'short', timeStyle: 'short'});
}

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
  mode = 'canonical', // 'canonical' | 'browser'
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

  let serviceStatus = null;
  let connectionProblem = '';
  let localConnection = null; // Display context only; never used as server authority or a sync binding.
  let installations = [];
  let repositories = [];
  let selectedInstId = null;
  let selectedRepoFullName = '';
  let simulatedPendingState = null;
  let editingSetup = false;
  let branchOverride = '';
  let repoDraft = '';
  let modeDraft = '';
  let fallbackDetails = null;
  let conflicts = [];
  let resolutions = Object.create(null);
  let busy = false;
  let transferring = false;
  let issue = '';
  let dirty = false;
  let editGeneration = 0;
  let canonicalFollow = null;
  let autoEnabled = true;
  let pendingShareId = queryShareCollectionId();
  let lastErrorText = '';
  let lastSuccessText = '';

  const settingsButton = document.querySelector('#settings-open');
  function setAttention(message) {
    if (!settingsButton) return;
    settingsButton.dataset.syncAttention = message ? 'true' : 'false';
    settingsButton.title = message || '';
  }

  function dispatchSyncState() {
    if (!isEnabled()) return;
    let state = '';
    const bound = Boolean(serviceStatus?.binding?.bound && serviceStatus?.binding?.verified);
    if (issue) state = issue;
    else if (!bound) state = dirty ? 'local' : '';
    else if (!navigator.onLine) state = 'offline';
    else if (transferring || (busy && !serviceStatus.binding.lastSyncedAt)) state = 'syncing';
    else if (!autoEnabled && dirty) state = 'paused';
    else state = dirty ? 'pending' : 'synced';
    window.dispatchEvent(new CustomEvent('inntake-sync-state', {detail: state}));
  }

  function setStatusMessage(text, isError = false) {
    if (isError) {
      lastErrorText = text;
      lastSuccessText = '';
    } else {
      lastSuccessText = text;
      lastErrorText = '';
    }
    const statusEl = container.querySelector('[data-role="connect-status"]');
    if (statusEl) statusEl.textContent = text;
  }

  function reportProgress(message, progress) {
    setStatusMessage(message);
    if (progress) window.dispatchEvent(new CustomEvent('inntake-sync-progress', {detail: progress}));
  }

  function effectiveShareCollectionId() {
    return serviceStatus?.onboarding?.intent?.shareCollectionId || pendingShareId || null;
  }

  async function persistShareCollectionIdIfNeeded() {
    if (!pendingShareId || !serviceStatus || serviceStatus.onboarding?.intent?.shareCollectionId === pendingShareId) return;
    try {
      const updated = await client.updateOnboarding({shareCollectionId: pendingShareId});
      if (updated?.onboarding) serviceStatus.onboarding = updated.onboarding;
    } catch {}
  }

  const canBindRepository = installation => installation.eligible && installation.permissions?.contents === 'write';
  const canCreateRepository = installation => canBindRepository(installation) && installation.eligibleForCreate;

  async function loadRepositoriesForSelected() {
    const previousRepo = selectedRepoFullName;
    repositories = [];
    selectedRepoFullName = '';
    const create = serviceStatus?.onboarding?.intent?.mode === 'create' && !serviceStatus?.onboarding?.fallback;
    if (!serviceStatus?.connected || create || !selectedInstId) return;
    try {
      const result = await client.listInstallationRepositories(selectedInstId);
      repositories = (result.repositories || []).filter(r => r.eligible);
      const wanted = serviceStatus.onboarding?.intent?.selectedRepo || previousRepo;
      const match = repositories.find(r => r.fullName.toLowerCase() === wanted.toLowerCase());
      selectedRepoFullName = match?.fullName || (!wanted && repositories.length === 1 ? repositories[0].fullName : '');
    } catch (err) {
      repositories = []; selectedRepoFullName = '';
      if (err.authRequired) {
        serviceStatus.connected = false;
        issue = 'auth';
        setAttention('Reconnect GitHub in Settings');
        setStatusMessage(err.message || 'GitHub session expired. Reconnect GitHub.', true);
      } else {
        setStatusMessage(err.message || 'Could not inspect GitHub repositories.', true);
      }
    }
  }

  async function loadInstallationsAndRepos() {
    if (!serviceStatus?.connected) {
      installations = [];
      repositories = [];
      return;
    }
    try {
      const instRes = await client.listInstallations();
      installations = instRes.installations || [];
      const create = serviceStatus.onboarding?.intent?.mode === 'create' && !serviceStatus.onboarding?.fallback;
      const candidates = installations.filter(create ? canCreateRepository : canBindRepository);
      const preferred = candidates.find(i => i.id === selectedInstId) || (candidates.length === 1 ? candidates[0] : null);
      selectedInstId = preferred?.id || null;
      await loadRepositoriesForSelected();
    } catch (err) {
      installations = []; repositories = []; selectedInstId = null; selectedRepoFullName = '';
      if (err.authRequired) {
        serviceStatus.connected = false;
        issue = 'auth';
        setAttention('Reconnect GitHub in Settings');
        setStatusMessage(err.message || 'GitHub session expired. Reconnect GitHub.', true);
      } else {
        setStatusMessage(err.message || 'Could not inspect GitHub installations.', true);
      }
    }
  }

  async function readCanonicalJob() {
    const id = canonicalFollow?.id;
    try {
      return (await client.syncState(id))?.job || null;
    } catch (error) {
      if (!id || error.status !== 404) throw error;
      return (await client.syncState())?.job || null;
    }
  }

  async function syncOrFollowCanonicalJob(payload, knownJob) {
    let job = knownJob;
    if (!canonicalFollow) {
      if (!job) {
        const previous = await readCanonicalJob();
        if (previous?.status === 'running') {
          job = previous;
        } else {
          canonicalFollow = {id: null, previousId: previous?.id};
          try {
            const response = await client.syncCanonical({...payload, background: true});
            if (response && !response.job) {
              canonicalFollow = null;
              return response;
            }
            job = response?.job;
          } catch (error) {
            if (error.status) {
              canonicalFollow = null;
              throw error;
            }
            // The reply can be lost after the server starts work. Discover it with GET.
          }
        }
      }
      canonicalFollow ||= {id: job?.id, previousId: null};
    }

    let unavailable = 0;
    let missing = 0;
    const pause = delay => new Promise(resolve => setTimeout(resolve, delay));
    while (true) {
      if (!navigator.onLine) throw new Error('Offline · changes saved on this device');
      if (!job) {
        try {
          job = await readCanonicalJob();
          unavailable = 0;
        } catch (error) {
          if ((error.status && error.status < 500 && error.status !== 429) || ++unavailable >= 3) throw error;
          await pause(Math.max(2500 * unavailable, error.retryAfter || 0));
          continue;
        }
      }
      if (!job || typeof job.id !== 'string' || !job.id || job.id === canonicalFollow.previousId) {
        if (++missing >= 3) {
          canonicalFollow = null;
          throw new Error('Could not confirm the last sync. Try again.');
        }
        job = null;
        await pause(1500);
        continue;
      }

      canonicalFollow.id = job.id;
      if (job.status !== 'running') {
        canonicalFollow = null;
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

  async function performSync(manual, knownJob = null) {
    if (!isEnabled()) return {pause: true};
    if (busy) return {pending: true};
    const binding = serviceStatus?.binding;
    if (!binding?.bound) return {pause: true};
    if (!navigator.onLine) {
      issue = 'offline';
      dispatchSyncState();
      setStatusMessage('Offline · changes saved on this device');
      return;
    }
    if (conflicts.length && !manual && !canonicalFollow && !knownJob) return {pause: true};
    if (conflicts.length && manual && !canonicalFollow && !knownJob) {
      const unresolved = conflicts.some(c => {
        const key = mode === 'canonical' ? c.path : c.key;
        const picked = mode === 'canonical' ? resolutions[key] : resolutions[key]?.side;
        return !conflictDecisionAllowed(c, picked, mode === 'canonical');
      });
      if (unresolved) {
        setStatusMessage('Choose what to keep for each overlapping edit, then Sync now.', true);
        return {pause: true};
      }
    }

    const startingGeneration = editGeneration;
    busy = true;
    transferring = true;
    issue = '';
    dispatchSyncState();
    setStatusMessage('Syncing…');
    window.dispatchEvent(new CustomEvent('inntake-sync-progress', {detail: {phase: 'checking', completed: 0, total: 0}}));
    render();
    try {
      let result;
      if (mode === 'canonical') {
        try {
          const payload = {direction: 'both'};
          if (Object.keys(resolutions).length) payload.resolutions = resolutions;
          result = await syncOrFollowCanonicalJob(payload, knownJob);
        } catch (err) {
          if (err.status === 409 && err.code === 'sync_conflict' && Array.isArray(err.details?.conflicts)) {
            conflicts = err.details.conflicts;
            resolutions = Object.create(null);
            issue = 'conflict';
            setAttention('Review sync conflicts in Settings');
            setStatusMessage('These changed on both devices. Choose each version, then sync again.', true);
            return {pause: true};
          }
          throw err;
        }
        conflicts = [];
        resolutions = Object.create(null);
        dirty = editGeneration !== startingGeneration;
        issue = '';
        setAttention('');
        try { serviceStatus = await client.getStatus(); } catch {}
        if (result.downloaded > 0 || result.status === 'synced') onSyncImported?.();
        const syncedLabel = result.status === 'up_to_date'
          ? 'Up to date'
          : `Synced (${result.uploaded || 0} up, ${result.downloaded || 0} down) · ${showTime(result.syncedAt)}`;
        setStatusMessage(syncedLabel);
        return dirty ? {...result, pending: true} : result;
      }

      // Browser-local IndexedDB sync through narrow archive endpoints
      await prepareBrowserBinding?.(binding);
      const localBinding = await readLocalBinding?.();
      const targetKey = `${binding.repoFullName.toLowerCase()}#${binding.branch}`;
      if (localBinding && localBinding.binding && localBinding.binding !== targetKey) {
        throw new Error(`This browser library is bound to ${localBinding.binding}. Disconnect before syncing ${targetKey}.`);
      }
      result = await syncBrowserLibrary({
        client,
        binding,
        resolutions,
        automatic: !manual, allowAdoption: manual,
        report: reportProgress,
        onMetadataPreview: detail => window.dispatchEvent(new CustomEvent('inntake-restore-preview', {detail})),
      });
      if (result?.conflicts) {
        conflicts = result.conflicts;
        resolutions = Object.create(null);
        issue = 'conflict';
        setAttention('Review sync conflicts in Settings');
        setStatusMessage('Some edits overlap. Review them, choose what to keep, then Sync now.', true);
        return {pause: true};
      }
      if (result?.retry) {
        dirty = true;
        return {pending: true};
      }
      conflicts = [];
      resolutions = Object.create(null);
      dirty = Boolean(await readSyncDirty?.());
      issue = '';
      setAttention('');
      if (!result?.unchanged) onSyncImported?.();
      await onSyncComplete?.();
      // Direct sync polls GitHub itself; the small authentication service is
      // needed only when opening setup or renewing the in-memory token.
      if (await client.getTransport?.() !== 'github-direct') serviceStatus = await client.getStatus();
      else if (result?.timestamp && serviceStatus.binding) serviceStatus.binding.lastSyncedAt = result.timestamp;
      setStatusMessage(
        result?.unchanged
          ? 'Up to date'
          : `Synced ${result.items} ${result.items === 1 ? 'item' : 'items'} · ${showTime(result.timestamp)}`
      );
      return result;
    } catch (err) {
      if (!navigator.onLine) {
        issue = 'offline';
        setStatusMessage('Offline · changes saved on this device');
        return {pending: true};
      }
      if (err.code === 'workspace_owner') {
        issue = 'workspace';
        setStatusMessage(err.message, true);
        return {pause: true};
      }
      if (err.code === 'background_pause') {
        issue = 'paused';
        setStatusMessage('Sync paused · changes saved on this device');
        return {pending: true};
      }
      if (err.authRequired) {
        issue = 'auth';
        if (serviceStatus) serviceStatus.connected = false;
        setAttention('Reconnect GitHub in Settings');
        setStatusMessage('Reconnect GitHub in Settings. Your edits are saved.', true);
        return {pause: true};
      }
      if (err.status === 409 && err.code === 'remote_head_changed') {
        issue = 'waiting';
        setStatusMessage('Remote branch changed while syncing. Sync again to merge.', true);
        throw err;
      }
      issue = navigator.onLine ? 'waiting' : 'offline';
      setStatusMessage(manual || err.retryable ? (err.message || 'Could not sync. Your edits are saved.') : 'Changes saved on this device · retrying sync', true);
      throw err;
    } finally {
      busy = false;
      transferring = false;
      dispatchSyncState();
      window.dispatchEvent(new CustomEvent('inntake-sync-progress', {detail: {phase: 'idle', completed: 0, total: 0}}));
      render();
    }
  }

  const scheduler = createAutoSync({
    available: () => Boolean(
      isEnabled() && serviceStatus?.binding?.bound &&
      serviceStatus?.binding?.verified &&
      (mode !== 'canonical' || !busy) &&
      issue !== 'auth' && issue !== 'workspace' &&
      (canonicalFollow || (issue !== 'conflict' && autoEnabled)) &&
      navigator.onLine &&
      !document.hidden
    ),
    work: () => performSync(false),
  });

  async function manualSync() {
    scheduler.stop();
    try {
      const res = await performSync(true);
      if (res?.pause) scheduler.pause();
      else scheduler.resume(mode === 'canonical' ? (res?.pending ? 1200 : 45000) : 0, {resetBackoff: true});
    } catch { scheduler.schedule(15000); }
  }

  function rememberCreateIntent(onboardingId, intent) {
    try {
      if (intent.mode === 'create' && !serviceStatus?.binding?.bound) {
        sessionStorage.setItem('inntake-create-intent', JSON.stringify([onboardingId, intent.repoName, intent.branch]));
      } else {
        sessionStorage.removeItem('inntake-create-intent');
      }
    } catch {}
  }

  async function openManualRepositorySetup(url) {
    if (busy || serviceStatus?.binding?.bound || !isSafeGitHubWebUrl(url) || new URL(url).origin !== 'https://github.com') return;
    const onboarding = serviceStatus.onboarding;
    const selectedRepo = onboarding.createdRepoFullName || serviceStatus.githubUser.login + '/' + onboarding.intent.repoName;
    busy = true;
    rememberCreateIntent(onboarding.onboardingId, {mode: 'use_existing'});
    try {
      setStatusMessage('Saving repository setup…');
      render();
      const result = await client.updateOnboarding({mode: 'use_existing', selectedRepo});
      if (result?.onboarding?.intent?.mode !== 'use_existing') throw new Error();
      serviceStatus.onboarding = result.onboarding;
      modeDraft = 'use_existing';
      try { sessionStorage.setItem('inntake-oauth-return', result.onboarding.onboardingId); } catch {}
      location.assign(url);
    } catch {
      setStatusMessage('Could not save repository setup. Try again.', true);
    } finally {
      busy = false;
      render();
    }
  }

  async function startOAuth(intentOverride = {}) {
    if (busy) return;
    busy = true;
    fallbackDetails = null;
    setStatusMessage('Starting GitHub sign-in…');
    render();
    try {
      const intent = {
        mode: intentOverride.mode || serviceStatus?.onboarding?.intent?.mode || 'create',
        repoName: validRepoName(intentOverride.repoName ?? serviceStatus?.onboarding?.intent?.repoName ?? 'inntake-library'),
        branch: validBranchName(intentOverride.branch ?? serviceStatus?.onboarding?.intent?.branch ?? 'inntake-library'),
        shareCollectionId: effectiveShareCollectionId(),
        selectedRepo: intentOverride.selectedRepo ?? serviceStatus?.onboarding?.intent?.selectedRepo ?? null,
        returnTo: location.pathname + location.search,
      };
      const start = await client.startConnect(intent);
      onConnectionChanged?.();
      // Only the tab whose user expressly chose Create can finish it after the redirect.
      try { sessionStorage.setItem('inntake-oauth-return', start.onboardingId); } catch {}
      rememberCreateIntent(start.onboardingId, intent);
      editingSetup = false;
      if (start.simulated && start.state) {
        simulatedPendingState = start.state;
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
      busy = false;
      render();
    }
  }

  async function finishSimulation(outcome) {
    if (!simulatedPendingState || busy) return;
    busy = true;
    render();
    try {
      const res = await client.simulateComplete(simulatedPendingState, outcome);
      simulatedPendingState = null;
      busy = false;
      if (res.status === 'cancelled') {
        try { sessionStorage.removeItem('inntake-create-intent'); } catch {}
      }
      await refresh();
      if (res.status === 'cancelled') {
        setStatusMessage('GitHub sign-in cancelled. Local library untouched.');
      }
    } catch (err) {
      simulatedPendingState = null;
      await refresh();
      setStatusMessage(err.message || 'Simulated sign-in failed.', true);
    } finally {
      busy = false;
      render();
    }
  }

  async function createAndBind(repoNameValue, branchValue) {
    if (busy) return;
    busy = true;
    fallbackDetails = null;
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
        installationId: selectedInstId,
        repoName,
        branch,
      });
      await refresh();
      if (mode === 'browser') await prepareBrowserBinding?.(serviceStatus.binding, true);
      setStatusMessage(res.created ? 'Created private repository. Syncing…' : 'Resumed private repository. Syncing…');
      busy = false;
      await manualSync();
    } catch (err) {
      if (err.status === 409 && err.code === 'fallback_required') {
        fallbackDetails = err.details?.fallback || null;
        await refresh();
        setStatusMessage('Finish granting access on GitHub, then check access here.', true);
      } else {
        setStatusMessage(err.message || 'Could not create private repository.', true);
      }
    } finally {
      busy = false;
      render();
    }
  }

  async function bindSelectedRepo(branchValue, detectBranch) {
    if (busy) return;
    busy = true;
    fallbackDetails = null;
    setStatusMessage('Verifying and binding private repository…');
    render();
    try {
      let branch = validBranchName(branchValue);
      const picked = repositories.find(r => r.fullName === selectedRepoFullName);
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
        installationId: selectedInstId,
        repoFullName: picked.fullName,
        repoId: picked.id,
        branch, detectBranch,
      });
      await refresh();
      if (mode === 'browser') await prepareBrowserBinding?.(serviceStatus.binding, true);
      setStatusMessage('Repository verified. Syncing…');
      busy = false;
      await manualSync();
    } catch (err) {
      setStatusMessage(err.message || 'Could not bind repository.', true);
    } finally {
      busy = false;
      render();
    }
  }

  async function cancelSetup() {
    if (busy) return;
    busy = true;
    simulatedPendingState = null;
    fallbackDetails = null;
    render();
    try {
      try { sessionStorage.removeItem('inntake-create-intent'); } catch {}
      await client.cancelOnboarding();
      await onSetupCancelled?.();
      editingSetup = true;
      await refresh();
      setStatusMessage('GitHub onboarding cancelled. Local library preserved.');
    } catch (err) {
      setStatusMessage(err.message || 'Could not cancel onboarding.', true);
    } finally {
      busy = false;
      render();
    }
  }

  async function disconnectRepo() {
    if (busy) return;
    busy = true;
    scheduler.stop();
    render();
    try {
      await client.unbindRepository();
      serviceStatus = null; localConnection = null; connectionProblem = '';
      onConnectionChanged?.();
      editingSetup = true; modeDraft = 'use_existing';
      if (mode === 'browser') await writeLocalBinding?.(null);
      conflicts = [];
      resolutions = Object.create(null);
      issue = '';
      setAttention('');
      await refresh();
      setStatusMessage('Repository disconnected. Local library preserved.');
    } catch (err) {
      setStatusMessage(err.message || 'Could not disconnect repository.', true);
    } finally {
      busy = false;
      render();
    }
  }

  async function signOut() {
    if (busy) return;
    busy = true;
    scheduler.stop();
    render();
    try {
      await client.logout();
      if (serviceStatus) serviceStatus.connected = false;
      issue = 'auth';
      scheduler.pause();
      onConnectionChanged?.();
      installations = [];
      repositories = [];
      simulatedPendingState = null;
      await refresh();
      setStatusMessage('Signed out of GitHub on this server. Local library preserved.');
    } catch (err) {
      setStatusMessage(err.message || 'Could not sign out.', true);
    } finally {
      busy = false;
      render();
    }
  }

  function render() {
    onStatusChange?.(serviceStatus);
    container.replaceChildren();
    const statusEl = el('p', 'hint github-sync-status', lastErrorText || lastSuccessText || '');
    statusEl.setAttribute('role', 'status');
    statusEl.setAttribute('aria-live', 'polite');
    statusEl.dataset.role = 'connect-status';

    if (connectionProblem) {
      const binding = serviceStatus?.binding?.bound ? serviceStatus.binding : localConnection;
      if (binding?.repoFullName) {
        const identity = el('div', 'github-sync-identity');
        identity.append(el('strong', '', binding.repoFullName), el('p', 'hint', binding.branch || ''));
        container.append(identity);
      }
      statusEl.textContent = connectionProblem;
      const retry = el('button', 'secondary-action', 'Retry connection');
      retry.type = 'button';
      retry.disabled = busy;
      retry.addEventListener('click', () => refresh(true));
      container.append(statusEl, retry);
      if (issue === 'auth') {
        const reconnect = el('button', 'secondary-action', 'Reconnect GitHub');
        reconnect.type = 'button';
        reconnect.disabled = busy;
        reconnect.addEventListener('click', () => startOAuth());
        container.append(reconnect);
      }
      return;
    }

    if (!serviceStatus) {
      container.append(el('p', 'hint', 'Checking GitHub connection…'), statusEl);
      return;
    }

    if (serviceStatus.simulated) {
      container.append(el('p', 'hint', 'Simulation mode · no live GitHub changes'));
    } else if (!serviceStatus.liveConfigured) {
      container.append(el('p', 'hint', 'GitHub App sign-in isn’t configured on this server.'));
      if (mode === 'canonical') {
        const setupGuide = el('a', 'sync-guide-link', 'Set up the GitHub App ↗');
        setupGuide.href = '/github-app-setup';
        setupGuide.target = '_blank';
        setupGuide.rel = 'noopener noreferrer';
        container.append(setupGuide);
      }
    }

    if (mode === 'browser') container.append(el('p', 'hint', 'Signing out leaves this library readable in this browser profile. Use separate profiles on a shared device.'));
    const binding = serviceStatus.binding;
    const onboarding = serviceStatus.onboarding;

    // Case A: Bound repository (active sync)
    if (binding?.bound) {
      const userSuffix = serviceStatus.githubUser ? ` · @${serviceStatus.githubUser.login}` : '';
      const identity = el('div', 'github-sync-identity');
      identity.append(el('strong', '', binding.repoFullName), el('p', 'hint', binding.branch + userSuffix));
      container.append(identity);

      if (!binding.verified) {
        container.append(el('p', 'hint', 'Repository verification needs attention. Reconnect or rebind before syncing.'));
      }

      if (conflicts.length) {
        const conflictBox = el('div', 'github-connect-conflicts');
        for (const conflict of conflicts) {
          const key = mode === 'canonical' ? conflict.path : conflict.key;
          const labelText = conflict.label || (conflict.path === 'collections.json' ? 'Collection settings' : conflict.path);
          const currentVal = mode === 'canonical' ? resolutions[key] : resolutions[key]?.side;
          const field=renderSyncConflict({...conflict,label:labelText},{value:currentVal,canonical:mode==='canonical',onChange:side=>{
            if(mode==='canonical')resolutions[key]=side;else resolutions[key]={pair:conflict.pair,side};
          }});
          conflictBox.append(field);
        }
        container.append(conflictBox);
      }

      const autoLabel = el('label', 'check');
      const autoBox = document.createElement('input');
      autoBox.type = 'checkbox';
      autoBox.checked = autoEnabled;
      autoBox.addEventListener('change', async () => {
        autoEnabled = autoBox.checked;
        await writeAutoOption?.(autoEnabled);
        dispatchSyncState();
        scheduler.schedule();
      });
      autoLabel.append(autoBox, document.createTextNode(' Sync automatically'));
      container.append(autoLabel);

      const actions = el('div', 'github-sync-actions');
      const syncBtn = el('button', '', 'Sync now');
      syncBtn.type = 'button';
      syncBtn.disabled = busy || !isEnabled();
      syncBtn.addEventListener('click', manualSync);
      actions.append(syncBtn);

      if (!serviceStatus.connected || issue === 'auth') {
        const reconnectBtn = el('button', 'secondary-action', 'Reconnect GitHub');
        reconnectBtn.type = 'button';
        reconnectBtn.disabled = busy || (!serviceStatus.simulated && !serviceStatus.liveConfigured);
        reconnectBtn.addEventListener('click', () => startOAuth());
        actions.append(reconnectBtn);
      }

      const unbindBtn = el('button', 'secondary-action', 'Disconnect');
      unbindBtn.type = 'button';
      unbindBtn.title = 'Disconnect repository';
      unbindBtn.disabled = busy;
      unbindBtn.addEventListener('click', disconnectRepo);
      actions.append(unbindBtn);

      if (serviceStatus.connected) {
        const logoutBtn = el('button', 'secondary-action', 'Sign out');
        logoutBtn.type = 'button';
        logoutBtn.title = 'Sign out of GitHub';
        logoutBtn.disabled = busy;
        logoutBtn.addEventListener('click', signOut);
        actions.append(logoutBtn);
      }

      if (!lastErrorText && !lastSuccessText && binding.lastSyncedAt) {
        statusEl.textContent = 'Last synced ' + showTime(binding.lastSyncedAt);
      }
      container.append(actions, statusEl);
      return;
    }

    const intent = onboarding?.intent || {};
    const signedIn = !!(serviceStatus.connected && serviceStatus.githubUser);
    function button(label, fn, secondary = false) {
      const control = el('button', secondary ? 'secondary-action' : '', label);
      control.type = 'button';
      control.disabled = busy;
      control.addEventListener('click', fn);
      container.append(control);
      return control;
    }
    function link(label, href) {
      if (!isSafeGitHubWebUrl(href)) return;
      const control = el('a', 'sync-guide-link', label);
      control.href = href;
      control.target = '_blank';
      control.rel = 'noopener noreferrer';
      container.append(control);
    }

    if (signedIn && !editingSetup && onboarding && !['bound','idle','cancelled'].includes(onboarding.status)) {
      const setup = fallbackDetails || onboarding.fallback || serviceStatus.repositorySetup;
      const fallback = !!(fallbackDetails || onboarding.fallback);
      const creating = intent.mode === 'create' && !fallback;
      const eligible = installations.filter(creating ? canCreateRepository : canBindRepository);
      if (eligible.length > 1) {
        const field = el('label', 'field', 'GitHub account');
        const select = document.createElement('select');
        select.add(new Option('Choose an account', ''));
        for (const i of eligible) select.add(new Option('@' + i.accountLogin, String(i.id)));
        select.value = selectedInstId ? String(selectedInstId) : '';
        select.addEventListener('change', async () => {
          selectedInstId = Number(select.value) || null;
          await loadRepositoriesForSelected(); render();
        });
        field.append(select); container.append(field);
      }
      if (creating && selectedInstId) {
        button('Create ' + intent.repoName, () => createAndBind(intent.repoName, intent.branch));
      } else if (!creating && repositories.length) {
        const field = el('label', 'field', 'Private repository');
        const select = document.createElement('select');
        select.add(new Option('Choose a repository', ''));
        for (const repo of repositories) select.add(new Option(repo.fullName, repo.fullName));
        select.value = selectedRepoFullName;
        select.addEventListener('change', () => { selectedRepoFullName = select.value; bind.disabled = !selectedRepoFullName; });
        field.append(select); container.append(field);

        const advanced = el('details');
        advanced.append(el('summary', '', 'Branch options'));
        const branchField = el('label', 'field', 'Data branch');
        const input = document.createElement('input');
        input.placeholder = 'Detect automatically';
        input.value = branchOverride || (intent.branch !== 'inntake-library' ? intent.branch : '');
        input.addEventListener('input', () => { branchOverride = input.value; });
        branchField.append(input); advanced.append(branchField); container.append(advanced);
        const bind = button('Connect repository', () => bindSelectedRepo(input.value || 'inntake-library', !input.value));
        bind.disabled = busy || !selectedRepoFullName;
      } else if (!eligible.length || (!creating && selectedInstId)) {
        if (!onboarding.createdRepoFullName && typeof intent.repoName === 'string' && SAFE_REPO_NAME.test(intent.repoName)) {
          const createUrl = new URL('https://github.com/new');
          createUrl.searchParams.set('name', intent.repoName);
          createUrl.searchParams.set('visibility', 'private');
          button('Create private repository on GitHub', () => openManualRepositorySetup(createUrl.href));
        }
        if (creating) {
          container.append(el('p', 'hint', 'Create the repository in your personal GitHub account, then grant Inntake access to it.'));
        } else {
          const target = intent.selectedRepo || onboarding.createdRepoFullName;
          container.append(el('p', 'hint', 'Install for @' + serviceStatus.githubUser.login + ', with access to only ' + (target || 'your private library repository') + '.'));
          if (intent.mode === 'use_existing') {
            link('Choose repository on GitHub ↗', setup?.installAppUrl);
          } else if (isSafeGitHubWebUrl(setup?.installAppUrl)) {
            button('Choose repository on GitHub', () => openManualRepositorySetup(setup.installAppUrl), true);
          }
          button('Check access', () => refresh(true), true);
        }
      }
      button('Change setup', () => { editingSetup = true; render(); }, true);
      button('Cancel', cancelSetup, true);
      container.append(statusEl);
      return;
    }

    // Case C: Pending simulated authorization
    if (simulatedPendingState) {
      container.append(el('p', 'hint', 'Simulation authorization · choose an outcome for @demo-owner:'));
      const approveBtn = el('button', '', 'Approve simulated sign-in');
      approveBtn.type = 'button';
      approveBtn.disabled = busy;
      approveBtn.addEventListener('click', () => finishSimulation('approve'));

      const cancelSimBtn = el('button', 'secondary-action', 'Cancel sign-in');
      cancelSimBtn.type = 'button';
      cancelSimBtn.disabled = busy;
      cancelSimBtn.addEventListener('click', () => finishSimulation('cancel'));

      const errorSimBtn = el('button', 'secondary-action', 'Simulate error');
      errorSimBtn.type = 'button';
      errorSimBtn.disabled = busy;
      errorSimBtn.addEventListener('click', () => finishSimulation('error'));

      container.append(approveBtn, document.createTextNode(' '), cancelSimBtn, document.createTextNode(' '), errorSimBtn, statusEl);
      return;
    }

    // Case D: Not connected — Connect / Resume GitHub
    const isCancelled = onboarding?.status === 'cancelled';
    if (isCancelled) {
      container.append(el('p', 'hint', 'Onboarding paused. Your local library and saved choices are preserved.'));
    }

    const modeField = el('label', 'field', 'Library');
    const modeSelect = document.createElement('select');
    modeSelect.add(new Option('Create private library', 'create'));
    modeSelect.add(new Option('Use existing private repository', 'use_existing'));
    modeSelect.value = modeDraft || intent.mode || 'create';
    modeField.append(modeSelect);

    const repoField = el('label', 'field', 'Repository name');
    const repoInput = document.createElement('input');
    repoInput.value = repoDraft || intent.repoName || 'inntake-library';
    repoInput.autocapitalize = 'none';
    repoInput.spellcheck = false;
    repoInput.autocomplete = 'off';
    repoInput.addEventListener('input', () => { repoDraft = repoInput.value; });
    repoField.append(repoInput);
    repoField.hidden = modeSelect.value !== 'create';
    modeSelect.addEventListener('change', () => {
      modeDraft = modeSelect.value;
      repoField.hidden = modeDraft !== 'create';
    });
    container.append(modeField, repoField);
    const connectBtn = button(signedIn ? 'Continue' : isCancelled ? 'Resume GitHub setup' : 'Connect GitHub', async () => {
      const draft = {
        mode: modeSelect.value, repoName: repoInput.value, branch: intent.branch || 'inntake-library',
        shareCollectionId: effectiveShareCollectionId(),
      };
      if (!signedIn) { await startOAuth(draft); return; }
      try {
        draft.repoName = validRepoName(draft.repoName);
        const res = await client.updateOnboarding({...draft, resume: true});
        serviceStatus.onboarding = res.onboarding;
        rememberCreateIntent(res.onboarding.onboardingId, draft);
        editingSetup = false;
        fallbackDetails = null;
        await refresh();
      } catch (err) { setStatusMessage(err.message, true); }
    });
    connectBtn.disabled = busy || (!serviceStatus.simulated && !serviceStatus.liveConfigured);

    if (onboarding && onboarding.status !== 'idle' && onboarding.status !== 'cancelled') {
      const cancelBtn = el('button', 'secondary-action', 'Cancel');
      cancelBtn.type = 'button';
      cancelBtn.disabled = busy;
      cancelBtn.addEventListener('click', cancelSetup);
      container.append(document.createTextNode(' '), cancelBtn);
    }

    container.append(statusEl);
  }

  async function refresh(force = false) {
    let health;
    try {
      health = await client.probeHealth(force === true);
      if (!health.available) throw new Error(health.error || 'The sign-in service is temporarily unavailable. Changes are saved on this device; try again.');
      autoEnabled = await readAutoOption?.() ?? true;
      dirty = Boolean(await readSyncDirty?.());
      serviceStatus = await client.getStatus({force: force === true});
      if (connectionProblem && lastErrorText === connectionProblem) lastErrorText = '';
      connectionProblem = '';
      if (issue === 'waiting' || issue === 'auth') issue = '';
      onServiceAvailability?.(true, health);
    } catch (error) {
      // A transport failure is not a disconnect. Keep the last server-verified
      // status; cold starts may show local repository context, never authorize from it.
      localConnection = null;
      try {
        const saved = await readLocalBinding?.();
        if (saved?.mode === 'service' && SAFE_FULL_REPO.test(saved.repo || '') && SAFE_BRANCH.test(saved.branch || ''))
          localConnection = {repoFullName: saved.repo, branch: saved.branch};
      } catch {}
      if (error.authRequired) {
        if (serviceStatus) serviceStatus.connected = false;
        issue = 'auth';
        scheduler.pause();
        setAttention('Reconnect GitHub in Settings');
        connectionProblem = 'Reconnect GitHub in Settings. Your edits are saved.';
      } else {
        if (!['auth', 'workspace', 'conflict'].includes(issue)) issue = navigator.onLine ? 'waiting' : 'offline';
        connectionProblem = error.message || 'Could not check the GitHub connection. Changes are saved on this device; try again.';
      }
      onServiceAvailability?.(health?.available === true, health);
      setStatusMessage(connectionProblem, true);
      dispatchSyncState();
      render();
      return false;
    }
    onStatusChange?.(serviceStatus);
    const onboarding = serviceStatus.onboarding;
    try {
      const url = new URL(location.href);
      const setupReturn = mode === 'browser' && url.searchParams.get('github') === 'setup';
      if (setupReturn) {
        // GitHub's post-install Setup URL may open in a fresh tab. This marker
        // restores the view only; installation/repo authority comes from the service.
        for (const key of ['github', 'installation_id', 'setup_action']) url.searchParams.delete(key);
        history.replaceState(history.state, '', url.pathname + url.search + url.hash);
      }
      const oauthReturn = onboarding && ['authenticated','awaiting_installation','awaiting_fallback_install','cancelled'].includes(onboarding.status) &&
        sessionStorage.getItem('inntake-oauth-return') === onboarding.onboardingId;
      if (oauthReturn || (setupReturn && serviceStatus.connected && serviceStatus.githubUser)) {
        sessionStorage.removeItem('inntake-oauth-return');
        const panel = container.closest('details');
        if (panel) panel.open = true;
        const dialog = container.closest('dialog');
        if (dialog && !dialog.open) dialog.showModal();
      }
    } catch {}
    await persistShareCollectionIdIfNeeded();
    if (serviceStatus.connected && !serviceStatus.binding?.bound) {
      await loadInstallationsAndRepos();
      const flow = serviceStatus.onboarding;
      let approved;
      try { approved = JSON.parse(sessionStorage.getItem('inntake-create-intent')); } catch {}
      const intent = flow?.intent;
      if (intent?.mode === 'create' && (flow.fallback || !installations.some(canCreateRepository))) {
        rememberCreateIntent(flow.onboardingId, {mode: 'use_existing'});
        approved = null;
      }
      if (!busy && isEnabled() && selectedInstId && flow?.status === 'authenticated' &&
          intent?.mode === 'create' && Array.isArray(approved) && approved[0] === flow.onboardingId &&
          approved[1] === intent.repoName && approved[2] === intent.branch) {
        try { sessionStorage.removeItem('inntake-create-intent'); } catch {}
        await createAndBind(intent.repoName, intent.branch);
        return true;
      }
    }
    if (serviceStatus.binding?.bound && serviceStatus.binding?.verified) {
      if (mode === 'canonical' && !busy && navigator.onLine) {
        try {
          const job = await readCanonicalJob();
          if (job?.status === 'running') {
            performSync(false, job).then(result => {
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

  window.addEventListener('inntake-local-edit', () => {
    dirty = true;
    editGeneration++;
    dispatchSyncState();
    scheduler.schedule(1200);
  });
  window.addEventListener('online', () => {
    if (issue === 'offline') issue = '';
    dispatchSyncState();
    scheduler.schedule();
  });
  window.addEventListener('offline', () => {
    scheduler.stop();
    if (serviceStatus?.binding?.bound) {
      issue = 'offline';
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
    scheduler,
    getStatus: () => serviceStatus,
    isBusy: () => busy,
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
