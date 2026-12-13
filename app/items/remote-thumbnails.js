import {compactCaptureImage} from './image-tools.js';

const maximumDownload = 2 * 1024 * 1024;
const maximumCached = 512 * 1024;
const lifetime = 7 * 24 * 60 * 60 * 1000;
const imageTypes = new Set(['image/jpeg', 'image/png', 'image/webp']);

export function youtubeThumbnailUrl(value) {
  let url;
  try { url = new URL(value); } catch { return null; }
  if (url.protocol !== 'https:' || url.hostname !== 'i.ytimg.com' || url.port || url.username || url.password || url.search || url.hash) return null;
  return /^\/(?:vi\/[A-Za-z0-9_-]{11}\/(?:default|mqdefault|hqdefault|sddefault|maxresdefault|[0-3])\.jpg|vi_webp\/[A-Za-z0-9_-]{11}\/(?:default|mqdefault|hqdefault|sddefault|maxresdefault|[0-3])\.webp)$/.test(url.pathname) ? url.href : null;
}

function imageBytes(bytes, mime) {
  return bytes instanceof Uint8Array && bytes.length > 0 && (
    mime === 'image/jpeg' && bytes[0] === 255 && bytes[1] === 216 ||
    mime === 'image/png' && bytes.length >= 8 && bytes[0] === 137 && bytes[1] === 80 && bytes[2] === 78 && bytes[3] === 71 ||
    mime === 'image/webp' && bytes.length >= 12 && String.fromCharCode(...bytes.subarray(0, 4)) === 'RIFF' && String.fromCharCode(...bytes.subarray(8, 12)) === 'WEBP'
  );
}

export async function thumbnailCacheKey(url) {
  // Domain separation keeps URL-derived keys distinct from original Git blobs.
  const digest = await crypto.subtle.digest('SHA-1', new TextEncoder().encode('inntake-remote-thumbnail-v1:' + url));
  return 'thumbnail:v1:' + [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, '0')).join('');
}

export function createRemoteThumbnailCache({network = globalThis.fetch?.bind(globalThis), readCached, writeCached,
  online = () => globalThis.navigator?.onLine !== false, now = Date.now, compact = compactCaptureImage} = {}) {
  const pending = new Map(), failures = new Map(), waiting = [];
  let active = 0;
  async function bounded(work) {
    if (active >= 2) await new Promise(resolve => waiting.push(resolve));
    else active++;
    try { return await work(); }
    finally { if (waiting.length) waiting.shift()(); else active--; }
  }
  async function download(url, key) {
    if (!online()) return null;
    const controller = new AbortController(), timer = setTimeout(() => controller.abort(), 8000);
    try {
      const response = await network(url, {mode: 'cors', credentials: 'omit', redirect: 'error',
        referrerPolicy: 'no-referrer', signal: controller.signal});
      const mime = response.headers.get('content-type')?.split(';')[0].trim().toLowerCase();
      if (!response.ok || ['opaque', 'opaqueredirect'].includes(response.type) || !imageTypes.has(mime) ||
          Number(response.headers.get('content-length')) > maximumDownload) { await response.body?.cancel(); return null; }
      const reader = response.body.getReader(), chunks = [];
      let size = 0;
      while (true) {
        const row = await reader.read();
        if (row.done) break;
        size += row.value.byteLength;
        if (size > maximumDownload) { await reader.cancel(); return null; }
        chunks.push(row.value);
      }
      const original = new Blob(chunks, {type: mime});
      const preview = await compact(original, {minBytes: 0, maxEdge: 480, quality: .8});
      const bytes = new Uint8Array(await preview.arrayBuffer());
      if (!imageBytes(bytes, preview.type)) return null;
      const record = {kind: 'remote-thumbnail', bytes, mime: preview.type, expiresAt: now() + lifetime};
      // A small CDN image can already be a better preview than a re-encode.
      // Its device-only cache is bounded by the same derivative LRU.
      if (bytes.length <= maximumCached) { try { await writeCached(key, record); } catch {} }
      failures.delete(key);
      return {key, ...record};
    } catch { return null; }
    finally { clearTimeout(timer); }
  }
  return {
    async get(value) {
      const url = youtubeThumbnailUrl(value);
      if (!url) return null;
      const key = await thumbnailCacheKey(url);
      let record;
      try { record = await readCached(key); } catch {}
      const valid = record?.kind === 'remote-thumbnail' && record.bytes?.length <= maximumCached && imageTypes.has(record.mime) &&
        imageBytes(record.bytes, record.mime) && Number.isFinite(record.expiresAt);
      const stale = valid ? {key, ...record} : null;
      if (valid && (!online() || record.expiresAt > now())) return stale;
      const cooling = Number.isFinite(record?.retryAt) && record.retryAt > now() && record.retryAt <= now() + 60000;
      if (cooling || failures.get(key) > now()) return stale;
      if (!online()) return null;
      if (pending.has(key)) return pending.get(key);
      if (pending.size >= 32) return null;
      const work = bounded(async () => {
        const result = await download(url, key);
        if (result) return result;
        if (online()) {
          const retryAt = now() + 60000;
          failures.set(key, retryAt);
          while (failures.size > 128) failures.delete(failures.keys().next().value);
          const unavailable = valid ? {...record, retryAt} : {kind: 'remote-thumbnail-unavailable', bytes: new Uint8Array(), retryAt};
          try { await writeCached(key, unavailable); } catch {}
        }
        return stale;
      });
      pending.set(key, work);
      try { return await work; } finally { pending.delete(key); }
    },
  };
}
