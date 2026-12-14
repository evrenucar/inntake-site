import {resolveServiceOrigin} from './service-origin.js';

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
          collectionSharing: data.capabilities?.collectionSharing === true ||
            (transport === 'archive' && data.capabilities?.collectionSharing !== false),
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
