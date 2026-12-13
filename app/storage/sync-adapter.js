import {decodeWorkspace, encodeWorkspace} from '../github/github-codec.js';
import {mergeLibraries} from '../github/github-sync.js';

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
  const merged = await merge(localLibrary, decodedRemote, priorState?.hashes || {}, resolutions);
  if (merged.conflicts) return {conflicts: merged.conflicts, cursor: pulled.cursor ?? priorState?.cursor ?? null};

  const changes = encodeWorkspace(merged.library, remoteFiles, decodedRemote);
  const mergedIds = new Set(merged.library.items.map(item => item.id));
  const deletions = [];
  for (const path of remoteFiles.keys()) {
    const match = /^entries\/([0-9a-f-]{36})\.md$/.exec(path);
    if (match && !mergedIds.has(match[1])) deletions.push(path);
  }

  let cursor = pulled.cursor ?? priorState?.cursor ?? null;
  if (changes.size || deletions.length) {
    const pushPayload = new Map(changes);
    for (const [path, bytes] of changes) remoteFiles.set(path, bytes);
    for (const path of deletions) remoteFiles.delete(path);
    if (writeIndex) {
      const hashes = {};
      for (const [path, bytes] of remoteFiles) {
        if (entryPattern.test(path)) hashes[path] = await sha256Hex(bytes);
      }
      pushPayload.set(INDEX_PATH, buildCatalogIndex(merged.library, hashes));
    }
    const pushed = await adapter.pushChanges({changes: pushPayload, deletions, expectedCursor: cursor});
    if (pushed?.cursor !== undefined) cursor = pushed.cursor;
  }

  return {
    library: merged.library,
    hashes: merged.hashes,
    cursor,
    remoteFiles,
    remoteIndex: pulled.remoteIndex || null,
    changedCount: changes.size + deletions.length,
  };
}
