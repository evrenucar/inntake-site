// Derived previews are disposable browser cache entries, never library files.
const editableTypes = new Set(['image/png', 'image/jpeg', 'image/webp']);
const previewTypes = new Set([...editableTypes, 'image/gif', 'image/avif']);
const thumbnailPrefix = 'thumbnail:v1:';

function createCanvas(width, height) {
  if (typeof OffscreenCanvas === 'function') return new OffscreenCanvas(width, height);
  const canvas = document.createElement('canvas');
  canvas.width = width; canvas.height = height;
  return canvas;
}

async function decodeImage(blob) {
  if (typeof createImageBitmap === 'function') return createImageBitmap(blob);
  if (typeof Image !== 'function') throw Error('Image decoding is unavailable.');
  const url = URL.createObjectURL(blob), image = new Image();
  try {
    await new Promise((resolve, reject) => {
      image.onload = resolve;
      image.onerror = () => reject(Error('Could not decode this image.'));
      image.src = url;
    });
    return {width: image.naturalWidth, height: image.naturalHeight, image,
      close: () => URL.revokeObjectURL(url)};
  } catch (error) { URL.revokeObjectURL(url); throw error; }
}

async function raster(blob, {maxEdge, quality, decode = decodeImage, canvas = createCanvas}) {
  const bitmap = await decode(blob);
  let target;
  try {
    if (!(bitmap.width > 0 && bitmap.height > 0)) throw Error('Invalid image dimensions.');
    const scale = Math.min(1, maxEdge / Math.max(bitmap.width, bitmap.height));
    const width = Math.max(1, Math.round(bitmap.width * scale));
    const height = Math.max(1, Math.round(bitmap.height * scale));
    target = canvas(width, height);
    const context = target.getContext('2d');
    if (!context) throw Error('Image conversion is unavailable.');
    context.drawImage(bitmap.image || bitmap, 0, 0, width, height);
    const compact = target.convertToBlob
      ? await target.convertToBlob({type: 'image/webp', quality})
      : await new Promise(resolve => target.toBlob(resolve, 'image/webp', quality));
    if (!compact || !editableTypes.has(compact.type)) throw Error('Image conversion failed.');
    return {blob: compact, width, height, scaled: scale < 1};
  } finally {
    // Release raster backing stores promptly on memory-constrained phones.
    if (target) { target.width = 1; target.height = 1; }
    bitmap.close?.();
  }
}

async function animated(blob) {
  if (blob.type === 'image/gif') return true;
  // Preserve animated WebP and APNG too; only new still captures are compacted.
  const bytes = new Uint8Array(await blob.slice(0, 65536).arrayBuffer());
  if (blob.type === 'image/webp') {
    return bytes.length > 20 && String.fromCharCode(...bytes.subarray(12, 16)) === 'VP8X' && Boolean(bytes[20] & 2);
  }
  if (blob.type === 'image/png') {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    for (let offset = 8; offset + 8 <= bytes.length;) {
      const size = view.getUint32(offset);
      const kind = String.fromCharCode(...bytes.subarray(offset + 4, offset + 8));
      if (kind === 'acTL') return true;
      if (kind === 'IDAT') return false;
      // An animation control chunk can follow a large ancillary chunk. When
      // the bounded header scan cannot establish a still PNG, keep the file.
      if (size > bytes.length - offset - 12) return true;
      offset += size + 12;
    }
  }
  return false;
}

export async function compactCaptureImage(file, {minBytes = 600000, maxEdge = 1800, quality = .86,
  decode, canvas} = {}) {
  if (!editableTypes.has(file.type) || file.size <= minBytes) return file;
  try {
    if (await animated(file)) return file;
    const {blob} = await raster(file, {maxEdge, quality, decode, canvas});
    return blob.size < file.size ? blob : file;
  } catch { return file; } // Optional compression must not make a valid capture fail.
}

function validThumbnail(value, sha) {
  return value?.sourceSha === sha && value.bytes instanceof Uint8Array && value.bytes.length > 0 &&
    value.bytes.length <= 2 * 1024 * 1024 && editableTypes.has(value.mime) &&
    Number.isInteger(value.width) && value.width > 0 && value.width <= 480 &&
    Number.isInteger(value.height) && value.height > 0 && value.height <= 480;
}

export function createThumbnailCache({assetInfo, readOriginal, readCached, writeCached, decode, canvas,
  concurrency = 2} = {}) {
  const pending = new Map(), waiting = [];
  let active = 0;
  const limit = Math.max(1, Math.min(2, concurrency));
  async function bounded(work) {
    if (active >= limit) await new Promise(resolve => waiting.push(resolve));
    else active++;
    try { return await work(); }
    finally {
      // Transfer an occupied slot directly to a waiter; a new request cannot steal it.
      if (waiting.length) waiting.shift()();
      else active--;
    }
  }
  async function original(path, info) {
    // Read the same immutable Git object that the cache key describes, even if
    // a sync changes this path while thumbnail work is queued.
    const bytes = await readOriginal(path, info);
    return bytes instanceof Uint8Array && bytes.length
      ? {key: 'original:' + info.sha, bytes, mime: info.mime} : null;
  }
  return {
    async get(path, {thumbnail = true} = {}) {
      const info = await assetInfo(path);
      if (!info || !/^[a-f\d]{40}$/.test(info.sha)) return null;
      if (!thumbnail) return original(path, info);
      if (!previewTypes.has(info.mime)) return original(path, info);
      const key = thumbnailPrefix + info.sha;
      if (pending.has(key)) return pending.get(key);
      const work = (async () => {
        let cached;
        try { cached = await readCached(key); } catch {}
        if (validThumbnail(cached, info.sha)) return {key, ...cached};
        return bounded(async () => {
          const source = await original(path, info);
          if (!source) return null;
          try {
            const {blob, width, height, scaled} = await raster(new Blob([source.bytes], {type: info.mime}),
              {maxEdge: 480, quality: .8, decode, canvas});
            const bytes = new Uint8Array(await blob.arrayBuffer());
            // Tiny originals already make good previews; keep their exact bytes.
            if (bytes.length >= source.bytes.length && !scaled) return source;
            const record = {sourceSha: info.sha, bytes, mime: blob.type, width, height};
            if (!validThumbnail(record, info.sha)) return source;
            try { await writeCached(key, record); } catch {} // Cache quota never prevents opening an image.
            return {key, ...record};
          } catch { return source; }
        });
      })();
      pending.set(key, work);
      try { return await work; } finally { pending.delete(key); }
    },
  };
}
