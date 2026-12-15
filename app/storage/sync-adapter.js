import {decodeWorkspace, encodeWorkspace} from '../github/github-codec.js';
import {cachedCollectionBase, mergeLibraries} from '../github/github-sync.js';

const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', {fatal: true});
const entryPattern = /^entries\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.md$/;
const collectionFilePattern = /^collections\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.json$/;
export const INDEX_PATH = '.inntake-index.json';
export const MAX_ADAPTER_FILE_BYTES = 64 * 1024 * 1024;

export function isSourcePath(path) {
  return typeof path === 'string' && path.startsWith('sources/') && !/^sources\/migrations(?:\/|$)/i.test(path) &&
    !/[\\\x00-\x1f]/.test(path) && path.split('/').every(part => part && !part.startsWith('.'));
}

export function isMetadataPath(path) {
  return path === 'collections.json' || entryPattern.test(path) || collectionFilePattern.test(path);
}

export function isLibraryDataPath(path) {
  return isMetadataPath(path) || isSourcePath(path);
}

export function isSyncFilePath(path) {
  return path === INDEX_PATH || isLibraryDataPath(path);
}

export async function sha256Hex(bytes) {
  const data = bytes instanceof Uint8Array ? bytes : encoder.encode(String(bytes));
  const digest = await crypto.subtle.digest('SHA-256', data);
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
}

// Reuse a digest only for the exact bytes from the prior local checkpoint.
// A downloaded remote index is never a substitute for the local calculation.
export async function catalogDigests(files, cachedFiles, previous, computeMissing = true) {
  const hashes = {}, missing = [];
  for (const [path, bytes] of files) {
    if (!entryPattern.test(path)) continue;
    const saved = previous?.[path];
    if (cachedFiles.get(path) === bytes && typeof saved === 'string' && /^[a-f0-9]{64}$/.test(saved)) {
      hashes[path] = saved;
    } else if (computeMissing) missing.push([path, bytes]);
  }
  await runBatch(missing, async (path, bytes) => { hashes[path] = await sha256Hex(bytes); });
  return hashes;
}

export function buildCatalogIndex(library, fileHashes = {}) {
  const items = (library.items || []).map(item => ({
    id: item.id,
    title: item.title || '',
    url: item.url || '',
    collections: item.collections || [],
    createdAt: item.createdAt || '',
    updatedAt: item.updatedAt || '',
    category: item.category || '',
    archived: item.archived === true,
    trashed: item.trashed === true,
    sourcePaths: item.sourcePaths || [],
    sha: fileHashes['entries/' + item.id + '.md'] || null,
  }));
  return encoder.encode(JSON.stringify({
    format: 'inntake-index',
    version: 1,
    generatedAt: new Date().toISOString(),
    collections: library.collections || [],
    collectionIds: library.settings?.collectionIds || {},
    parents: library.settings?.parents || {},
    items,
  }) + '\n');
}

export function parseCatalogIndex(bytes) {
  if (!(bytes instanceof Uint8Array) || !bytes.length) return null;
  try {
    const parsed = JSON.parse(decoder.decode(bytes));
    if (!parsed || parsed.format !== 'inntake-index' || parsed.version !== 1 || !Array.isArray(parsed.items)) return null;
    return parsed;
  } catch {
    return null;
  }
}

export function validateSyncAdapter(adapter) {
  if (!adapter || typeof adapter !== 'object') throw new Error('Sync adapter is required.');
  for (const fn of ['pullChanges', 'pushChanges', 'readBlob', 'writeBlob']) {
    if (typeof adapter[fn] !== 'function') throw new Error(`Sync adapter missing ${fn}().`);
  }
  if (typeof adapter.kind !== 'string' || !adapter.kind) throw new Error('Sync adapter missing kind.');
  return adapter;
}

