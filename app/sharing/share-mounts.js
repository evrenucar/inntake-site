export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export const MOUNTS_KEY = 'inntake-collection-mounts-v1';
export const PENDING_SHARE_KEY = 'inntake-pending-share-v1';
export const SHARED_DRAFTS_PREFIX = 'inntake-shared-drafts-v1:';
export const SHARED_QUEUE_PREFIX = 'inntake-shared-queue-v1:';

export const FORBIDDEN_MOUNT_KEYS = new Set([
  'token', 'link_token', 'credential', 'credentials', 'access_token', 'bearer',
  'authorization', 'secret', 'password', 'code_verifier', 'csrfToken', 'csrf_token',
  'items', 'sources', 'entries', 'grants', 'acls',
]);

export const SAFE_IMAGE_MIME = new Set([
  'image/png', 'image/jpeg', 'image/webp', 'image/gif', 'image/avif',
]);

export const CATEGORIES = [
  ['idea', 'Ideas', 'Ideas'],
  ['consideration', 'Important', 'Important notes / considerations'],
  ['question', 'Questions', 'Questions'],
  ['todo', 'Todos', 'Todos'],
  ['resource', 'Resources', 'Resources'],
  ['reference', 'References', 'References'],
  ['bookmark', 'Bookmarks', 'Bookmarks'],
  ['project-log', 'Project logs', 'Project logs'],
];

export function safeStorageGet(storage, key) {
  try { return storage?.getItem?.(key) ?? null; } catch { return null; }
}

export function safeStorageSet(storage, key, value) {
  try { storage?.setItem?.(key, value); } catch {}
}

export function safeStorageRemove(storage, key) {
  try { storage?.removeItem?.(key); } catch {}
}

export function defaultStorage() {
  try { return globalThis.localStorage ?? null; } catch { return null; }
}

export function defaultSessionStorage() {
  try { return globalThis.sessionStorage ?? null; } catch { return null; }
}

// The binding digest selects the right library when a visitor has multiple
// grants. It carries no permission of its own.
export const SHARED_WORKSPACE_ID = /^[A-Za-z0-9_-]{43}$/;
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
  const readOnly = !invitation && Boolean(token || params.get('view') === 'read');
  const workspace = (invitation || readOnly) && params.get('workspace');
  return {collectionId, token, endpoint, invitation, readOnly, ...(SHARED_WORKSPACE_ID.test(workspace) ? {workspace} : {})};
}

export function buildShareFragmentUrl(baseHref, collectionId, token, workspace = '') {
  if (!UUID_RE.test(String(collectionId || ''))) throw new Error('Valid collection ID is required.');
  if (typeof token !== 'string' || !token.trim() || /\s/.test(token)) throw new Error('Valid share token is required.');
  const url = new URL(baseHref);
  url.search = '';
  const frag = new URLSearchParams();
  frag.set('collection', collectionId);
  frag.set('token', token.trim());
  if (SHARED_WORKSPACE_ID.test(workspace)) frag.set('workspace', workspace);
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

export function buildInvitationUrl(baseHref, collectionId, workspace = '') {
  const url = new URL(buildMountOpenUrl(baseHref, collectionId));
  url.hash += '&invite=editor';
  if (SHARED_WORKSPACE_ID.test(workspace)) url.hash += '&workspace=' + workspace;
  return url.href;
}

export function stripSecretFromLocation(loc = globalThis.location, hist = globalThis.history) {
  if (!loc || !hist?.replaceState) return;
  const {collectionId, endpoint, invitation, readOnly, workspace} = parseShareFragment(loc.hash);
  const frag = new URLSearchParams();
  if (collectionId) frag.set('collection', collectionId);
  if (endpoint) frag.set('endpoint', endpoint);
  if (invitation) frag.set('invite', 'editor');
  if (readOnly) frag.set('view', 'read');
  if (workspace) frag.set('workspace', workspace);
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

export function writeLocalMounts(storage, mounts) {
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
