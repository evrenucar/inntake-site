// Deterministic public YouTube metadata. No API key, model or third-party proxy.
export const videoTitleLanguages = Object.freeze(['en', 'tr', 'es', 'de', 'fr', 'ja']);
export const videoTitleLanguage = value => videoTitleLanguages.includes(value) ? value : 'en';
export function preferredVideoTitleLanguage() {
  if (typeof window === 'undefined') return 'en';
  try { return videoTitleLanguage(globalThis.localStorage?.getItem('inntake-video-title-language')); } catch { return 'en'; }
}
const metadataKey = (id, language) => language === 'en' ? id : language + ':' + id;
const validMetadataKey = key => /^(?:(?:tr|es|de|fr|ja):)?[A-Za-z0-9_-]{11}$/.test(key);
// Only cache results fetched under the explicit-language request contract.
// Old unqualified results may reflect a browser/region preference.
const storedMetadataKey = key => 'title:v2:' + (key.includes(':') ? key : 'en:' + key);
const restoredMetadataKey = key => {
  const match = /^title:v2:(en|tr|es|de|fr|ja):([A-Za-z0-9_-]{11})$/.exec(key);
  return match ? metadataKey(match[2], match[1]) : null;
};
const videoId = /^[A-Za-z0-9_-]{11}$/;
const text = value => typeof value === 'string' ? value.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 200) : '';

export function youtubeVideoId(value) {
  if (!value) return null;
  let url;
  try { url = new URL(value); } catch { return null; }
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) return null;
  const host = url.hostname.toLowerCase().replace(/^(?:www|m|music)\./, '');
  let id;
  if (host === 'youtu.be') id = url.pathname.split('/')[1];
  else if (['youtube.com', 'youtube-nocookie.com'].includes(host)) {
    id = url.pathname === '/watch' ? url.searchParams.get('v') : /^\/(?:shorts|live|embed|v)\/([^/]+)/.exec(url.pathname)?.[1];
  }
  return typeof id === 'string' && videoId.test(id) ? id : null;
}

export function isYouTubePlaceholder(item) {
  if (!youtubeVideoId(item?.url) || item?.titleSource === 'manual' || item?.titleEdited === true) return false;
  const original = text(item.title), title = original.toLowerCase();
  if (!title || /^(?:(?:www|m|music)\.)?(?:youtube\.com|youtu\.be|youtube-nocookie\.com)$/.test(title) ||
      ['youtube', 'youtube video', 'saved link', 'saved video'].includes(title)) return true;
  try { return new URL(original).href === new URL(item.url).href; } catch { return false; }
}

function metadata(value) {
  const title = text(value?.title);
  if (!title || isYouTubePlaceholder({url: 'https://youtu.be/jNQXAC9IVRw', title})) return null;
  let thumbnailUrl = '';
  try {
    const url = new URL(value.thumbnail_url || value.thumbnailUrl);
    if (url.protocol === 'https:' && ['i.ytimg.com', 'img.youtube.com'].includes(url.hostname) && !url.username && !url.password) thumbnailUrl = url.href;
  } catch {}
  return {title, author: text(value.author_name || value.author), thumbnailUrl};
}

