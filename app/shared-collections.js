// Shared collection protocol client, local mount descriptors, owner Share/Reparent dialogs, and guest/editor shared view.
// Never sends secret tokens in URL query parameters or trusts client-supplied actor identities.

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const MOUNTS_KEY = 'inntake-collection-mounts-v1';
const PENDING_SHARE_KEY = 'inntake-pending-share-v1';
const SHARED_DRAFTS_PREFIX = 'inntake-shared-drafts-v1:';
const SHARED_QUEUE_PREFIX = 'inntake-shared-queue-v1:';

const FORBIDDEN_MOUNT_KEYS = new Set([
  'token', 'link_token', 'credential', 'credentials', 'access_token', 'bearer',
  'authorization', 'secret', 'password', 'code_verifier', 'csrfToken', 'csrf_token',
  'items', 'sources', 'entries', 'grants', 'acls',
]);

const SAFE_IMAGE_MIME = new Set([
  'image/png', 'image/jpeg', 'image/webp', 'image/gif', 'image/avif',
]);

const CATEGORIES = [
  ['idea', 'Ideas', 'Ideas'],
  ['consideration', 'Important', 'Important notes / considerations'],
  ['question', 'Questions', 'Questions'],
  ['todo', 'Todos', 'Todos'],
  ['resource', 'Resources', 'Resources'],
  ['reference', 'References', 'References'],
  ['bookmark', 'Bookmarks', 'Bookmarks'],
  ['project-log', 'Project logs', 'Project logs'],
];

function safeStorageGet(storage, key) {
  try { return storage?.getItem?.(key) ?? null; } catch { return null; }
}

function safeStorageSet(storage, key, value) {
  try { storage?.setItem?.(key, value); } catch {}
}

function safeStorageRemove(storage, key) {
  try { storage?.removeItem?.(key); } catch {}
}

function defaultStorage() {
  try { return globalThis.localStorage ?? null; } catch { return null; }
}

function defaultSessionStorage() {
  try { return globalThis.sessionStorage ?? null; } catch { return null; }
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

export function parseShareFragment(hashString = globalThis.location?.hash || '') {
  const raw = String(hashString || '').replace(/^#/, '');
  const params = new URLSearchParams(raw);
  const collectionRaw = params.get('collection') || params.get('collection_id') || '';
  const collectionId = UUID_RE.test(collectionRaw.trim()) ? collectionRaw.trim() : null;
  const invitation = Boolean(collectionId && params.get('invite') === 'editor');
  const tokenRaw = (params.get('token') || '').trim();
  const token = !invitation && tokenRaw && !/\s/.test(tokenRaw) ? tokenRaw : null;
  const endpointRaw = (params.get('endpoint') || '').trim();
  let endpoint = null;
  if (endpointRaw) {
    try { endpoint = sanitizeSourceEndpoint(endpointRaw); } catch {}
  }
  return {collectionId, token, endpoint, invitation};
}

export function buildShareFragmentUrl(baseHref, collectionId, token) {
  if (!UUID_RE.test(String(collectionId || ''))) throw new Error('Valid collection ID is required.');
  if (typeof token !== 'string' || !token.trim() || /\s/.test(token)) throw new Error('Valid share token is required.');
  const url = new URL(baseHref);
  url.search = '';
  const frag = new URLSearchParams();
  frag.set('collection', collectionId);
  frag.set('token', token.trim());
  url.hash = frag.toString();
  return url.href;
}

export function buildMountOpenUrl(baseHref, collectionId, sourceEndpoint = '') {
  if (!UUID_RE.test(String(collectionId || ''))) throw new Error('Valid collection ID is required.');
  const url = new URL(baseHref);
  url.search = '';
  const frag = new URLSearchParams();
  frag.set('collection', collectionId);
  if (sourceEndpoint) {
    const clean = sanitizeSourceEndpoint(sourceEndpoint);
    if (clean) frag.set('endpoint', clean);
  }
  url.hash = frag.toString();
  return url.href;
}

export function buildInvitationUrl(baseHref, collectionId) {
  const url = new URL(buildMountOpenUrl(baseHref, collectionId));
  url.hash += '&invite=editor';
  return url.href;
}

export function stripSecretFromLocation(loc = globalThis.location, hist = globalThis.history) {
  if (!loc || !hist?.replaceState) return;
  const {collectionId, endpoint, invitation} = parseShareFragment(loc.hash);
  const frag = new URLSearchParams();
  if (collectionId) frag.set('collection', collectionId);
  if (endpoint) frag.set('endpoint', endpoint);
  if (invitation) frag.set('invite', 'editor');
  const nextHash = frag.toString() ? '#' + frag.toString() : '';
  if (loc.hash !== nextHash) {
    hist.replaceState(null, '', loc.pathname + loc.search + nextHash);
  }
}

export function sanitizeSourceEndpoint(value) {
  if (!value) return '';
  const raw = String(value).trim();
  if (!raw) return '';
  if (raw.startsWith('/') && !raw.startsWith('//')) {
    return raw.split(/[?#]/, 1)[0];
  }
  let parsed;
  try { parsed = new URL(raw); }
  catch { throw new Error('Invalid source endpoint URL.'); }
  const loopback = parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost';
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && loopback)) {
    throw new Error('Source endpoint must use HTTPS (or loopback HTTP).');
  }
  if (parsed.username || parsed.password) {
    throw new Error('Source endpoint must not contain credentials.');
  }
  const cleanPath = parsed.pathname === '/' ? '' : parsed.pathname;
  return parsed.origin + cleanPath;
}

export function sanitizeMountDescriptor(descriptor, sourceEndpoint = '', localParentId = null) {
  if (!descriptor || typeof descriptor !== 'object' || Array.isArray(descriptor)) {
    throw new Error('Invalid mount descriptor.');
  }
  if (descriptor.format !== 'inntake-collection-mount' || descriptor.version !== 1) {
    throw new Error('Unsupported mount descriptor format.');
  }
  const collectionId = String(descriptor.collection_id || '').trim();
  if (!UUID_RE.test(collectionId)) {
    throw new Error('Mount descriptor is missing a valid collection ID.');
  }
  const collectionName = String(descriptor.collection_name || '').trim();
  if (!collectionName || collectionName.length > 100 || /[\u0000-\u001f\u007f]/.test(collectionName)) {
    throw new Error('Mount descriptor has an invalid collection name.');
  }
  const sourceLibraryId = String(descriptor.source_library_id || '').trim();
  if (!sourceLibraryId || sourceLibraryId.length > 64) {
    throw new Error('Mount descriptor is missing source library identity.');
  }
  const rawEndpoint = sourceEndpoint || descriptor.source_endpoint || descriptor.sourceEndpoint || '';
  const cleanEndpoint = rawEndpoint ? sanitizeSourceEndpoint(rawEndpoint) : '';
  const parentId = localParentId === null || localParentId === undefined || localParentId === ''
    ? null : String(localParentId).trim();
  if (parentId !== null && !UUID_RE.test(parentId) && parentId.length > 100) {
    throw new Error('Invalid local parent collection.');
  }
  const mountId = UUID_RE.test(String(descriptor.mount_id || ''))
    ? String(descriptor.mount_id)
    : crypto.randomUUID();
  const accessMode = descriptor.access_mode === 'editor' ? 'editor' : 'read';
  const now = new Date().toISOString();
  const sanitized = {
    mount_id: mountId,
    format: 'inntake-collection-mount',
    version: 1,
    source_library_id: sourceLibraryId,
    collection_id: collectionId,
    collection_name: collectionName,
    source_endpoint: cleanEndpoint,
    access_mode: accessMode,
    local_parent_id: parentId,
    created_at: typeof descriptor.created_at === 'string' ? descriptor.created_at : now,
    updated_at: now,
  };
  for (const forbidden of FORBIDDEN_MOUNT_KEYS) delete sanitized[forbidden];
  return sanitized;
}

export function readLocalMounts(storage = defaultStorage()) {
  const raw = safeStorageGet(storage, MOUNTS_KEY);
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const out = [];
    for (const row of parsed) {
      try { out.push(sanitizeMountDescriptor(row, row.source_endpoint, row.local_parent_id ?? null)); } catch {}
    }
    return out;
  } catch { return []; }
}

function writeLocalMounts(storage, mounts) {
  safeStorageSet(storage, MOUNTS_KEY, JSON.stringify(mounts));
  if (typeof window !== 'undefined') window.dispatchEvent(new Event('inntake-mounts-changed'));
}

export function saveLocalMountDescriptor(storage = defaultStorage(), descriptor, sourceEndpoint = '', localParentId = null) {
  const clean = sanitizeMountDescriptor(descriptor, sourceEndpoint, localParentId);
  const existing = readLocalMounts(storage);
  const idx = existing.findIndex(
    m => m.source_library_id === clean.source_library_id && m.collection_id === clean.collection_id
  );
  if (idx >= 0) {
    clean.mount_id = existing[idx].mount_id;
    clean.created_at = existing[idx].created_at;
    existing[idx] = clean;
  } else {
    existing.push(clean);
  }
  writeLocalMounts(storage, existing);
  return clean;
}

export function moveLocalMountDescriptor(storage = defaultStorage(), mountId, localParentId = null) {
  const mounts = readLocalMounts(storage);
  const target = mounts.find(m => m.mount_id === mountId || m.collection_id === mountId);
  if (!target) throw new Error('Saved mount shortcut not found.');
  target.local_parent_id = localParentId || null;
  target.updated_at = new Date().toISOString();
  writeLocalMounts(storage, mounts);
  return target;
}

export function removeLocalMountDescriptor(storage = defaultStorage(), mountId) {
  const mounts = readLocalMounts(storage);
  const next = mounts.filter(m => m.mount_id !== mountId && m.collection_id !== mountId);
  writeLocalMounts(storage, next);
  return {removed: next.length !== mounts.length, mounts: next};
}

export function savePendingShareIntent(intent, storage = defaultSessionStorage()) {
  if (!intent || !intent.collectionName) return;
  safeStorageSet(storage, PENDING_SHARE_KEY, JSON.stringify({
    collectionName: String(intent.collectionName),
    collectionId: intent.collectionId && UUID_RE.test(intent.collectionId) ? intent.collectionId : null,
    createdAt: Date.now(),
  }));
}

export function readPendingShareIntent(storage = defaultSessionStorage()) {
  const raw = safeStorageGet(storage, PENDING_SHARE_KEY);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed.collectionName !== 'string' || !parsed.collectionName.trim()) return null;
    return {
      collectionName: parsed.collectionName.trim(),
      collectionId: parsed.collectionId && UUID_RE.test(parsed.collectionId) ? parsed.collectionId : null,
    };
  } catch { return null; }
}