export async function syncWorkspaceWithAdapter({
  adapter,
  localLibrary,
  priorState = null,
  cachedFiles = new Map(),
  resolutions = {},
  merge = mergeLibraries,
  writeIndex = true,
} = {}) {
  validateSyncAdapter(adapter);
  const pulled = await adapter.pullChanges({cursor: priorState?.cursor ?? null, includeBlobs: false});
  const remoteFiles = pulled.fullSnapshot ? new Map() : new Map(cachedFiles);
  for (const path of pulled.deletedPaths || []) remoteFiles.delete(path);
  for (const [path, bytes] of pulled.files || []) {
    if (isLibraryDataPath(path)) remoteFiles.set(path, bytes);
  }
  const hasRemoteMetadata = [...remoteFiles.keys()].some(isMetadataPath);
  const decodedRemote = hasRemoteMetadata ? decodeWorkspace(remoteFiles) : {version: 1, collections: [], settings: {version: 1, parents: {}, icons: {}, appearance: {}, pinned: [], order: []}, items: []};
  const merged = await merge(localLibrary, decodedRemote, priorState?.hashes || {}, resolutions, {baseRow: cachedCollectionBase(cachedFiles)});
  if (merged.conflicts) return {conflicts: merged.conflicts, cursor: pulled.cursor ?? priorState?.cursor ?? null};

  const changes = encodeWorkspace(merged.library, remoteFiles, decodedRemote);
  const mergedIds = new Set(merged.library.items.map(item => item.id));
  const deletions = [];
  for (const path of remoteFiles.keys()) {
    const match = /^entries\/([0-9a-f-]{36})\.md$/.exec(path);
    if (match && !mergedIds.has(match[1])) deletions.push(path);
  }

  let cursor = pulled.cursor ?? priorState?.cursor ?? null;
  const shouldPush = changes.size > 0 || deletions.length > 0;
  for (const [path, bytes] of changes) remoteFiles.set(path, bytes);
  for (const path of deletions) remoteFiles.delete(path);
  const entryDigests = await catalogDigests(remoteFiles, cachedFiles, priorState?.entryDigests, shouldPush && writeIndex);
  if (shouldPush) {
    const pushPayload = new Map(changes);
    if (writeIndex) {
      pushPayload.set(INDEX_PATH, buildCatalogIndex(merged.library, entryDigests));
    }
    const pushed = await adapter.pushChanges({changes: pushPayload, deletions, expectedCursor: cursor});
    if (pushed?.cursor !== undefined) cursor = pushed.cursor;
  }

  return {
    library: merged.library,
    hashes: merged.hashes,
    entryDigests,
    cursor,
    remoteFiles,
    remoteIndex: pulled.remoteIndex || null,
    changedCount: changes.size + deletions.length,
  };
}

// Validate the whole request before any provider mutation. Keep the final index
// out of worker batches so interrupted uploads cannot advertise completion.
export function preflightUploads(changes, deletions) {
  for (const [path, bytes] of changes) {
    if (!isSyncFilePath(path) || !(bytes instanceof Uint8Array) || bytes.byteLength > MAX_ADAPTER_FILE_BYTES)
      throw Error(`Invalid upload: ${path}`);
  }
  const removed = new Set();
  for (const path of deletions) {
    if (!isLibraryDataPath(path) || changes.has(path) || removed.has(path)) throw Error(`Invalid deletion: ${path}`);
    removed.add(path);
  }
}

export function validateEncryptionHooks(encrypt, decrypt) {
  if ((encrypt !== null && typeof encrypt !== 'function') || (decrypt !== null && typeof decrypt !== 'function') || Boolean(encrypt) !== Boolean(decrypt))
    throw Error('Private encryption requires both encrypt and decrypt functions.');
}

async function runBatch(entries, write, limit = 4) {
  let next = 0, failure;
  await Promise.all(Array.from({length: Math.min(limit, entries.length)}, async () => {
    while (!failure && next < entries.length) {
      const entry = entries[next++];
      try { await write(...entry); } catch (error) { failure ||= {error}; }
    }
  }));
  if (failure) throw failure.error;
}

export async function uploadDataPhases(changes, write) {
  const rows = [...changes];
  for (const phase of [isSourcePath, isMetadataPath]) {
    const entries = rows.filter(([path]) => phase(path));
    // Large attachments can require extra buffers for native and multipart writes.
    const large = 8 * 1024 * 1024;
    await runBatch(entries.filter(([, bytes]) => bytes.length < large), write);
    await runBatch(entries.filter(([, bytes]) => bytes.length >= large), write, 1);
  }
}

export function sameUploadBytes(left, right) {
  return left instanceof Uint8Array && left.length === right.length && left.every((value, i) => value === right[i]);
}