// Shared by automatic placeholder repair and an explicit, confirmed title refresh.
export async function fetchYouTubeMetadata(url, {
  fetch: network = globalThis.fetch?.bind(globalThis), language = 'en', signal,
  timeoutMs = 8000, setTimer = setTimeout, clearTimer = clearTimeout,
} = {}) {
  const id = youtubeVideoId(url);
  if (!id) throw Error('Choose a YouTube video.');
  if (globalThis.navigator?.onLine === false) throw Error('You are offline. Try again when connected.');
  const controller = new AbortController();
  const abort = () => controller.abort();
  if (signal?.aborted) abort();
  else signal?.addEventListener('abort', abort, {once: true});
  const timer = setTimer(abort, timeoutMs);
  try {
    const endpoint = new URL('https://www.youtube.com/oembed');
    endpoint.searchParams.set('url', 'https://www.youtube.com/watch?v=' + id);
    endpoint.searchParams.set('format', 'json');
    // This requests a preference; YouTube may return the original/default title.
    const requestedLanguage = videoTitleLanguage(language);
    endpoint.searchParams.set('hl', requestedLanguage);
    const response = await network(endpoint, {mode: 'cors', credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer', cache: 'no-store', signal: controller.signal, headers: {'Accept-Language': requestedLanguage}});
    if (!response.ok) throw Error('YouTube metadata is temporarily unavailable.');
    const raw = await response.text();
    if (raw.length > 100000) throw Error('YouTube metadata response was too large.');
    const result = metadata(JSON.parse(raw));
    if (!result) throw Error('YouTube did not return a video title.');
    return result;
  } finally { clearTimer(timer); signal?.removeEventListener('abort', abort); }
}

export function createYouTubeMetadataQueue({
  fetch: network = globalThis.fetch?.bind(globalThis), readState = async () => null, writeState = async () => {},
  applyMetadata, getLanguage = preferredVideoTitleLanguage, now = Date.now, online = () => globalThis.navigator?.onLine !== false,
  visible = () => globalThis.document?.hidden !== true,
  setTimer = setTimeout, clearTimer = clearTimeout, timeoutMs = 8000,
  retryMs = 3000, cooldownMs = 10 * 60 * 1000, cacheTtlMs = 7 * 24 * 60 * 60 * 1000,
  concurrency = 2, maxQueued = 48, perEnqueue = 12,
} = {}) {
  if (typeof network !== 'function' || typeof applyMetadata !== 'function') throw Error('A metadata fetch and locked update callback are required.');
  concurrency = Math.max(1, Math.min(2, concurrency));
  const pending = new Map(), active = new Map(), controllers = new Set(), cache = new Map(), retries = new Map();
  let disposed = false, wake, saving = Promise.resolve();
  const usable = () => !disposed && online() && visible();
  const ready = Promise.resolve().then(readState).then(saved => {
    for (const [stored, row] of Object.entries(saved?.cache || {}).slice(-200)) {
      const id = restoredMetadataKey(stored);
      const result = metadata(row);
      if (id && validMetadataKey(id) && result && Number.isFinite(row.expiresAt) && row.expiresAt > now()) cache.set(id, {...result, expiresAt: row.expiresAt});
    }
    for (const [id, row] of Object.entries(saved?.retries || {}).slice(-200)) {
      if (validMetadataKey(id) && Number.isInteger(row.attempts) && row.attempts >= 0 && row.attempts <= 3 &&
          Number.isFinite(row.nextAt) && row.nextAt > now() && row.nextAt <= now() + cooldownMs) retries.set(id, row);
    }
  }).catch(() => {});

  function persist() {
    while (cache.size > 200) cache.delete(cache.keys().next().value);
    while (retries.size > 200) retries.delete(retries.keys().next().value);
    const snapshot = {version: 1, cache: Object.fromEntries([...cache].map(([key, value]) => [storedMetadataKey(key), value])), retries: Object.fromEntries(retries)};
    // Derived metadata failure must never block capture or overwrite library data.
    saving = saving.then(() => writeState(snapshot)).catch(() => {});
    return saving;
  }

  function rememberFailure(id) {
    const previous = retries.get(id), attempts = previous?.attempts >= 3 ? 1 : (previous?.attempts || 0) + 1;
    retries.set(id, {attempts, nextAt: now() + (attempts >= 3 ? cooldownMs : retryMs * 2 ** (attempts - 1))});
  }

  async function lookup(id, language) {
    const controller = new AbortController();
    controllers.add(controller);
    try {
      return await fetchYouTubeMetadata('https://www.youtube.com/watch?v=' + id,
        {fetch: network, language, signal: controller.signal, timeoutMs, setTimer, clearTimer});
    } finally { controllers.delete(controller); }
  }

  function schedule() {
    clearTimer(wake); wake = undefined;
    if (!usable() || !pending.size || active.size >= concurrency) return;
    const due = [...pending.values()].filter(item => !active.has(item.key)).map(item => retries.get(item.key)?.nextAt || now());
    if (!due.length) return;
    const delay = Math.max(1, Math.min(...due) - now());
    wake = setTimer(pump, delay);
    wake?.unref?.();
  }

  async function process(id) {
    let row = cache.get(id);
    if (!row || row.expiresAt <= now()) {
      try {
        const candidate = [...pending.values()].find(item => item.key === id);
        const result = await lookup(candidate.video, candidate.language);
        if (disposed) return;
        row = {...result, expiresAt: now() + cacheTtlMs};
        cache.delete(id); cache.set(id, row); retries.delete(id);
        await persist();
      } catch {
        // Losing connectivity or backgrounding the tab is not a provider
        // failure. Keep the candidate ready for the next foreground/online event.
        if (!disposed && online() && visible()) {
          rememberFailure(id);
          // After three attempts, leave the cooldown in derived storage rather
          // than letting unavailable videos occupy every queue slot forever.
          if (retries.get(id).attempts >= 3) {
            for (const [key, item] of pending) if (item.key === id) pending.delete(key);
          }
          await persist();
        }
        return;
      }
    }
    for (const [key, item] of pending) {
      if (item.key !== id) continue;
      pending.delete(key);
      if (!usable()) { pending.set(key, item); break; }
      // The owner must recheck URL/title under its normal library write lock.
      try { await applyMetadata({id: item.id, url: item.url, title: item.title}, {title: row.title, author: row.author, thumbnailUrl: row.thumbnailUrl}); } catch {}
    }
  }

  function pump() {
    clearTimer(wake); wake = undefined;
    if (!usable()) return;
    while (active.size < concurrency) {
      const item = [...pending.values()].find(item => !active.has(item.key) && (retries.get(item.key)?.nextAt || 0) <= now());
      if (!item) break;
      const work = process(item.key);
      active.set(item.key, work);
      void work.finally(() => { active.delete(item.key); pump(); }).catch(() => {});
    }
    schedule();
  }

  return {
    enqueue(items) {
      if (disposed) return;
      let added = 0;
      for (const item of items || []) {
        if (added >= perEnqueue || pending.size >= maxQueued) break;
        if (typeof item?.id !== 'string' || !isYouTubePlaceholder(item)) continue;
        const video = youtubeVideoId(item.url), language = videoTitleLanguage(item.titleLanguage || getLanguage()), key = metadataKey(video, language);
        if (retries.get(key)?.attempts >= 3 && retries.get(key).nextAt > now()) continue;
        const previous = pending.get(item.id);
        pending.set(item.id, {id: item.id, url: item.url, title: item.title, video, language, key});
        if (previous) continue;
        added++;
      }
      void ready.then(pump);
    },
    resume() { void ready.then(pump); },
    async flush() {
      await ready; pump();
      while (active.size) { await Promise.allSettled([...active.values()]); pump(); }
      await saving;
    },
    dispose() { disposed = true; clearTimer(wake); for (const controller of controllers) controller.abort(); pending.clear(); },
    stats: () => ({pending: pending.size, active: active.size, cached: cache.size}),
  };
}
