import {
  preflightUploads, validateEncryptionHooks, uploadDataPhases, sameUploadBytes, INDEX_PATH,
  MAX_ADAPTER_FILE_BYTES, isLibraryDataPath, isMetadataPath, isSyncFilePath, parseCatalogIndex,
} from './sync-adapter.js';
import {boundedBytes, sealShare} from '../sharing/share-bundle.js';
import {DRIVE_API, FILE_ID_PATTERN, SHARE_ID_PATTERN, makeDriveShareUrl} from '../sharing/drive-share.js';
export {fetchPublicDriveShare} from '../sharing/drive-share.js';

export const DRIVE_SCOPE = 'https://www.googleapis.com/auth/drive.file';
const DRIVE_UPLOAD = 'https://www.googleapis.com/upload/drive/v3';
const FOLDER_MIME = 'application/vnd.google-apps.folder';
const encoder = new TextEncoder();

function escapeQuery(value) {
  return String(value).replace(/\\/g, '\\\\').replace(/'/g, "\\'");
}

function buildMultipart(metadata, bytes, mime = 'application/octet-stream') {
  const boundary = 'inntake_' + crypto.randomUUID().replace(/-/g, '');
  const head = encoder.encode(
    `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(metadata)}\r\n` +
    `--${boundary}\r\nContent-Type: ${mime}\r\n\r\n`
  );
  const tail = encoder.encode(`\r\n--${boundary}--`);
  const body = new Uint8Array(head.length + bytes.length + tail.length);
  body.set(head, 0);
  body.set(bytes, head.length);
  body.set(tail, head.length + bytes.length);
  return {boundary, body};
}

function mimeForPath(path) {
  if (path.endsWith('.md')) return 'text/markdown; charset=utf-8';
  if (path.endsWith('.json')) return 'application/json; charset=utf-8';
  if (path.endsWith('.pdf')) return 'application/pdf';
  if (path.endsWith('.png')) return 'image/png';
  if (path.endsWith('.jpg') || path.endsWith('.jpeg')) return 'image/jpeg';
  if (path.endsWith('.webp')) return 'image/webp';
  if (path.endsWith('.gif')) return 'image/gif';
  return 'application/octet-stream';
}

export function createGoogleDriveAdapter({
  getAccessToken,
  rootFolderName = 'Inntake Library',
  rootFolderId = null,
  network = globalThis.fetch?.bind(globalThis),
  encrypt = null,
  decrypt = null,
} = {}) {
  validateEncryptionHooks(encrypt, decrypt);
  if (typeof getAccessToken !== 'function') throw new Error('Google Drive adapter requires getAccessToken().');
  let resolvedRootId = rootFolderId;
  const folderIds = new Map();
  const folderPrefixes = new Map();
  const pathToMeta = new Map();
  const idToPath = new Map();
  let indexedCursor = null;

  async function api(url, {method = 'GET', headers = {}, body, raw = false} = {}) {
    if (!url.startsWith(DRIVE_API + '/') && !url.startsWith(DRIVE_UPLOAD + '/')) {
      throw new Error('Blocked non-Google Drive request.');
    }
    const token = await getAccessToken();
    if (typeof token !== 'string' || !token.trim()) throw Object.assign(new Error('Google Drive sign-in required.'), {authRequired: true});
    const response = await network(url, {
      method,
      cache: 'no-store',
      credentials: 'omit',
      redirect: 'error',
      referrerPolicy: 'no-referrer',
      headers: {Authorization: 'Bearer ' + token.trim(), ...headers},
      ...(body !== undefined ? {body} : {}),
    });
    if (!response.ok) {
      const error = new Error(`Google Drive request failed (${response.status}).`);
      error.status = response.status;
      error.authRequired = response.status === 401;
      error.retryAfter = response.status === 429 ? (Number(response.headers?.get?.('retry-after')) * 1000 || 5000) : 0;
      throw error;
    }
    if (response.status === 204) return null;
    if (raw) return boundedBytes(response, MAX_ADAPTER_FILE_BYTES);
    return response.json();
  }

  function requirePrivate(file) {
    if (file?.trashed || file?.shared || file?.ownedByMe === false) {
      throw new Error('Use a private Google Drive folder you own. Check its sharing settings before syncing.');
    }
  }

  async function findOrCreateFolder(name, parentId = null) {
    const cacheKey = (parentId || 'root') + '/' + name;
    if (folderIds.has(cacheKey)) return folderIds.get(cacheKey);
    const parentClause = ` and '${escapeQuery(parentId || 'root')}' in parents`;
    const q = `name='${escapeQuery(name)}' and mimeType='${FOLDER_MIME}' and trashed=false${parentClause}`;
    const found = await api(`${DRIVE_API}/files?q=${encodeURIComponent(q)}&fields=nextPageToken,files(id,name,shared,ownedByMe)&pageSize=10`);
    if (found?.nextPageToken || found?.files?.length > 1) throw Error('More than one Drive folder is named ' + name + '. Choose a unique folder name.');
    if (found?.files?.length) {
      requirePrivate(found.files[0]);
      folderIds.set(cacheKey, found.files[0].id);
      return found.files[0].id;
    }
    const created = await api(`${DRIVE_API}/files?fields=id`, {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({name, mimeType: FOLDER_MIME, parents: [parentId || 'root']}),
    });
    folderIds.set(cacheKey, created.id);
    return created.id;
  }

  async function ensureRoot() {
    if (!resolvedRootId) resolvedRootId = await findOrCreateFolder(rootFolderName, null);
    folderPrefixes.set(resolvedRootId, '');
    return resolvedRootId;
  }

  async function ensureParentFolder(path) {
    let parentId = await ensureRoot();
    let prefix = '';
    const parts = path.split('/').slice(0, -1);
    for (const segment of parts) {
      parentId = await findOrCreateFolder(segment, parentId);
      prefix = prefix ? `${prefix}/${segment}` : segment;
      folderPrefixes.set(parentId, prefix);
    }
    return parentId;
  }

  function rememberFile(path, meta) {
    requirePrivate(meta);
    if (pathToMeta.has(path) && pathToMeta.get(path).id !== meta.id) {
      throw new Error('Multiple Google Drive files match ' + path + '. Resolve the duplicates before syncing.');
    }
    pathToMeta.set(path, meta);
    idToPath.set(meta.id, path);
  }

  function forgetFile(path) {
    const existing = pathToMeta.get(path);
    if (existing) idToPath.delete(existing.id);
    pathToMeta.delete(path);
  }

  async function listFolderTree(folderId, prefix = '') {
    let pageToken = '';
    do {
      const q = `'${escapeQuery(folderId)}' in parents and trashed=false`;
      const query = `q=${encodeURIComponent(q)}&fields=nextPageToken,files(id,name,mimeType,md5Checksum,modifiedTime,size,appProperties,shared,ownedByMe)&pageSize=200` +
        (pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : '');
      const page = await api(`${DRIVE_API}/files?${query}`);
      for (const file of page?.files || []) {
        if (file.mimeType === FOLDER_MIME) {
          requirePrivate(file);
          if (folderIds.has(`${folderId}/${file.name}`) && folderIds.get(`${folderId}/${file.name}`) !== file.id) {
            throw Error('Duplicate Google Drive folder. Resolve the duplicate before syncing.');
          }
          const nextPrefix = prefix ? `${prefix}/${file.name}` : file.name;
          folderIds.set(`${folderId}/${file.name}`, file.id);
          folderPrefixes.set(file.id, nextPrefix);
          await listFolderTree(file.id, nextPrefix);
          continue;
        }
        const path = file.appProperties?.inntakePath || (prefix ? `${prefix}/${file.name}` : file.name);
        if (isSyncFilePath(path)) rememberFile(path, file);
      }
      pageToken = page?.nextPageToken || '';
    } while (pageToken);
  }

  async function downloadFile(fileId, path) {
    let bytes = await api(`${DRIVE_API}/files/${encodeURIComponent(fileId)}?alt=media`, {raw: true});
    if (bytes.byteLength > MAX_ADAPTER_FILE_BYTES) throw new Error(`File exceeds size limit: ${path}`);
    if (decrypt) bytes = await decrypt(bytes, path);
    return bytes;
  }

  async function uploadFile(path, bytes) {
    if (!isSyncFilePath(path)) throw new Error(`Unsupported library path: ${path}`);
    if (!(bytes instanceof Uint8Array) || bytes.byteLength > MAX_ADAPTER_FILE_BYTES) throw new Error(`Invalid file size for ${path}`);
    const existing = pathToMeta.get(path);
    const compare = existing?.id && (decrypt || existing.size == null || Number(existing.size) === bytes.length);
    if (compare && sameUploadBytes(await downloadFile(existing.id, path), bytes)) return existing.id;
    const payload = encrypt ? await encrypt(bytes, path) : bytes;
    if (!(payload instanceof Uint8Array) || payload.byteLength > MAX_ADAPTER_FILE_BYTES) throw Error(`Invalid encrypted upload: ${path}`);
    const mime = encrypt ? 'application/octet-stream' : mimeForPath(path);
    if (existing?.id) {
      const updated = await api(`${DRIVE_UPLOAD}/files/${encodeURIComponent(existing.id)}?uploadType=media&fields=id,name,md5Checksum,modifiedTime,size`, {
        method: 'PATCH',
        headers: {'Content-Type': mime},
        body: payload,
      });
      rememberFile(path, {...existing, ...updated});
      return updated.id;
    }
    const parentId = await ensureParentFolder(path);
    const name = path.split('/').at(-1);
    const {boundary, body} = buildMultipart({
      name,
      parents: [parentId],
      appProperties: {inntakePath: path},
    }, payload, mime);
    const created = await api(`${DRIVE_UPLOAD}/files?uploadType=multipart&fields=id,name,md5Checksum,modifiedTime,size,appProperties`, {
      method: 'POST',
      headers: {'Content-Type': `multipart/related; boundary=${boundary}`},
      body,
    });
    rememberFile(path, created);
    return created.id;
  }

  // Only modify a public snapshot created by this app, never a private library file.
  async function checkShare(fileId, shareId) {
    if (!FILE_ID_PATTERN.test(fileId)) throw Error('Invalid Drive share file ID.');
    const file = await api(`${DRIVE_API}/files/${fileId}?fields=id,ownedByMe,trashed,appProperties,resourceKey,permissions(type,role)`);
    const marker = file.appProperties?.inntakePublicShare;
    if (!file.ownedByMe || file.trashed || !SHARE_ID_PATTERN.test(marker || '') || (shareId && shareId !== marker)) {
      throw Error('This file does not match your Google Drive share. Reconnect the original account.');
    }
    return file;
  }

  return {
    kind: 'google-drive',
    getDestination: ensureRoot,
    scope: DRIVE_SCOPE,
    capabilities: Object.freeze({
      privateEncryption: Boolean(encrypt && decrypt),
      publicEncryptedShares: true,
      lazyBlobs: true,
      incrementalCursor: true,
    }),

    async pullChanges({cursor = null, includeBlobs = false} = {}) {
      const rootId = await ensureRoot();
      const root = await api(`${DRIVE_API}/files/${encodeURIComponent(rootId)}?fields=id,shared,ownedByMe,trashed`);
      requirePrivate(root);
      const files = new Map();
      const deletedPaths = [];
      let remoteIndex = null;

      // The changes token survives a reload, but the path-to-file-ID map does not.
      // Rebuild it before any update so an existing file is patched in place.
      if (!cursor || cursor !== indexedCursor) {
        indexedCursor = null;
        const start = await api(`${DRIVE_API}/changes/startPageToken`);
        pathToMeta.clear();
        idToPath.clear();
        folderPrefixes.clear();
        folderPrefixes.set(rootId, '');
        folderIds.clear();
        await listFolderTree(rootId);
        if (pathToMeta.has(INDEX_PATH)) {
          remoteIndex = parseCatalogIndex(await downloadFile(pathToMeta.get(INDEX_PATH).id, INDEX_PATH));
        }
        for (const [path, meta] of pathToMeta) {
          if (path === INDEX_PATH) continue;
          if (!includeBlobs && !isMetadataPath(path)) continue;
          files.set(path, await downloadFile(meta.id, path));
        }
        indexedCursor = start.startPageToken;
        return {cursor: start.startPageToken, fullSnapshot: true, unchanged: false, files, deletedPaths, remoteIndex};
      }

      indexedCursor = null;
      let token = cursor;
      let nextCursor = cursor;
      let changedCount = 0;
      while (token) {
        const page = await api(
          `${DRIVE_API}/changes?pageToken=${encodeURIComponent(token)}&fields=nextPageToken,newStartPageToken,changes(fileId,removed,file(id,name,mimeType,parents,trashed,md5Checksum,modifiedTime,size,appProperties,shared,ownedByMe))`
        );
        for (const change of page?.changes || []) {
          const knownPath = idToPath.get(change.fileId);
          const file = change.file;
          if (folderPrefixes.has(change.fileId)) return this.pullChanges({cursor: null, includeBlobs});
          if (change.removed || file?.trashed) {
            if (knownPath) {
              forgetFile(knownPath);
              if (isLibraryDataPath(knownPath)) deletedPaths.push(knownPath);
              changedCount++;
            }
            continue;
          }
          const parentPrefix = file?.parents?.map(id => folderPrefixes.get(id)).find(p => p !== undefined);
          // The Drive changes feed also includes files in other libraries.
          if (parentPrefix === undefined) {
            if (knownPath) return this.pullChanges({cursor: null, includeBlobs});
            continue;
          }
          if (file?.mimeType === FOLDER_MIME) {
            return this.pullChanges({cursor: null, includeBlobs});
          }
          const inferredPath = parentPrefix !== undefined && file?.name ? (parentPrefix ? `${parentPrefix}/${file.name}` : file.name) : null;
          const path = file?.appProperties?.inntakePath || knownPath || inferredPath;
          if (!path || !isSyncFilePath(path)) continue;
          requirePrivate(file);
          const prev = pathToMeta.get(path);
          if (prev?.id === file.id && prev.md5Checksum && prev.md5Checksum === file.md5Checksum) continue;
          rememberFile(path, file);
          changedCount++;
          if (path === INDEX_PATH) remoteIndex = parseCatalogIndex(await downloadFile(file.id, path));
          else if (includeBlobs || isMetadataPath(path)) files.set(path, await downloadFile(file.id, path));
        }
        if (page?.newStartPageToken) nextCursor = page.newStartPageToken;
        token = page?.nextPageToken || '';
      }
      indexedCursor = nextCursor;
      return {cursor: nextCursor, unchanged: changedCount === 0, files, deletedPaths, remoteIndex};
    },

    async pushChanges({changes = new Map(), deletions = [], expectedCursor} = {}) {
      preflightUploads(changes, deletions);
      await ensureRoot();
      // Resolve folders sequentially before workers create files under them.
      for (const path of changes.keys()) if (!pathToMeta.has(path)) await ensureParentFolder(path);
      await uploadDataPhases(changes, uploadFile);
      for (const path of deletions) {
        if (!isLibraryDataPath(path)) throw new Error(`Refused invalid deletion: ${path}`);
        const existing = pathToMeta.get(path);
        if (existing?.id) {
          await api(`${DRIVE_API}/files/${encodeURIComponent(existing.id)}`, {method: 'DELETE'});
          forgetFile(path);
        }
      }
      if (changes.has(INDEX_PATH)) await uploadFile(INDEX_PATH, changes.get(INDEX_PATH));
      // Revisit changes during upload, including writes from other devices.
      if (expectedCursor) return {cursor: expectedCursor};
      const start = await api(`${DRIVE_API}/changes/startPageToken`);
      return {cursor: start.startPageToken};
    },

    async readBlob(path) {
      if (!isLibraryDataPath(path)) throw new Error(`Invalid blob path: ${path}`);
      if (!pathToMeta.has(path)) await listFolderTree(await ensureRoot());
      const meta = pathToMeta.get(path);
      return meta?.id ? downloadFile(meta.id, path) : null;
    },

    async writeBlob(path, bytes) {
      return uploadFile(path, bytes);
    },

    // Public Drive shares are always client-side E2EE and stored outside the private folder.
    async publishPublicShare({snapshot, shareId, key, existingFileId = null, baseUrl, beforeSharing, beforeWrite}) {
      if (!SHARE_ID_PATTERN.test(shareId)) throw Error('Invalid share ID.');
      const sealed = await sealShare(snapshot, key, shareId);
      let file;
      if (existingFileId) {
        file = await checkShare(existingFileId, shareId);
        await beforeWrite?.();
        await api(`${DRIVE_UPLOAD}/files/${file.id}?uploadType=media&fields=id`, {
          method: 'PATCH', headers: {'Content-Type': 'application/octet-stream'}, body: sealed,
        });
      } else {
        const {boundary, body} = buildMultipart({
          name: `inntake-share-${shareId}.bin`,
          appProperties: {inntakePublicShare: shareId},
        }, sealed, 'application/octet-stream');
        await beforeWrite?.();
        file = await api(`${DRIVE_UPLOAD}/files?uploadType=multipart&fields=id,resourceKey`, {
          method: 'POST', headers: {'Content-Type': `multipart/related; boundary=${boundary}`}, body,
        });
        // Keep the link recoverable if the permissions request is interrupted.
        await beforeSharing?.(file.id);
      }
      if (!file.permissions?.some(p => p.type === 'anyone' && p.role === 'reader')) {
        await beforeWrite?.();
        await api(`${DRIVE_API}/files/${file.id}/permissions`, {
          method: 'POST', headers: {'Content-Type': 'application/json'},
          body: JSON.stringify({role: 'reader', type: 'anyone', allowFileDiscovery: false}),
        });
        file = await checkShare(file.id, shareId);
      }
      const reference = {fileId: file.id, shareId, resourceKey: file.resourceKey};
      return {...reference, bytes: sealed.byteLength, url: baseUrl ? makeDriveShareUrl(baseUrl, reference, key) : ''};
    },

    async revokePublicShare({fileId, shareId}) {
      await checkShare(fileId, shareId);
      await api(`${DRIVE_API}/files/${fileId}`, {method: 'DELETE'});
      return {revoked: true};
    },
  };
}
