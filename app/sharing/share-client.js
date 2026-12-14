import {resolveServiceOrigin} from '../github/service-origin.js';
import {
  UUID_RE,
  SHARED_WORKSPACE_ID,
  SAFE_IMAGE_MIME,
  SHARED_QUEUE_PREFIX,
  SHARED_DRAFTS_PREFIX,
  safeStorageGet,
  safeStorageSet,
  safeStorageRemove,
  defaultStorage,
} from './share-mounts.js';

export function createShareClient({
  network = globalThis.fetch?.bind(globalThis),
  origin = resolveServiceOrigin(),
  sharedWorkspace = '',
  getOwnerCsrfToken,
  setOwnerCsrfToken,
  getGuestCsrfToken,
  setGuestCsrfToken,
} = {}) {
  if (typeof network !== 'function') throw new Error('Network fetch implementation is required.');
  let ownerCsrf = getOwnerCsrfToken?.() || null;
  let guestCsrf = getGuestCsrfToken?.() || null;
  let verifiedGuestId = null;

  function setCsrf(role, token) {
    if (typeof token !== 'string' || !token) return;
    if (role === 'guest') {
      if (guestCsrf !== token) verifiedGuestId = null;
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
    if (/^\/api\/share\/(editor|public)\/collections(?:\/|$)/.test(path) && SHARED_WORKSPACE_ID.test(sharedWorkspace)) {
      path += (path.includes('?') ? '&' : '?') + 'workspace=' + sharedWorkspace;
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
        transport: data.capabilities?.transport,
        collectionSharing: data.capabilities?.collectionSharing,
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
    if (role !== 'guest') return data;
    const githubUser = data?.actor?.githubUser ?? data?.githubUser ?? null;
    verifiedGuestId = data?.authenticated && data.csrfToken ? githubUser?.id ?? null : null;
    return {...data, githubUser};
  }

  async function request(role, path, {method = 'GET', body, retriedCsrf = false, timeoutMs = 30000, expectedUserId} = {}) {
    const upper = method.toUpperCase();
    const mutating = !['GET', 'HEAD', 'OPTIONS'].includes(upper);
    if (mutating) {
      const activeCsrf = role === 'guest' ? guestCsrf : ownerCsrf;
      if (!activeCsrf || (expectedUserId != null && verifiedGuestId == null)) await ensureSession(role, true);
      // A different tab can switch users between authorization and a write.
      // Bind retries to the identity that originally authorized the operation.
      if (role === 'guest' && path.startsWith('/api/share/editor/')) {
        expectedUserId ??= verifiedGuestId;
        if (expectedUserId == null || String(verifiedGuestId) !== String(expectedUserId)) {
          throw Object.assign(Error('Sign in with the GitHub account that started this edit.'), {authRequired:true});
        }
      }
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
        return request(role, path, {method: upper, body, retriedCsrf: true, timeoutMs, expectedUserId});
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
    listSharedItems: (scope, cid, includeDescendants = true, cursor = null) => {
      assertScope(scope);
      const params = new URLSearchParams({include_descendants: includeDescendants ? 'true' : 'false'});
      if (cursor) params.set('cursor', cursor);
      return request('guest', `/api/share/${scope}/collections/${assertUuid(cid, 'collection ID')}/items?${params}`);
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
    createSharedItem: (cid, data, operationId = crypto.randomUUID(), expectedUserId) =>
      request('guest', `/api/share/editor/collections/${assertUuid(cid, 'collection ID')}/items`, {
        method: 'POST',
        expectedUserId, body: {...data, operation_id: operationId},
      }),
    updateSharedItem: (cid, itemId, patch, operationId = crypto.randomUUID(), expectedUserId) =>
      request('guest', `/api/share/editor/collections/${assertUuid(cid, 'collection ID')}/items/${assertUuid(itemId, 'item ID')}`, {
        method: 'PATCH',
        expectedUserId, body: {...patch, operation_id: operationId},
      }),
    uploadSharedAttachment: (cid, itemId, payload, operationId = crypto.randomUUID(), expectedUserId) =>
      request('guest', `/api/share/editor/collections/${assertUuid(cid, 'collection ID')}/items/${assertUuid(itemId, 'item ID')}/attachments`, {
        method: 'POST',
        expectedUserId, body: {...payload, operation_id: operationId},
      }),
    removeSharedMembership: (cid, itemId, revision, operationId = crypto.randomUUID(), expectedUserId) =>
      request('guest', `/api/share/editor/collections/${assertUuid(cid, 'collection ID')}/items/${assertUuid(itemId, 'item ID')}/membership`, {
        method: 'DELETE',
        expectedUserId, body: {revision, operation_id: operationId},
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
  if (!health.available || health.collectionSharing === false) {
    return {
      ready: false,
      reason: 'unavailable',
      message: 'This host does not have collaborative sharing enabled.',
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
  if (isBrowserLocal && health.transport !== 'github-direct') {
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
  // A deleted collection can be replaced by another one with the same name.
  const match = collections.find(c => collectionId ? c.collection_id === collectionId : c.name === collectionName);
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
  readOnly = false,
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
  // Keep the live read link in its requested role even for a signed-in editor.
  if (guest?.authenticated && guest?.githubUser && !readOnly && (!token || invitation)) {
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
  if (!invitation && !linkError && !publicCollections.length) {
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
        editorNotGranted: editorDenied,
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
    : readOnly
      ? 'This live read-only link is unavailable. Reopen the full link or ask the owner for a new one.'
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

// A just-saved entry can be fetched individually while it is outside the first
// page. Keep one card per ID when its regular page arrives.
export function mergeSharedPage(previous, page) {
  const sources = new Map(previous.sources.map(source => [source.id, source]));
  for (const source of page.sources) sources.set(source.id, source);
  return {...previous, sources:[...sources.values()], items:{...previous.items, ...page.items}, next:page.next || null};
}

// Old invitations had no workspace or account selector. Only signal that
// something is pending. Never transfer its contents into the current session.
export function hasLegacyEdits(storage, collectionId) {
  if (!UUID_RE.test(collectionId)) return false;
  if (createOfflineWriteQueue(storage, collectionId).list().length) return true;
  try {
    const drafts = JSON.parse(safeStorageGet(storage, SHARED_DRAFTS_PREFIX + collectionId) || '{}');
    return Object.keys(drafts).some(key => UUID_RE.test(key));
  } catch { return false; }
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
      kind: op.kind,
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

  function clearSentDraft(op) {
    if (op.kind !== 'update' || !op.operation_id) return;
    const draftKey = SHARED_DRAFTS_PREFIX + collectionId;
    try {
      const drafts = JSON.parse(safeStorageGet(storage, draftKey) || '{}');
      if (drafts[op.itemId]?.operation_id !== op.operation_id) return;
      delete drafts[op.itemId];
      if (Object.keys(drafts).length) safeStorageSet(storage, draftKey, JSON.stringify(drafts));
      else safeStorageRemove(storage, draftKey);
    } catch { /* Leave unreadable drafts untouched. */ }
  }

  async function replayAll({shareClient, expectedUserId}) {
    const pending = list();
    if (!pending.length) return {completed: 0, remaining: 0, reauthRequired: false};
    let guest;
    try {
      guest = await shareClient.ensureGuestSession(true);
      if (!guest?.authenticated || !guest?.githubUser) {
        return {completed: 0, remaining: pending.length, reauthRequired: true, error: 'Sign in with GitHub to replay saved offline edits.'};
      }
      if (expectedUserId != null && String(guest.githubUser.id) !== String(expectedUserId)) {
        return {completed:0, remaining:pending.length, reauthRequired:true, error:'Sign in with the GitHub account that saved these edits.'};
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

    const actor = expectedUserId ?? guest.githubUser.id;
    let completed = 0;
    for (const op of pending) {
      try {
        if (op.kind === 'create') {
          await shareClient.createSharedItem(op.collectionId, op.payload, op.operation_id, actor);
        } else if (op.kind === 'update') {
          await shareClient.updateSharedItem(op.collectionId, op.itemId, op.payload, op.operation_id, actor);
        } else if (op.kind === 'attachment') {
          await shareClient.uploadSharedAttachment(op.collectionId, op.itemId, op.payload, op.operation_id, actor);
        } else if (op.kind === 'remove_membership') {
          await shareClient.removeSharedMembership(op.collectionId, op.itemId, op.payload.revision, op.operation_id, actor);
        } else {
          throw Error('This saved edit requires a newer version of Inntake.');
        }
        clearSentDraft(op);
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