export function clearPendingShareIntent(storage = defaultSessionStorage()) {
  safeStorageRemove(storage, PENDING_SHARE_KEY);
}

export function createShareClient({
  network = globalThis.fetch?.bind(globalThis),
  origin = resolveServiceOrigin(),
  getOwnerCsrfToken,
  setOwnerCsrfToken,
  getGuestCsrfToken,
  setGuestCsrfToken,
} = {}) {
  if (typeof network !== 'function') throw new Error('Network fetch implementation is required.');
  let ownerCsrf = getOwnerCsrfToken?.() || null;
  let guestCsrf = getGuestCsrfToken?.() || null;

  function setCsrf(role, token) {
    if (typeof token !== 'string' || !token) return;
    if (role === 'guest') {
      guestCsrf = token;
      setGuestCsrfToken?.(token);
    } else {
      ownerCsrf = token;
      setOwnerCsrfToken?.(token);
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

  async function probeHealth() {
    try {
      const response = await network(urlFor('/api/health'), {
        method: 'GET',
        cache: 'no-store',
        credentials: credentialsMode(),
        redirect: 'error',
        referrerPolicy: 'no-referrer',
      });
      if (!response.ok) return {available: false, status: response.status, app: null};
      const data = await response.json().catch(() => null);
      if (!data || data.app !== 'inntake-library-access') {
        return {available: false, status: response.status, app: data?.app || null};
      }
      return {
        available: true,
        app: data.app,
        version: data.version,
        libraryId: data.libraryId || null,
        providerMode: data.providerMode || 'live',
        simulated: data.simulated === true,
        liveConfigured: data.liveConfigured === true,
      };
    } catch (error) {
      return {available: false, status: 0, app: null, error: error?.message || 'Service unreachable.'};
    }
  }

  async function ensureSession(role = 'owner', force = false) {
    const existing = role === 'guest' ? guestCsrf : ownerCsrf;
    if (existing && !force) return {csrfToken: existing};
    const path = role === 'guest' ? '/api/share/guest/session' : '/api/auth/session';
    const response = await network(urlFor(path), {
      method: 'GET',
      cache: 'no-store',
      credentials: credentialsMode(),
      redirect: 'error',
      referrerPolicy: 'no-referrer',
      headers: {Accept: 'application/json'},
    });
    const data = await response.json().catch(() => null);
    if (!response.ok) {
      const err = new Error(data?.error || 'Could not initialize session.');
      err.status = response.status;
      err.code = data?.code || 'session_error';
      throw err;
    }
    setCsrf(role, data?.csrfToken);
    // The guest API keeps verified identity inside actor, separate from owner auth.
    return role === 'guest'
      ? {...data, githubUser: data?.actor?.githubUser ?? data?.githubUser ?? null}
      : data;
  }

  async function request(role, path, {method = 'GET', body, retriedCsrf = false, timeoutMs = 30000} = {}) {
    const upper = method.toUpperCase();
    const mutating = !['GET', 'HEAD', 'OPTIONS'].includes(upper);
    if (mutating) {
      const activeCsrf = role === 'guest' ? guestCsrf : ownerCsrf;
      if (!activeCsrf) await ensureSession(role, false);
    }
    const headers = {Accept: 'application/json'};
    if (mutating) {
      headers['Content-Type'] = 'application/json';
      const activeCsrf = role === 'guest' ? guestCsrf : ownerCsrf;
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
    if (typeof AbortSignal?.timeout === 'function') init.signal = AbortSignal.timeout(timeoutMs);
    if (mutating) init.body = JSON.stringify(body === undefined ? {} : body);

    const response = await network(urlFor(path), init);
    const data = await response.json().catch(() => null);
    setCsrf(role, data?.csrfToken);

    if (!response.ok) {
      if (mutating && response.status === 403 && data?.code === 'csrf_failed' && !retriedCsrf) {
        await ensureSession(role, true);
        return request(role, path, {method: upper, body, retriedCsrf: true, timeoutMs});
      }
      const err = new Error(data?.error || `Request failed (${response.status}).`);
      err.status = response.status;
      err.code = data?.code || '';
      err.details = data || {};
      err.connectRequired = data?.connectRequired === true || data?.code === 'repo_binding_required';
      err.pendingCollectionId = data?.pendingCollectionId || null;
      err.notConfigured = response.status === 503 || data?.code === 'live_not_configured';
      err.authRequired = response.status === 401 || ['auth_required', 'missing_session'].includes(data?.code);
      err.forbidden = response.status === 403;
      err.conflict = response.status === 409;
      throw err;
    }
    return data;
  }

  function assertScope(scope) {
    if (scope !== 'public' && scope !== 'editor') throw new Error('Invalid shared scope.');
  }

  function assertUuid(id, label = 'ID') {
    if (!UUID_RE.test(String(id || ''))) throw new Error(`Invalid ${label}.`);
    return String(id);
  }

  return {
    origin,
    probeHealth,
    ensureOwnerSession: force => ensureSession('owner', force),
    ensureGuestSession: force => ensureSession('guest', force),

    // Owner endpoints (strictly owner CSRF + owner session, never guest)
    getOwnerStatus: () => request('owner', '/api/github/status'),
    updateOnboarding: patch => request('owner', '/api/github/onboarding', {method: 'PATCH', body: patch}),
    getShareSyncState: () => request('owner', '/api/share/sync/state'),
    syncShareWorkspace: payload => request('owner', '/api/share/sync', {method: 'POST', body: payload || {}, timeoutMs: 60000}),
    listOwnerCollections: () => request('owner', '/api/share/collections'),
    getCollectionAccess: cid => request('owner', `/api/share/collections/${assertUuid(cid, 'collection ID')}/access`),
    getActivity: (cid, limit = 100) => {
      const qs = cid ? `?collection_id=${encodeURIComponent(assertUuid(cid, 'collection ID'))}&limit=${Number(limit)}` : `?limit=${Number(limit)}`;
      return request('owner', `/api/share/activity${qs}`);
    },
    resolveGitHubUser: login => request('owner', `/api/share/github/users/${encodeURIComponent(String(login || '').trim())}`),
    createPublicLink: (cid, {label = '', operation_id} = {}) =>
      request('owner', `/api/share/collections/${assertUuid(cid, 'collection ID')}/public-links`, {
        method: 'POST',
        body: {label, ...(operation_id ? {operation_id} : {})},
      }),
    revokePublicLink: (linkId, {operation_id} = {}) =>
      request('owner', `/api/share/public-links/${assertUuid(linkId, 'link ID')}`, {
        method: 'DELETE',
        body: operation_id ? {operation_id} : {},
      }),
    inviteEditor: (cid, {login, github_user_id, operation_id}) =>
      request('owner', `/api/share/collections/${assertUuid(cid, 'collection ID')}/editors`, {
        method: 'POST',
        body: {
          login,
          ...(Number.isInteger(github_user_id) ? {github_user_id} : {}),
          ...(operation_id ? {operation_id} : {}),
        },
      }),
    removeEditor: (cid, githubUserId, {operation_id} = {}) =>
      request('owner', `/api/share/collections/${assertUuid(cid, 'collection ID')}/editors/${Number(githubUserId)}`, {
        method: 'DELETE',
        body: operation_id ? {operation_id} : {},
      }),
    previewReparent: (cid, newParentId) =>
      request('owner', `/api/share/collections/${assertUuid(cid, 'collection ID')}/reparent/preview`, {
        method: 'POST',
        body: {new_parent_id: newParentId ? assertUuid(newParentId, 'parent ID') : null},
      }),
    confirmReparent: (cid, {new_parent_id, hierarchy_revision, confirm = true, confirmation_token, operation_id}) =>
      request('owner', `/api/share/collections/${assertUuid(cid, 'collection ID')}/reparent`, {
        method: 'POST',
        body: {
          new_parent_id: new_parent_id ? assertUuid(new_parent_id, 'parent ID') : null,
          hierarchy_revision,
          confirm: Boolean(confirm),
          ...(confirmation_token ? {confirmation_token} : {}),
          ...(operation_id ? {operation_id} : {}),
        },
      }),
    listLocalMounts: () => request('owner', '/api/share/mounts'),
    saveLocalMount: payload => request('owner', '/api/share/mounts', {method: 'POST', body: payload}),
    moveLocalMount: (mountId, payload) =>
      request('owner', `/api/share/mounts/${assertUuid(mountId, 'mount ID')}`, {method: 'PATCH', body: payload}),
    removeLocalMount: (mountId, payload = {}) =>
      request('owner', `/api/share/mounts/${assertUuid(mountId, 'mount ID')}`, {method: 'DELETE', body: payload}),

    // Guest / Public / Editor endpoints (strictly guest CSRF + guest session, never owner)
    guestLogout: () => request('guest', '/api/share/guest/logout', {method: 'POST', body: {}}),
    startGuestGitHubAuth: returnTo =>
      request('guest', '/api/share/auth/github/start', {method: 'POST', body: returnTo ? {returnTo} : {}}),
    simulateGuestGitHubComplete: (state, outcome = 'approve') =>
      request('guest', '/api/share/auth/github/simulate-complete', {method: 'POST', body: {state, outcome}}),
    bootstrapPublicSession: token => {
      if (typeof token !== 'string' || !token.trim()) throw new Error('Share link token is required.');
      return request('guest', '/api/share/public/session', {method: 'POST', body: {token: token.trim()}});
    },
    listSharedCollections: scope => {
      assertScope(scope);
      return request('guest', `/api/share/${scope}/collections`);
    },
    getSharedCollection: cid => request('guest', `/api/share/public/collections/${assertUuid(cid, 'collection ID')}`),
    listSharedItems: (scope, cid, includeDescendants = true) => {
      assertScope(scope);
      return request('guest', `/api/share/${scope}/collections/${assertUuid(cid, 'collection ID')}/items?include_descendants=${includeDescendants ? 'true' : 'false'}`);
    },
    getSharedItem: (scope, cid, itemId) => {
      assertScope(scope);
      return request('guest', `/api/share/${scope}/collections/${assertUuid(cid, 'collection ID')}/items/${assertUuid(itemId, 'item ID')}`);
    },
    getSharedMountDescriptor: (scope, cid) => {
      assertScope(scope);
      return request('guest', `/api/share/${scope}/collections/${assertUuid(cid, 'collection ID')}/mount`);
    },
    attachmentUrl: (scope, cid, itemId, relativePath) => {
      assertScope(scope);
      return urlFor(`/api/share/${scope}/collections/${assertUuid(cid, 'collection ID')}/items/${assertUuid(itemId, 'item ID')}/attachment?path=${encodeURIComponent(String(relativePath || ''))}`);
    },
    async fetchSharedAttachment(scope, cid, itemId, relativePath) {
      assertScope(scope);
      const targetUrl = urlFor(`/api/share/${scope}/collections/${assertUuid(cid, 'collection ID')}/items/${assertUuid(itemId, 'item ID')}/attachment?path=${encodeURIComponent(String(relativePath || ''))}`);
      const response = await network(targetUrl, {
        method: 'GET',
        cache: 'no-store',
        credentials: credentialsMode(),
        redirect: 'error',
        referrerPolicy: 'no-referrer',
      });
      if (!response.ok) {
        const data = await response.json().catch(() => null);
        const err = new Error(data?.error || `Attachment unavailable (${response.status}).`);
        err.status = response.status;
        err.authRequired = response.status === 401 || response.status === 403;
        throw err;
      }
      const contentType = (response.headers?.get?.('content-type') || 'application/octet-stream').split(';', 1)[0].trim().toLowerCase();
      const blob = await response.blob();
      const safeInline = SAFE_IMAGE_MIME.has(contentType);
      return {blob, contentType, safeInline, filename: String(relativePath || '').split('/').at(-1) || 'attachment'};
    },
    createSharedItem: (cid, data, operationId = crypto.randomUUID()) =>
      request('guest', `/api/share/editor/collections/${assertUuid(cid, 'collection ID')}/items`, {
        method: 'POST',
        body: {...data, operation_id: operationId},
      }),
    updateSharedItem: (cid, itemId, patch, operationId = crypto.randomUUID()) =>
      request('guest', `/api/share/editor/collections/${assertUuid(cid, 'collection ID')}/items/${assertUuid(itemId, 'item ID')}`, {
        method: 'PATCH',
        body: {...patch, operation_id: operationId},
      }),
    uploadSharedAttachment: (cid, itemId, payload, operationId = crypto.randomUUID()) =>
      request('guest', `/api/share/editor/collections/${assertUuid(cid, 'collection ID')}/items/${assertUuid(itemId, 'item ID')}/attachments`, {
        method: 'POST',
        body: {...payload, operation_id: operationId},
      }),
    removeSharedMembership: (cid, itemId, revision, operationId = crypto.randomUUID()) =>
      request('guest', `/api/share/editor/collections/${assertUuid(cid, 'collection ID')}/items/${assertUuid(itemId, 'item ID')}/membership`, {
        method: 'DELETE',
        body: {revision, operation_id: operationId},
      }),
  };
}

export async function prepareShareLookup({
  shareClient,
  collectionName,
  collectionId = null,
  syncBoundWorkspace = null,
  isBrowserLocal = false,
} = {}) {
  const health = await shareClient.probeHealth();
  if (!health.available) {
    return {
      ready: false,
      reason: 'unavailable',
      message: 'Sharing service is unavailable here. Start the local Inntake access server to share collections.',
    };
  }
  const status = await shareClient.getOwnerStatus();
  const binding = status?.binding;
  if (!binding?.bound || !binding?.verified) {
    const liveMissing = status?.providerMode === 'live' && !status?.liveConfigured && !binding?.bound;
    return {
      ready: false,
      reason: liveMissing ? 'live_not_configured' : 'connect_required',
      status,
      preservedIntent: {collectionName, collectionId},
      message: liveMissing
        ? 'GitHub App is not configured on this server (live credentials missing). Collection sharing requires a verified private GitHub repository connection.'
        : `Connect and verify a private GitHub repository before sharing "${collectionName}". Your collection choice is preserved.`,
    };
  }
  if (typeof syncBoundWorkspace === 'function') {
    try {
      const syncResult = await syncBoundWorkspace({status, isBrowserLocal});
      if (syncResult?.conflicts?.length) {
        return {
          ready: false,
          reason: 'sync_conflict',
          conflicts: syncResult.conflicts,
          message: 'Workspace sync has conflicts. Resolve them in Settings before sharing.',
        };
      }
    } catch (error) {
      if (error?.status === 409 && (error?.code === 'sync_conflict' || Array.isArray(error?.details?.conflicts))) {
        return {
          ready: false,
          reason: 'sync_conflict',
          conflicts: error.details?.conflicts || [],
          message: error.message || 'Workspace sync has conflicts. Resolve them in Settings before sharing.',
        };
      }
      throw error;
    }
  }
  // Ensure canonical service files reflect synced repo state if service exposes /api/share/sync.
  if (isBrowserLocal) {
    try {
      await shareClient.syncShareWorkspace({direction: 'both'});
    } catch (error) {
      if (error?.status === 409 && (error?.code === 'sync_conflict' || Array.isArray(error?.details?.conflicts))) {
        return {
          ready: false,
          reason: 'sync_conflict',
          conflicts: error.details?.conflicts || [],
          message: error.message || 'Service canonical sync has conflicts. Resolve them before sharing.',
        };
      }
      if (error?.status && error.status !== 404) throw error;
    }
  }
  const listed = await shareClient.listOwnerCollections();
  const collections = listed?.collections || [];
  const match = (collectionId && collections.find(c => c.collection_id === collectionId))
    || collections.find(c => c.name === collectionName)
    || null;
  if (!match) {
    return {
      ready: false,
      reason: 'not_found',
      collections,
      message: `Collection "${collectionName}" was not found in the synced canonical library yet.`,
    };
  }
  return {
    ready: true,
    collection: match,
    collections,
    hierarchy_revision: listed.hierarchy_revision || null,
    repoBound: listed.repoBound !== false,
    status,
  };
}

// Item routes require a direct membership, even when a parent view includes descendants.
// Use only the server-projected memberships and collections, never hidden owner metadata.
export function resolveSharedItemCollection(collections, source, currentCollectionId, minRole = 'read') {
  const names = new Set(source?.collections || []);
  const candidates = (collections || []).filter(col => names.has(col.name)
    && (minRole !== 'editor' || col.role === 'editor' || col.role === 'owner'));
  return candidates.find(col => col.collection_id === currentCollectionId) || candidates[0] || null;
}

export async function loadSharedSessionState({
  shareClient,
  collectionId = null,
  token = null,
  invitation = false,
} = {}) {
  const health = await shareClient.probeHealth();
  if (!health.available) {
    return {
      authorized: false,
      unavailable: true,
      scope: 'none',
      canEdit: false,
      message: 'Sharing service is unavailable at this endpoint.',
    };
  }

  const guest = await shareClient.ensureGuestSession(true);
  let linkError = null;
  let publicCollections = [];
  if (token && !invitation) {
    try {
      const boot = await shareClient.bootstrapPublicSession(token);
      publicCollections = boot?.collections || [];
    } catch (error) {
      linkError = error;
    }
  }

  let editorCollections = [];
  let editorDenied = false;
  if (guest?.authenticated && guest?.githubUser) {
    try {
      const res = await shareClient.listSharedCollections('editor');
      editorCollections = res?.collections || [];
    } catch (error) {
      if (error?.authRequired || error?.forbidden) editorDenied = true;
      else throw error;
    }
  }

  const editorMatch = collectionId
    ? editorCollections.find(c => c.collection_id === collectionId)
    : editorCollections[0] || null;

  if (editorMatch && (!invitation || editorMatch.role === 'editor' || editorMatch.role === 'owner')) {
    try {
      const itemsRes = await shareClient.listSharedItems('editor', editorMatch.collection_id, true);
      return {
        authorized: true,
        scope: 'editor',
        canEdit: true,
        health,
        guest,
        collection: editorMatch,
        collections: editorCollections,
        itemsData: itemsRes,
      };
    } catch (error) {
      if (!error?.authRequired && !error?.forbidden) throw error;
      editorDenied = true;
    }
  }

  // Never fall back to owner endpoints; only check public link scope if authorized.
  if (!invitation && !publicCollections.length) {
    try {
      const pubRes = await shareClient.listSharedCollections('public');
      publicCollections = pubRes?.collections || [];
    } catch (error) {
      if (!error?.authRequired && !error?.forbidden) throw error;
    }
  }

  const publicMatch = collectionId
    ? publicCollections.find(c => c.collection_id === collectionId)
    : publicCollections[0] || null;

  if (publicMatch) {
    try {
      const itemsRes = await shareClient.listSharedItems('public', publicMatch.collection_id, true);
      return {
        authorized: true,
        scope: 'public',
        canEdit: false,
        editorNotGranted: Boolean(guest?.authenticated && !editorMatch),
        health,
        guest,
        collection: publicMatch,
        collections: publicCollections,
        itemsData: itemsRes,
      };
    } catch (error) {
      if (!error?.authRequired && !error?.forbidden) throw error;
      linkError = error;
    }
  }

  const message = invitation
    ? guest?.authenticated
      ? 'This GitHub account does not have editor access to this collection.'
      : 'Sign in with the GitHub account the owner invited.'
    : linkError
    ? 'This share link is invalid, expired, or has been revoked. Paste a valid share link or sign in with GitHub.'
    : guest?.authenticated && editorDenied
      ? 'Your GitHub account does not currently have editor access to this collection.'
      : guest?.authenticated
        ? 'Editor access is not granted for this collection. Open a valid share link or ask the owner for editor access.'
        : 'Shared session missing or expired. Paste a share link or sign in with GitHub.';

  return {
    authorized: false,
    expired: !linkError,
    linkInvalid: Boolean(linkError),
    needsLinkOrLogin: true,
    scope: 'none',
    canEdit: false,
    health,
    guest,
    collections: [],
    message,
  };
}

export function createOfflineWriteQueue(storage = defaultStorage(), collectionId = 'default') {
  const key = SHARED_QUEUE_PREFIX + collectionId;

  function list() {
    const raw = safeStorageGet(storage, key);
    if (!raw) return [];
    try {
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed : [];
    } catch { return []; }
  }

  function saveList(entries) {
    if (!entries.length) safeStorageRemove(storage, key);
    else safeStorageSet(storage, key, JSON.stringify(entries));
  }

  function enqueue(op) {
    const operationId = op.operation_id || crypto.randomUUID();
    const record = {
      operation_id: operationId,
      kind: op.kind, // 'create' | 'update' | 'attachment' | 'remove_membership'
      collectionId: op.collectionId || collectionId,
      itemId: op.itemId || null,
      payload: op.payload || {},
      label: op.label || op.kind,
      createdAt: new Date().toISOString(),
    };
    const next = [...list().filter(r => r.operation_id !== operationId), record];
    saveList(next);
    return record;
  }

  function remove(operationId) {
    saveList(list().filter(r => r.operation_id !== operationId));
  }

  async function replayAll({shareClient}) {
    const pending = list();
    if (!pending.length) return {completed: 0, remaining: 0, reauthRequired: false};
    let guest;
    try {
      guest = await shareClient.ensureGuestSession(true);
      if (!guest?.authenticated || !guest?.githubUser) {
        return {completed: 0, remaining: pending.length, reauthRequired: true, error: 'Sign in with GitHub to replay saved offline edits.'};
      }
      const cols = await shareClient.listSharedCollections('editor');
      const allowedIds = new Set((cols?.collections || []).map(c => c.collection_id));
      for (const op of pending) {
        if (!allowedIds.has(op.collectionId)) {
          return {completed: 0, remaining: pending.length, reauthRequired: true, error: 'Editor access is not currently granted for this collection.'};
        }
      }
    } catch (error) {
      return {completed: 0, remaining: pending.length, reauthRequired: true, error: error?.message || 'Reauthorization required before replaying edits.'};
    }

    let completed = 0;
    for (const op of pending) {
      try {
        if (op.kind === 'create') {
          await shareClient.createSharedItem(op.collectionId, op.payload, op.operation_id);
        } else if (op.kind === 'update') {
          await shareClient.updateSharedItem(op.collectionId, op.itemId, op.payload, op.operation_id);
        } else if (op.kind === 'attachment') {
          await shareClient.uploadSharedAttachment(op.collectionId, op.itemId, op.payload, op.operation_id);
        } else if (op.kind === 'remove_membership') {
          await shareClient.removeSharedMembership(op.collectionId, op.itemId, op.payload.revision, op.operation_id);
        }
        remove(op.operation_id);
        completed++;
      } catch (error) {
        if (error?.authRequired || error?.forbidden) {
          return {completed, remaining: list().length, reauthRequired: true, error: error.message};
        }
        return {completed, remaining: list().length, reauthRequired: false, error: error?.message || 'Could not replay pending edit.'};
      }
    }
    return {completed, remaining: 0, reauthRequired: false};
  }

  return {list, enqueue, remove, replayAll};
}

// ---------------------------------------------------------------------------
// Owner Share & Reparent UI Helpers (used in library_app/viewer.js)
// ---------------------------------------------------------------------------

function el(tag, className = '', text = '') {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null && text !== '') node.textContent = String(text);
  return node;
}

function formatWhen(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? String(iso) : d.toLocaleString(undefined, {dateStyle: 'short', timeStyle: 'short'});
}

function describeActivity(ev) {
  const who = ev?.actor?.display_label || ev?.actor?.principal_id || 'Unknown';
  const actionMap = {
    create_public_link: 'created a read link',
    revoke_public_link: 'revoked a read link',
    invite_editor: 'invited editor',
    remove_editor: 'removed editor',
    create_item: 'added item',
    update_item: 'edited item',
    add_attachment: 'added attachment',
    remove_item_from_collection: 'removed item from collection',
    reparent_collection: 'moved collection',
    rename_collection: 'renamed collection',
    register_agent: 'registered agent',
    revoke_agent: 'revoked agent',
  };
  const what = actionMap[ev?.action] || ev?.action || 'updated';
  const detail = ev?.details?.title || ev?.details?.login || ev?.details?.label || '';
  return {who, what: detail ? `${what} (${detail})` : what, when: formatWhen(ev?.timestamp)};
}

function defaultShareBaseUrl() {
  if (typeof location === 'undefined') return 'https://inntake.app/app/shared.html';
  return new URL('./shared.html', location.href).href;
}

export async function openShareModal({
  collectionName,
  collectionId = null,
  shareClient = createShareClient(),
  isBrowserLocal = false,
  syncBoundWorkspace = null,
  onNeedConnect = null,
  onOpenSettings = null,
  shareBaseUrl = defaultShareBaseUrl(),
} = {}) {
  const dialog = document.querySelector('#share-dialog');
  const titleEl = document.querySelector('#share-dialog-title');
  const bodyEl = document.querySelector('#share-dialog-body');
  const statusEl = document.querySelector('#share-dialog-status');
  if (!dialog || !bodyEl) return;

  titleEl.textContent = `Share · ${collectionName}`;
  statusEl.textContent = isBrowserLocal ? 'Syncing bound workspace…' : 'Checking sharing access…';
  bodyEl.replaceChildren();
  if (!dialog.open) dialog.showModal();

  let activeCollectionId = collectionId;
  let lastCreatedLinkUrl = '';
  let copyInvitationButton;

  function renderAccessView(access) {
    bodyEl.replaceChildren();
    activeCollectionId = access.collection_id;
    copyInvitationButton = null;
    statusEl.textContent = '';

    const restricted = el('p', 'hint',
      access.restricted_by_default && !(access.effective?.length)
        ? 'Restricted by default · only you can see this collection until you share a link or invite an editor.'
        : `Restricted access · ${access.effective?.length || 0} active grant${access.effective?.length === 1 ? '' : 's'}`
    );
    bodyEl.append(restricted);

    // 1. Public Read-only Links
    const linksHeading = el('h3', '', 'Read-only links');
    const linkRow = el('div', 'share-row');
    const labelInput = el('input');
    labelInput.type = 'text';
    labelInput.maxLength = 100;
    labelInput.placeholder = 'Optional label (e.g. Review copy)';
    labelInput.setAttribute('aria-label', 'Read link label');
    const createLinkBtn = el('button', '', 'Create read link');
    createLinkBtn.type = 'button';
    linkRow.append(labelInput, createLinkBtn);
    bodyEl.append(linksHeading, linkRow);

    const createdBox = el('div', 'share-created-link');
    createdBox.hidden = !lastCreatedLinkUrl;
    if (lastCreatedLinkUrl) {
      const hint = el('p', 'hint', 'Copy this link now. It’s shown only once.');
      const urlInput = el('input');
      urlInput.type = 'text';
      urlInput.readOnly = true;
      urlInput.value = lastCreatedLinkUrl;
      urlInput.setAttribute('aria-label', 'Shareable read-only link');
      const copyBtn = el('button', 'secondary-action', 'Copy link');
      copyBtn.type = 'button';
      copyBtn.addEventListener('click', async () => {
        try {
          await navigator.clipboard.writeText(lastCreatedLinkUrl);
          statusEl.textContent = 'Share link copied.';
        } catch {
          urlInput.select();
          statusEl.textContent = 'Select and copy the link manually.';
        }
      });
      createdBox.append(hint, urlInput, copyBtn);
    }
    bodyEl.append(createdBox);

    const linkList = el('ul', 'share-list');
    for (const link of access.direct?.public_links || []) {
      const li = el('li', 'share-list-item');
      li.append(el('span', '', `${link.label || 'Read-only link'} · direct · ${formatWhen(link.created_at)}`));
      const revokeBtn = el('button', 'secondary-action delete-action', 'Revoke');
      revokeBtn.type = 'button';
      revokeBtn.addEventListener('click', async () => {
        revokeBtn.disabled = true;
        statusEl.textContent = 'Revoking read link…';
        try {
          await shareClient.revokePublicLink(link.link_id, {operation_id: crypto.randomUUID()});
          lastCreatedLinkUrl = '';
          await refreshAccess();
          statusEl.textContent = 'Read link revoked.';
        } catch (err) {
          statusEl.textContent = err.message || 'Could not revoke read link.';
          revokeBtn.disabled = false;
        }
      });
      li.append(revokeBtn);
      linkList.append(li);
    }
    for (const link of access.inherited?.public_links || []) {
      const li = el('li', 'share-list-item');
      li.append(el('span', '', `${link.label || 'Read-only link'} · inherited from ${link.source_collection_name}`));
      linkList.append(li);
    }
    if (!linkList.childElementCount) {
      linkList.append(el('li', 'hint', 'No active read-only links.'));
    }
    bodyEl.append(linkList);

    createLinkBtn.addEventListener('click', async () => {
      createLinkBtn.disabled = true;
      statusEl.textContent = 'Creating read-only link…';
      try {
        const res = await shareClient.createPublicLink(activeCollectionId, {
          label: labelInput.value.trim(),
          operation_id: crypto.randomUUID(),
        });
        if (res?.token) {
          lastCreatedLinkUrl = buildShareFragmentUrl(shareBaseUrl, activeCollectionId, res.token);
        }
        await refreshAccess();
        statusEl.textContent = 'Read-only link created.';
      } catch (err) {
        if (err.connectRequired) {
          onNeedConnect?.({collectionName, collectionId: err.pendingCollectionId || activeCollectionId});
          dialog.close();
          return;
        }
        statusEl.textContent = err.message || 'Could not create read link.';
        createLinkBtn.disabled = false;
      }
    });

    // 2. Editors (GitHub username resolved server-side)
    const editorsHeading = el('h3', '', 'Editors');
    const inviteForm = el('form', 'share-row');
    const loginInput = el('input');
    loginInput.type = 'text';
    loginInput.placeholder = 'GitHub username (e.g. octocat)';
    loginInput.autocapitalize = 'none';
    loginInput.spellcheck = false;
    loginInput.autocomplete = 'off';
    loginInput.required = true;
    loginInput.setAttribute('aria-label', 'Editor GitHub username');
    const inviteBtn = el('button', '', 'Invite editor');
    inviteBtn.type = 'submit';
    inviteForm.append(loginInput, inviteBtn);
    bodyEl.append(editorsHeading, inviteForm);

    const editorList = el('ul', 'share-list');
    for (const ed of access.direct?.editors || []) {
      const li = el('li', 'share-list-item');
      li.append(el('span', '', `@${ed.display_label || ed.github_user_id} · editor · direct`));
      const removeBtn = el('button', 'secondary-action delete-action', 'Remove');
      removeBtn.type = 'button';
      removeBtn.addEventListener('click', async () => {
        removeBtn.disabled = true;
        statusEl.textContent = 'Removing editor…';
        try {
          await shareClient.removeEditor(activeCollectionId, ed.github_user_id, {operation_id: crypto.randomUUID()});
          await refreshAccess();
          statusEl.textContent = 'Editor removed.';
        } catch (err) {
          statusEl.textContent = err.message || 'Could not remove editor.';
          removeBtn.disabled = false;
        }
      });
      li.append(removeBtn);
      editorList.append(li);
    }
    for (const ed of access.inherited?.editors || []) {
      const li = el('li', 'share-list-item');
      li.append(el('span', '', `@${ed.display_label || ed.github_user_id} · editor · inherited from ${ed.source_collection_name}`));
      editorList.append(li);
    }
    const hasEditors = editorList.childElementCount > 0;
    if (!hasEditors) {
      editorList.append(el('li', 'hint', 'No editors granted.'));
    }
    bodyEl.append(editorList);
    if (hasEditors) {
      const inviteUrl = buildInvitationUrl(
        shareClient.origin ? new URL('/shared.html', shareClient.origin) : shareBaseUrl,
        activeCollectionId,
      );
      copyInvitationButton = el('button', 'secondary-action', 'Copy invitation link');
      copyInvitationButton.type = 'button';
      const copyRow = el('div', 'share-row');
      const inviteInput = el('input');
      inviteInput.type = 'text';
      inviteInput.readOnly = true;
      inviteInput.hidden = true;
      inviteInput.value = inviteUrl;
      inviteInput.setAttribute('aria-label', 'Invitation link');
      copyInvitationButton.addEventListener('click', async () => {
        try {
          await navigator.clipboard.writeText(inviteUrl);
          inviteInput.hidden = true;
          statusEl.textContent = 'Invitation link copied.';
        } catch {
          inviteInput.hidden = false;
          inviteInput.focus();
          inviteInput.select();
          statusEl.textContent = 'Select and copy the invitation link.';
        }
      });
      copyRow.append(copyInvitationButton, inviteInput);
      bodyEl.append(copyRow);
    }

    inviteForm.addEventListener('submit', async event => {
      event.preventDefault();
      const login = loginInput.value.trim().replace(/^@/, '');
      if (!login) return;
      inviteBtn.disabled = true;
      statusEl.textContent = `Resolving @${login}…`;
      try {
        let resolvedUser = null;
        try {
          resolvedUser = await shareClient.resolveGitHubUser(login);
        } catch (resolveErr) {
          if (resolveErr.status === 404) throw new Error(`GitHub user "@${login}" was not found.`);
          throw resolveErr;
        }
        await shareClient.inviteEditor(activeCollectionId, {
          login: resolvedUser?.login || login,
          ...(Number.isInteger(resolvedUser?.id) ? {github_user_id: resolvedUser.id} : {}),
          operation_id: crypto.randomUUID(),
        });
        loginInput.value = '';
        await refreshAccess();
        statusEl.textContent = `Invited @${resolvedUser?.login || login} as editor.`;
        copyInvitationButton?.focus();
      } catch (err) {
        if (err.connectRequired) {
          onNeedConnect?.({collectionName, collectionId: err.pendingCollectionId || activeCollectionId});
          dialog.close();
          return;
        }
        statusEl.textContent = err.message || 'Could not invite editor.';
      } finally {
        inviteBtn.disabled = false;
      }
    });

    // 3. Agents (read-only summary if any exist; API handles project/agent scopes)
    const agents = [...(access.direct?.agents || []), ...(access.inherited?.agents || [])];
    if (agents.length) {
      bodyEl.append(el('h3', '', 'Authorized agents'));
      const agentList = el('ul', 'share-list');
      for (const ag of agents) {
        const scope = ag.source_collection_id === activeCollectionId ? 'direct' : `inherited from ${ag.source_collection_name}`;
        agentList.append(el('li', 'share-list-item', `${ag.agent_id}${ag.label ? ` (${ag.label})` : ''} · ${ag.role} · ${scope}`));
      }
      bodyEl.append(agentList);
    }

    // 4. Activity (who / what / when)
    bodyEl.append(el('h3', '', 'Recent activity'));
    const activityList = el('ul', 'share-list share-activity-list');
    const events = [...(access.activity || [])].reverse().slice(0, 20);
    if (!events.length) {
      activityList.append(el('li', 'hint', 'No sharing activity recorded yet.'));
    } else {
      for (const ev of events) {
        const {who, what, when} = describeActivity(ev);
        activityList.append(el('li', 'share-list-item', `${who} · ${what} · ${when}`));
      }
    }
    bodyEl.append(activityList);
  }

  async function refreshAccess() {
    const access = await shareClient.getCollectionAccess(activeCollectionId);
    renderAccessView(access);
  }

  try {
    const prep = await prepareShareLookup({
      shareClient,
      collectionName,
      collectionId,
      isBrowserLocal,
      syncBoundWorkspace,
    });
    if (!prep.ready) {
      statusEl.textContent = '';
      bodyEl.append(el('p', 'hint', prep.message));
      if (prep.reason === 'connect_required' || prep.reason === 'live_not_configured') {
        savePendingShareIntent({collectionName, collectionId});
        const setupBtn = el('button', '', prep.reason === 'live_not_configured' ? 'Open GitHub settings' : 'Open GitHub setup');
        setupBtn.type = 'button';
        setupBtn.addEventListener('click', () => {
          dialog.close();
          onNeedConnect?.({collectionName, collectionId});
        });
        bodyEl.append(setupBtn);
      } else if (prep.reason === 'sync_conflict') {
        const settingsBtn = el('button', '', 'Review sync conflicts in Settings');
        settingsBtn.type = 'button';
        settingsBtn.addEventListener('click', () => {
          dialog.close();
          onOpenSettings?.();
        });
        bodyEl.append(settingsBtn);
      }
      return;
    }
    activeCollectionId = prep.collection.collection_id;
    await refreshAccess();
  } catch (err) {
    statusEl.textContent = err.message || 'Could not inspect sharing access.';
  }
}

export async function confirmOwnerReparent({
  collectionId,
  collectionName,
  oldParentName = null,
  newParentId = null,
  newParentName = null,
  shareClient = createShareClient(),
} = {}) {
  const preview = await shareClient.previewReparent(collectionId, newParentId);
  const impact = preview.audience_impact || {};
  const dialog = document.querySelector('#reparent-confirm-dialog');
  const bodyEl = document.querySelector('#reparent-confirm-body');
  const confirmBtn = document.querySelector('#reparent-confirm-save');
  const cancelBtn = document.querySelector('#reparent-confirm-cancel');
  const closeBtn = document.querySelector('#reparent-confirm-close');
  const statusEl = document.querySelector('#reparent-confirm-status');

  if (!dialog || !bodyEl || !confirmBtn || !cancelBtn) {
    throw new Error('Reparent confirmation dialog is unavailable.');
  }

  bodyEl.replaceChildren();
  statusEl.textContent = '';
  bodyEl.append(el('p', '', `Move "${collectionName}" from ${oldParentName || 'Top level'} to ${newParentName || 'Top level'}?`));

  const gained = impact.gained || [];
  const lost = impact.lost || [];
  if (!gained.length && !lost.length) {
    bodyEl.append(el('p', 'hint', 'No shared audience access changes for this move.'));
  } else {
    if (gained.length) {
      bodyEl.append(el('p', 'hint', `Will gain inherited access (${gained.length}): ${gained.map(g => `${g.label} (${g.role})`).join(', ')}`));
    }
    if (lost.length) {
      bodyEl.append(el('p', 'hint', `Will lose inherited access (${lost.length}): ${lost.map(l => `${l.label} (${l.role})`).join(', ')}`));
    }
  }

  const confirmed = await new Promise(resolve => {
    function cleanup(result) {
      confirmBtn.removeEventListener('click', onConfirm);
      cancelBtn.removeEventListener('click', onCancel);
      closeBtn?.removeEventListener('click', onCancel);
      dialog.removeEventListener('cancel', onCancel);
      if (dialog.open) dialog.close();
      resolve(result);
    }
    const onConfirm = () => cleanup(true);
    const onCancel = () => cleanup(false);
    confirmBtn.addEventListener('click', onConfirm);
    cancelBtn.addEventListener('click', onCancel);
    closeBtn?.addEventListener('click', onCancel);
    dialog.addEventListener('cancel', onCancel);
    dialog.showModal();
  });

  if (!confirmed) return {cancelled: true};
  const result = await shareClient.confirmReparent(collectionId, {
    new_parent_id: newParentId,
    hierarchy_revision: preview.hierarchy_revision,
    confirm: true,
    confirmation_token: preview.confirmation_token,
    operation_id: crypto.randomUUID(),
  });
  return {cancelled: false, preview, result};
}

// ---------------------------------------------------------------------------
// Recipient / Guest / Editor Shared Shell (used in library_app/shared.html)
// ---------------------------------------------------------------------------

function safeWebUrl(value) {
  if (!value) return null;
  try {
    const u = new URL(String(value));
    return ['http:', 'https:'].includes(u.protocol) && !u.username && !u.password ? u : null;
  } catch { return null; }
}

function readFileAsBase64(file) {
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

function readFileAsDataUri(file) {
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
  const endpointOrigin = frag.endpoint || resolveServiceOrigin();
  stripSecretFromLocation(location, history);

  const shareClient = providedClient || createShareClient({origin: endpointOrigin});
  let state = null;
  let currentCollectionId = activeCollectionId;
  let editingSource = null;
  let editingItem = null;
  let activeCategory = '';
  let simulatedPendingState = null;
  const objectUrls = new Map(); // path -> objectUrl

  const authBar = $('#shared-auth-bar');
  const accessPrompt = $('#shared-access-prompt');
  const cardsEl = $('#cards');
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

  function revokeObjectUrls() {
    for (const attachment of objectUrls.values()) URL.revokeObjectURL(attachment.url);
    objectUrls.clear();
  }
  window.addEventListener('pagehide', revokeObjectUrls);

  function setStatus(msg) {
    if (!statusEl) return;
    statusEl.textContent = msg || '';
    statusEl.hidden = !msg;
  }

  function draftKey() {
    return SHARED_DRAFTS_PREFIX + (currentCollectionId || activeCollectionId || 'shared');
  }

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
      if (state.health?.simulated || state.health?.liveConfigured) {
        const signInBtn = el('button', '', 'Sign in with GitHub to edit');
        signInBtn.type = 'button';
        signInBtn.addEventListener('click', startGuestLogin);
        authBar.append(signInBtn);
      }
    }

    if (state.authorized && currentCollectionId) {
      const mountBtn = el('button', 'secondary-action', 'Add to my library');
      mountBtn.type = 'button';
      mountBtn.addEventListener('click', addToMyLibrary);
      authBar.append(mountBtn);
    }

    const queue = createOfflineWriteQueue(localStorage, currentCollectionId || 'shared');
    const queued = queue.list();
    if (queued.length) {
      const retryBtn = el('button', 'secondary-action', `Sync ${queued.length} saved offline edit${queued.length === 1 ? '' : 's'}`);
      retryBtn.type = 'button';
      retryBtn.addEventListener('click', async () => {
        setStatus('Reauthorizing and replaying saved edits…');
        const res = await queue.replayAll({shareClient});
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

  async function startGuestLogin() {
    try {
      setStatus('Starting GitHub guest sign-in…');
      const selection = new URLSearchParams();
      if (currentCollectionId) selection.set('collection', currentCollectionId);
      if (invitation) selection.set('invite', 'editor');
      const hash = selection.toString();
      const returnTo = location.pathname + location.search + (hash ? '#' + hash : '');
      const start = await shareClient.startGuestGitHubAuth(returnTo);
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
      } else {
        activeToken = raw;
        invitation = false;
      }
      input.value = '';
      await reloadSharedState();
    });
    accessPrompt.append(form);

    if (state?.health?.simulated || state?.health?.liveConfigured) {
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
        currentCollectionId = col.collection_id;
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
      btn.addEventListener('click', () => { activeCategory = key; renderItems(); });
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
      const hay = [src.title, src.summary, src.url, it.notes, src.fullText].join(' ').toLowerCase();
      return words.every(w => hay.includes(w));
    });
  }

  function renderItems() {
    if (!cardsEl || !rowsEl) return;
    const sources = filteredSources();
    const items = state?.itemsData?.items || {};
    const canEdit = Boolean(state?.canEdit);

    $('#capture-open').disabled = !canEdit;
    $('#capture-paste').disabled = !canEdit;
    titleEl.textContent = state?.collection?.name || 'Shared collection';
    countEl.textContent = state?.authorized
      ? `${sources.length} ${sources.length === 1 ? 'item' : 'items'}${canEdit ? ' · Editor' : ' · Read-only'}`
      : 'Restricted';

    cardsEl.replaceChildren();
    rowsEl.replaceChildren();
    emptyEl.hidden = sources.length > 0 || !state?.authorized;
    if (!emptyEl.hidden) {
      emptyEl.replaceChildren(
        el('h2', '', 'This shared collection has no items yet.'),
        el('p', 'hint', canEdit ? 'Use Add to contribute a link, note, image, or file.' : 'Sign in with GitHub if you have editor access.')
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
      createOfflineWriteQueue(localStorage, currentCollectionId).enqueue({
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
      await shareClient.removeSharedMembership(col.collection_id, src.id, it.revision, opId);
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
    const noteText = src.fullText || editingItem.notes || src.summary || '';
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

  async function reloadSharedState() {
    revokeObjectUrls();
    try {
      state = await loadSharedSessionState({
        shareClient,
        collectionId: currentCollectionId || activeCollectionId,
        token: activeToken,
        invitation,
      });
      if (state.collection?.collection_id) currentCollectionId = state.collection.collection_id;
    } catch (err) {
      state = {authorized: false, scope: 'none', canEdit: false, message: err.message || 'Could not load shared collection.'};
    }
    if (!state?.canEdit && editingSource) {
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

  // Wire editor & capture controls
  $('#close-editor')?.addEventListener('click', () => {
    editorEl.hidden = true;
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
    if (!editingSource || !state?.canEdit) return;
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
      createOfflineWriteQueue(localStorage, currentCollectionId).enqueue({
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
    try {
      $('#save-status').textContent = 'Saving…';
      await shareClient.updateSharedItem(col.collection_id, editingSource.id, patch, opId);
      saveDraftLocal(editingSource.id, null);
      $('#save-status').textContent = 'Saved';
      await reloadSharedState();
      const updated = state.itemsData?.sources?.find(s => s.id === editingSource.id);
      if (updated) openSharedEditor(updated, 'edit');
    } catch (err) {
      saveDraftLocal(editingSource.id, {...patch, operation_id: opId});
      $('#save-status').textContent = err.message || 'Could not save; draft kept safely.';
      if (err.authRequired || err.forbidden) await reloadSharedState();
    }
  });

  $('#shared-upload-attachment')?.addEventListener('change', async event => {
    const file = event.target.files?.[0];
    if (!file || !editingSource || !state?.canEdit) return;
    const col = resolveSharedItemCollection(state.collections, editingSource, currentCollectionId, 'editor');
    if (!col) return;
    const opId = crypto.randomUUID();
    try {
      const content_base64 = await readFileAsBase64(file);
      const payload = {filename: file.name, content_base64, revision: editingItem.revision};
      if (navigator.onLine === false) {
        createOfflineWriteQueue(localStorage, currentCollectionId).enqueue({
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
      await shareClient.uploadSharedAttachment(col.collection_id, editingSource.id, payload, opId);
      await reloadSharedState();
      const updated = state.itemsData?.sources?.find(s => s.id === editingSource.id);
      if (updated) openSharedEditor(updated, 'overview');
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
    const form = event.currentTarget;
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
    const opId = crypto.randomUUID();
    if (navigator.onLine === false) {
      createOfflineWriteQueue(localStorage, currentCollectionId).enqueue({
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
      await shareClient.createSharedItem(currentCollectionId, payload, opId);
      form.reset();
      captureDialog.close();
      await reloadSharedState();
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
