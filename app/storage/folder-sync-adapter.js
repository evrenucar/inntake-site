import {
  preflightUploads, validateEncryptionHooks, uploadDataPhases, sameUploadBytes, INDEX_PATH,
  MAX_ADAPTER_FILE_BYTES, isLibraryDataPath, isMetadataPath, isSourcePath, isSyncFilePath, parseCatalogIndex,
} from './sync-adapter.js';

function assertSafePath(path) {
  if (!isSyncFilePath(path)) throw new Error(`Invalid library path: ${path}`);
  return path.split('/');
}

async function resolveDirectory(rootHandle, segments, create = false) {
  let dir = rootHandle;
  for (const part of segments) dir = await dir.getDirectoryHandle(part, {create});
  return dir;
}

export function createBrowserFolderDriver(rootHandle) {
  if (!rootHandle || typeof rootHandle.getDirectoryHandle !== 'function') {
    throw new Error('Choose a local folder handle to enable folder sync.');
  }
  async function walk(dir, prefix, out) {
    for await (const [name, handle] of dir.entries()) {
      const path = prefix ? `${prefix}/${name}` : name;
      if (handle.kind === 'directory') {
        if (name.startsWith('.') || (!prefix && !['entries', 'sources', 'collections'].includes(name))) continue;
        await walk(handle, path, out);
      } else if (handle.kind === 'file' && isSyncFilePath(path)) {
        const file = await handle.getFile();
        out.push({path, mtimeMs: file.lastModified || 0, size: file.size || 0});
      }
    }
  }
  return {
    provider: 'browser-folder',
    // Directory names alone cannot distinguish two folders on different drives.
    destination: typeof rootHandle.isSameEntry === 'function' ? rootHandle : crypto.randomUUID(),
    async listFiles() {
      const entries = [];
      await walk(rootHandle, '', entries);
      return entries.sort((a, b) => a.path.localeCompare(b.path));
    },
    async readFile(path) {
      const parts = assertSafePath(path);
      try {
        const dir = await resolveDirectory(rootHandle, parts.slice(0, -1), false);
        const handle = await dir.getFileHandle(parts.at(-1), {create: false});
        const file = await handle.getFile();
        if (file.size > MAX_ADAPTER_FILE_BYTES) throw new Error(`File exceeds size limit: ${path}`);
        return new Uint8Array(await file.arrayBuffer());
      } catch (error) {
        if (error?.name === 'NotFoundError') return null;
        throw error;
      }
    },
    async writeFile(path, bytes) {
      const parts = assertSafePath(path);
      if (!(bytes instanceof Uint8Array) || bytes.byteLength > MAX_ADAPTER_FILE_BYTES) throw new Error(`Invalid file size for ${path}`);
      const dir = await resolveDirectory(rootHandle, parts.slice(0, -1), true);
      const handle = await dir.getFileHandle(parts.at(-1), {create: true});
      const writable = await handle.createWritable();
      await writable.write(bytes);
      await writable.close();
    },
    async deleteFile(path) {
      const parts = assertSafePath(path);
      try {
        const dir = await resolveDirectory(rootHandle, parts.slice(0, -1), false);
        await dir.removeEntry(parts.at(-1));
      } catch (error) {
        if (error?.name !== 'NotFoundError') throw error;
      }
    },
  };
}

// Bridge for Tauri v2 desktop/iOS/Android (local folders and macOS/iOS iCloud Drive containers).
export function createNativeFolderDriver(bridge, {rootPath, provider = 'icloud-drive'} = {}) {
  if (!bridge || typeof bridge.invoke !== 'function') throw new Error('Native folder bridge is unavailable.');
  if (typeof rootPath !== 'string' || !rootPath.trim()) throw new Error('Native folder rootPath is required.');
  return {
    provider,
    destination: rootPath,
    async listFiles() {
      const rows = await bridge.invoke('inntake_fs_list', {rootPath, provider});
      return (Array.isArray(rows) ? rows : [])
        .filter(row => isSyncFilePath(row?.path))
        .map(row => ({path: row.path, mtimeMs: Number(row.mtimeMs) || 0, size: Number(row.size) || 0}))
        .sort((a, b) => a.path.localeCompare(b.path));
    },
    async readFile(path) {
      assertSafePath(path);
      const raw = await bridge.invoke('inntake_fs_read', {rootPath, provider, path});
      if (raw === null || raw === undefined) return null;
      const bytes = raw instanceof Uint8Array ? raw : new Uint8Array(raw);
      if (bytes.byteLength > MAX_ADAPTER_FILE_BYTES) throw new Error(`File exceeds size limit: ${path}`);
      return bytes;
    },
    async writeFile(path, bytes) {
      assertSafePath(path);
      if (!(bytes instanceof Uint8Array) || bytes.byteLength > MAX_ADAPTER_FILE_BYTES) throw new Error(`Invalid file size for ${path}`);
      await bridge.invoke('inntake_fs_write', {rootPath, provider, path, bytes: Array.from(bytes)});
    },
    async deleteFile(path) {
      assertSafePath(path);
      await bridge.invoke('inntake_fs_delete', {rootPath, provider, path});
    },
    watch(onChange) {
      if (typeof bridge.listen !== 'function') return () => {};
      return bridge.listen('inntake_fs_changed', payload => {
        if (!payload?.rootPath || payload.rootPath === rootPath) onChange(payload);
      });
    },
  };
}

function cursorMap(cursor) {
  if (!cursor || typeof cursor !== 'string') return new Map();
  try {
    const parsed = JSON.parse(cursor);
    return parsed && typeof parsed === 'object' ? new Map(Object.entries(parsed)) : new Map();
  } catch {
    return new Map();
  }
}

