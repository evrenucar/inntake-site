import {base64Bytes} from './base64.js';
import {gitBlobId} from './library-archive.js';
import {libraryView, readThumbnail, readValue, writeThumbnail, writeValues} from './browser-store.js';
import {createThumbnailCache} from '../items/image-tools.js';
import {createRemoteThumbnailCache} from '../items/remote-thumbnails.js';
import {appBase, writeLibrary} from './library-schema.js';
import {saveVideoPreview} from './library-mutations.js';
import {rasterMime} from '../sharing/share-bundle.js';
import {localLinkPreviewQueue, localPlaylistQueue, localYouTubeQueue} from './library-queues.js';

const mimeTypes = {
  jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif',
  webp: 'image/webp', pdf: 'application/pdf', md: 'text/plain', txt: 'text/plain', json: 'text/plain',
};
const mimeFor = path => mimeTypes[path.split('.').at(-1).toLowerCase()] || 'application/octet-stream';

export function initBrowserLocalAssets({createLocalFetch, markdown, base = appBase, imagePaths = new Map()}) {
  if (typeof window === 'undefined') return;
  // Access the browser storage only when requested, so permission errors reach the viewer.
  let storage = {getItem: () => null};
  let youtubeQueue;
  let playlistQueue;
  let genericQueue;
  const assets = new Map(), capturedAssets = new Map(), remoteUrls = new Map();
  let loadedAssets, assetPaths = Object.create(null), loadingAssets, assetIndexReady = false;

  async function loadAssets(force = false) {
    if (loadingAssets) { await loadingAssets; if (!force) return; }
    loadingAssets = (async () => {
      const state = await readValue('state', 'assets');
      if (!force && assetIndexReady && state?.head === loadedAssets) return;
      const previous = assetPaths;
      assetPaths = state?.paths || Object.create(null);
      for (const [key, asset] of assets) if (!(asset.capturedValue && !assetPaths[asset.path]) && assetPaths[asset.path] !== asset.sha) {
        URL.revokeObjectURL(asset.url);
        assets.delete(key);
      }
      loadedAssets = state?.head;
      if (assetIndexReady && typeof window.dispatchEvent === 'function') {
        window.dispatchEvent(new CustomEvent('inntake-asset-index', {detail: {previous, current: assetPaths}}));
      }
      assetIndexReady = true;
    })();
    try { await loadingAssets; } finally { loadingAssets = null; }
  }

  async function capturedAsset(path, needBytes = false) {
    const value = imagePaths.get(path);
    if (!value) return null;
    const previous = capturedAssets.get(path);
    if (previous?.value === value && (!needBytes || previous.bytes)) return previous;
    const comma = value.indexOf(','), content = value.slice(comma + 1), chunks = [];
    let size = 0, deadline = performance.now() + 8;
    for (let i = 0; i < content.length; i += 65536) {
      const binary = atob(content.slice(i, i + 65536)), bytes = new Uint8Array(binary.length);
      for (let j = 0; j < binary.length; j++) bytes[j] = binary.charCodeAt(j);
      chunks.push(bytes);
      size += bytes.length;
      if (performance.now() >= deadline) { await new Promise(resolve => setTimeout(resolve, 0)); deadline = performance.now() + 8; }
    }
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length; }
    const asset = {value, bytes, sha: await gitBlobId(bytes), mime: value.slice(5, value.indexOf(';'))};
    capturedAssets.set(path, asset);
    return asset;
  }

  const thumbnails = createThumbnailCache({
    async assetInfo(path) {
      if (assetPaths[path]) return {sha: assetPaths[path], mime: mimeFor(path)};
      const asset = await capturedAsset(path);
      return asset && {sha: asset.sha, mime: asset.mime};
    },
    async readOriginal(path, info) {
      if (assetPaths[path] || !imagePaths.has(path)) return readValue('blobs', info?.sha || assetPaths[path]);
      const captured = await capturedAsset(path, true);
      return !info || captured?.sha === info.sha ? captured?.bytes : null;
    },
    readCached: readThumbnail,
    writeCached: writeThumbnail,
  });

  window.inntakeImageUrl = async (path, {thumbnail = true} = {}) => {
    if (!assetIndexReady) await loadAssets();
    if (!thumbnail && imagePaths.has(path) && !assetPaths[path]) return imagePaths.get(path);
    const info = assetPaths[path] || (await capturedAsset(path))?.sha;
    const capturedValue = imagePaths.get(path);
    if (!info) return null;
    const key = path + (thumbnail ? ':thumbnail' : ':original');
    const current = assets.get(key);
    if (current?.sha === info) {
      assets.delete(key);
      assets.set(key, current);
      return current.url;
    }
    const asset = await thumbnails.get(path, {thumbnail});
    if (!asset) return null;
    // The canonical file can change while a preview is rasterized. A slow old
    // result must never revoke the URL already installed by a newer request.
    const latestSha = assetPaths[path] || (imagePaths.get(path) === capturedValue ? capturedAssets.get(path)?.sha : null);
    if (latestSha !== info) return window.inntakeImageUrl(path, {thumbnail});
    const latest = assets.get(key);
    if (latest?.key === asset.key) return latest.url;
    if (latest) URL.revokeObjectURL(latest.url);
    const url = URL.createObjectURL(new Blob([asset.bytes], {type: asset.mime}));
    assets.set(key, {path, sha: info, key: asset.key, url, capturedValue: assetPaths[path] ? null : imagePaths.get(path)});
    while (assets.size > 180) {
      const oldestKey = assets.keys().next().value;
      const oldest = assets.get(oldestKey);
      if (oldest) URL.revokeObjectURL(oldest.url);
      assets.delete(oldestKey);
    }
    if (thumbnail && capturedAssets.has(path)) capturedAssets.get(path).bytes = null;
    return url;
  };

  window.inntakeLocalAssetUrl = path => window.inntakeImageUrl(path, {thumbnail: false});

  const remoteThumbnails = createRemoteThumbnailCache({
    network: window.fetch.bind(window),
    readCached: readThumbnail,
    writeCached: writeThumbnail,
  });

  const savingPreviews = new Map();
  window.inntakeSaveVideoPreview = (id, value, cached) => {
    const key = id + ':' + value;
    if (!savingPreviews.has(key)) {
      const task = (async () => {
        const record = cached || await remoteThumbnails.get(value);
        if (!record || rasterMime(record.bytes) !== record.mime) return null;
        const view = await libraryView();
        const result = await writeLibrary(view, () => saveVideoPreview(view, id, value, record));
        if (result?.changed) {
          await loadAssets(true);
          window.dispatchEvent(new Event('inntake-metadata-saved'));
        }
        return result?.path || null;
      })().finally(() => savingPreviews.delete(key));
      savingPreviews.set(key, task);
    }
    return savingPreviews.get(key);
  };
  window.inntakeRemoteThumbnailUrl = async (value, entryId) => {
    const previous = remoteUrls.get(value);
    if (previous && (navigator.onLine === false || previous.expiresAt > Date.now())) {
      remoteUrls.delete(value);
      remoteUrls.set(value, previous);
      if (entryId) void window.inntakeSaveVideoPreview(entryId, value).catch(() => {});
      return previous.url;
    }
    const record = await remoteThumbnails.get(value);
    if (!record) return null;
    if (entryId) void window.inntakeSaveVideoPreview(entryId, value, record).catch(() => {});
    const current = remoteUrls.get(value);
    if (current?.expiresAt === record.expiresAt) return current.url;
    if (current) URL.revokeObjectURL(current.url);
    const url = URL.createObjectURL(new Blob([record.bytes], {type: record.mime}));
    remoteUrls.set(value, {url, expiresAt: record.expiresAt});
    if (remoteUrls.size > 128) {
      const visible = new Set(Array.from(globalThis.document?.images || [], image => image.currentSrc || image.src));
      for (const [key, cached] of remoteUrls) {
        if (remoteUrls.size <= 128) break;
        if (key === value) continue;
        if (!visible.has(cached.url)) { URL.revokeObjectURL(cached.url); remoteUrls.delete(key); }
      }
    }
    return url;
  };

  window.inntakeLocalFetch = async (input, init) => {
    try {
      const view = await libraryView();
      storage = view;
      youtubeQueue ||= localYouTubeQueue(view, window.fetch.bind(window), {
        read: () => readValue('state', 'youtubeMetadata'),
        write: value => writeValues('state', [['youtubeMetadata', value]]),
      });
      playlistQueue ||= localPlaylistQueue(view, window.fetch.bind(window), base);
      genericQueue ||= localLinkPreviewQueue(view, window.fetch.bind(window), {
        read: () => readValue('state', 'linkPreviews'),
        write: value => writeValues('state', [['linkPreviews', value]]),
      });
      if (input === '/api/catalog') await loadAssets();
      const response = await createLocalFetch(view, window.fetch.bind(window), base, {
        metadataQueue: youtubeQueue,
        playlistQueue,
        linkPreviewQueue: genericQueue,
        imagePaths,
      })(input, init);
      const target = new URL(typeof input === 'string' || input instanceof URL ? input : input.url, base);
      const method = (init?.method ?? input?.method ?? 'GET').toUpperCase();
      if (response.ok && method === 'POST' && (target.pathname === '/api/items' || /^\/api\/items\/[0-9a-f-]{36}\/images$/.test(target.pathname) || target.pathname === '/api/restore')) {
        try { await loadAssets(true); } catch { assetIndexReady = false; }
      }
      if (input === '/api/catalog') {
        for (const [path, asset] of capturedAssets) if (imagePaths.get(path) !== asset.value) capturedAssets.delete(path);
        for (const [key, asset] of assets) if (asset.capturedValue && imagePaths.get(asset.path) !== asset.capturedValue) {
          URL.revokeObjectURL(asset.url);
          assets.delete(key);
        }
      }
      return response;
    } catch (error) {
      return Response.json({error: error.message || 'Could not open browser storage.'}, {status: 500});
    }
  };

  const documents = new Map();
  window.inntakeLocalMarkdownUrl = path => {
    try {
      if (assets.has(path + ':original')) return assets.get(path + ':original').url;
      if (imagePaths.has(path)) {
        const image = imagePaths.get(path);
        const cached = documents.get(path);
        if (cached?.image === image) return cached.url;
        if (cached) URL.revokeObjectURL(cached.url);
        const [header, base64] = image.split(',');
        const bytes = base64Bytes(base64);
        const blob = new Blob([bytes], {type: header.slice(5, -7)});
        const url = URL.createObjectURL(blob);
        documents.set(path, {url, image});
        return url;
      }
      const body = markdown(storage, path);
      if (body === null) return null;
      const cached = documents.get(path);
      if (cached?.body === body) return cached.url;
      if (cached) URL.revokeObjectURL(cached.url);
      const url = URL.createObjectURL(new Blob([body], {type: 'text/plain;charset=utf-8'}));
      documents.set(path, {body, url});
      return url;
    } catch { return null; }
  };

  window.addEventListener('pagehide', event => {
    if (event.persisted) return;
    for (const asset of assets.values()) URL.revokeObjectURL(asset.url);
    for (const remote of remoteUrls.values()) URL.revokeObjectURL(remote.url);
    remoteUrls.clear();
    assets.clear();
    capturedAssets.clear();
    youtubeQueue?.dispose();
    genericQueue?.dispose();
    playlistQueue?.dispose();
    for (const document of documents.values()) URL.revokeObjectURL(document.url);
    documents.clear();
  });
  window.addEventListener('online', () => { youtubeQueue?.resume(); playlistQueue?.resume(); genericQueue?.resume(); });
  window.addEventListener('offline', () => { playlistQueue?.pause(); genericQueue?.pause(); });
  globalThis.document?.addEventListener?.('visibilitychange', () => {
    if (!document.hidden) { youtubeQueue?.resume(); playlistQueue?.resume(); genericQueue?.resume(); }
    else { playlistQueue?.pause(); genericQueue?.pause(); }
  });
}