function serializeCursor(entries) {
  const map = {};
  for (const entry of entries) map[entry.path] = `${entry.mtimeMs}:${entry.size}`;
  return JSON.stringify(map);
}

function checkFolderChanges(previous, current, written, removed = new Set()) {
  const before = cursorMap(previous), after = cursorMap(current);
  for (const path of new Set([...before.keys(), ...after.keys(), ...written])) {
    const changed = removed.has(path) ? after.has(path) :
      written.has(path) ? !after.has(path) : before.get(path) !== after.get(path);
    if (changed) throw Error('The folder changed while syncing. Sync again to review the latest files.');
  }
}

export function createFolderSyncAdapter({driver, encrypt = null, decrypt = null} = {}) {
  validateEncryptionHooks(encrypt, decrypt);
  if (!driver || typeof driver.listFiles !== 'function' || typeof driver.readFile !== 'function' ||
      typeof driver.writeFile !== 'function' || typeof driver.deleteFile !== 'function') {
    throw new Error('Folder sync adapter requires a valid filesystem driver.');
  }

  async function readDecoded(path) {
    let bytes = await driver.readFile(path);
    if (!bytes) return null;
    if (decrypt) bytes = await decrypt(bytes, path);
    return bytes;
  }

  async function writeEncoded(path, bytes, sizes) {
    if (!(bytes instanceof Uint8Array) || bytes.byteLength > MAX_ADAPTER_FILE_BYTES) throw Error(`Invalid upload: ${path}`);
    const compare = !sizes || (sizes.has(path) && (decrypt || sizes.get(path) === bytes.length));
    if (compare && sameUploadBytes(await readDecoded(path), bytes)) return false;
    const payload = encrypt ? await encrypt(bytes, path) : bytes;
    if (!(payload instanceof Uint8Array) || payload.byteLength > MAX_ADAPTER_FILE_BYTES) throw Error(`Invalid encrypted upload: ${path}`);
    await driver.writeFile(path, payload);
    return true;
  }

  return {
    kind: driver.provider === 'icloud-drive' ? 'icloud-drive' : 'folder',
    getDestination: () => driver.destination,
    capabilities: Object.freeze({
      privateEncryption: Boolean(encrypt && decrypt),
      publicEncryptedShares: false,
      lazyBlobs: true,
      incrementalCursor: true,
      nativeWatch: typeof driver.watch === 'function',
    }),

    async pullChanges({cursor = null, includeBlobs = false} = {}) {
      const previous = cursorMap(cursor);
      const listing = await driver.listFiles();
      const nextCursor = serializeCursor(listing);
      const currentPaths = new Set(listing.map(entry => entry.path));
      const deletedPaths = [];
      for (const path of previous.keys()) {
        if (!currentPaths.has(path) && isLibraryDataPath(path)) deletedPaths.push(path);
      }

      const files = new Map(), changedSources = new Set();
      let remoteIndex = null;
      let changedCount = deletedPaths.length;
      for (const entry of listing) {
        const stamp = `${entry.mtimeMs}:${entry.size}`;
        if (previous.get(entry.path) === stamp) continue;
        changedCount++;
        if (isSourcePath(entry.path)) changedSources.add(entry.path);
        if (entry.path === INDEX_PATH) {
          const indexBytes = await readDecoded(INDEX_PATH);
          if (indexBytes) remoteIndex = parseCatalogIndex(indexBytes);
          continue;
        }
        if (!includeBlobs && !isMetadataPath(entry.path)) continue;
        const bytes = await readDecoded(entry.path);
        if (!bytes) throw Error('A file moved during sync. Check the folder and sync again.');
        files.set(entry.path, bytes);
      }
      return {cursor: nextCursor, unchanged: changedCount === 0, files, deletedPaths, remoteIndex, currentPaths, changedSources};
    },

    async pushChanges({changes = new Map(), deletions = [], expectedCursor} = {}) {
      preflightUploads(changes, deletions);
      const initial = expectedCursor ? await driver.listFiles() : null;
      if (initial && serializeCursor(initial) !== expectedCursor) {
        throw new Error('The folder changed while syncing. Sync again to review the latest files.');
      }
      const sizes = initial && new Map(initial.map(row => [row.path, row.size]));
      const written = new Set();
      const write = async (path, bytes) => { if (await writeEncoded(path, bytes, sizes)) written.add(path); };
      await uploadDataPhases(changes, write);
      for (const path of deletions) {
        if (!isLibraryDataPath(path)) throw new Error(`Refused invalid deletion: ${path}`);
        await driver.deleteFile(path);
      }
      let cursor = serializeCursor(await driver.listFiles());
      if (expectedCursor) checkFolderChanges(expectedCursor, cursor, written, new Set(deletions));
      if (changes.has(INDEX_PATH)) {
        const beforeIndex = cursor;
        written.clear();
        await write(INDEX_PATH, changes.get(INDEX_PATH));
        cursor = serializeCursor(await driver.listFiles());
        // A peer may have edited a different file while we published the index.
        if (expectedCursor) checkFolderChanges(beforeIndex, cursor, written);
      }
      return {cursor};
    },

    async readBlob(path) {
      if (!isLibraryDataPath(path)) throw new Error(`Invalid blob path: ${path}`);
      return readDecoded(path);
    },

    async writeBlob(path, bytes) {
      if (!isLibraryDataPath(path)) throw new Error(`Invalid blob path: ${path}`);
      await writeEncoded(path, bytes);
    },

    watch(onChange) {
      return typeof driver.watch === 'function' ? driver.watch(onChange) : () => {};
    },
  };
}
