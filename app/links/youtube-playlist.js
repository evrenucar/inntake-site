import '../items/entry-text.js';
// Device-side playlist data operations. Transport must prove a complete
// inventory before calling applyPlaylistSnapshot; a feed or player window is
// not automatically a complete playlist.
import {isYouTubePlaceholder, youtubeVideoId, videoTitleLanguage} from './link-metadata.js';
import {getSharedCsrfToken, setSharedCsrfToken} from '../github/github-service-client.js';

const playlistPattern = /^[A-Za-z0-9_-]{2,150}$/;
const videoPattern = /^[A-Za-z0-9_-]{11}$/;
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const hosts = new Set(['youtube.com', 'www.youtube.com', 'm.youtube.com', 'music.youtube.com', 'youtu.be']);
const actions = new Set(['import', 'link', 'refresh', 'unlink']);
const text = (value, max = 200) => typeof value === 'string'
  ? value.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max) : '';

export function playlistId(value) {
  let id = String(value ?? '').trim();
  if (!playlistPattern.test(id)) {
    let url;
    try { url = new URL(id); } catch {}
    if (!url || !['http:', 'https:'].includes(url.protocol) || url.username || url.password ||
        !hosts.has(url.host.toLowerCase()) || url.searchParams.getAll('list').length !== 1) {
      throw Error('Enter a YouTube playlist URL or ID.');
    }
    id = url.searchParams.get('list');
  }
  if (!playlistPattern.test(id) || ['WL', 'HL', 'LL'].includes(id)) throw Error('Choose a regular public YouTube playlist.');
  return id;
}

export function validatePlaylistRequest(data, input) {
  if (!data || !Array.isArray(data.items) || !Array.isArray(data.collections) || !data.settings ||
      !actions.has(input?.action) || typeof input.collection !== 'string' || input.collection !== input.collection.trim() ||
      input.collection.length > 100 || (input.collection && !data.collections.includes(input.collection)) ||
      (!input.collection && ['link', 'refresh'].includes(input.action))) throw Error('Choose a valid collection.');
  return {action: input.action, collection: input.collection, id: playlistId(input.playlist), deleteItems: Boolean(input.deleteItems)};
}

export function validatePlaylistSnapshot(snapshot, expectedId) {
  const id = playlistId(expectedId);
  if (!snapshot || snapshot.id !== id || snapshot.complete !== true || !Array.isArray(snapshot.videos) ||
      snapshot.videos.length > 10000) throw Error('The complete playlist could not be verified. No videos were imported.');
  const title = text(snapshot.title);
  if (!title) throw Error('YouTube did not return a playlist title.');
  const seen = new Set(), videos = [];
  for (const row of snapshot.videos) {
    if (!row || !videoPattern.test(row.video_id) || !text(row.title)) throw Error('YouTube returned an invalid playlist item.');
    if (seen.has(row.video_id)) continue;
    seen.add(row.video_id);
    videos.push({video_id: row.video_id, title: text(row.title), author: text(row.author)});
  }
  return {id, title, complete: true, videos,
    unavailableCount: Number.isInteger(snapshot.unavailableCount) && snapshot.unavailableCount >= 0 ? snapshot.unavailableCount : 0};
}

// New queue callers supply a library scope; omitted scope reproduces legacy
// URL UUIDs for old references. Hash outside the write lock, so large imports
// remain responsive and same-repository devices name new videos consistently.
export async function preparePlaylistItemIds(videoIds, {digest = (bytes) => crypto.subtle.digest('SHA-1', bytes), scope} = {}) {
  if (scope !== undefined && (typeof scope !== 'string' || !scope || scope.length > 300 || /[\x00-\x1f]/.test(scope))) throw Error('Invalid playlist identity scope.');
  const namespace = Uint8Array.from('6ba7b8119dad11d180b400c04fd430c8'.match(/../g), pair => parseInt(pair, 16));
  const ids = Object.create(null), encoder = new TextEncoder();
  for (const video of new Set(videoIds)) {
    if (!videoPattern.test(video)) throw Error('YouTube returned an invalid video identifier.');
    const url = 'https://www.youtube.com/watch?v=' + video;
    const name = encoder.encode(scope === undefined ? url : JSON.stringify([scope, url])), input = new Uint8Array(namespace.length + name.length);
    input.set(namespace); input.set(name, namespace.length);
    const hash = new Uint8Array(await digest(input)).slice(0, 16);
    if (hash.length !== 16) throw Error('Could not create a playlist item identifier.');
    hash[6] = (hash[6] & 15) | 80; hash[8] = (hash[8] & 63) | 128;
    const hex = Array.from(hash, byte => byte.toString(16).padStart(2, '0')).join('');
    ids[video] = [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-');
  }
  return ids;
}

function nextUuid(factory, used) {
  const id = factory();
  if (typeof id !== 'string' || !uuidPattern.test(id) || used?.has(id)) throw Error('Could not create a playlist item identifier.');
  used?.add(id);
  return id;
}

function removeAcknowledgedRequests(requests, input, key) {
  if (!key) return requests;
  return requests.filter(row => !(row.key === key && row.id === input.id && row.collection === input.collection && row.action === input.action));
}

// The caller must hold its normal library write lock. Stage changed rows first,
// so invalid snapshots/identifiers cannot leave a partially applied import.
// Fetching the inventory and metadata must happen before acquiring that lock.
function* applyPlaylistSnapshotSteps(data, input, snapshot, {
  now = () => new Date().toISOString(), uuid = () => crypto.randomUUID(), itemIds, legacyRequestKey,
} = {}) {
  const request = validatePlaylistRequest(data, input), {action, id, collection} = request;
  const links = data.settings.youtubePlaylists || [], requests = data.settings.youtubeRequests || [];
  if (!Array.isArray(links) || !Array.isArray(requests)) throw Error('The saved playlist settings are invalid.');
  const matches = row => row.id === id && row.collection === collection;
  const linked = links.find(matches);
  if (action === 'unlink') {
    const nextLinks = links.filter(row => !matches(row));
    // Unlink is an explicit cancellation of any pending intent for this link.
    const nextRequests = requests.filter(row => !matches(row));
    const settingsChanged = nextLinks.length !== links.length || nextRequests.length !== requests.length;
    let deletedCount = 0;
    if (request.deleteItems && linked) {
      const playlistVideoSet = new Set(Array.isArray(linked.video_ids) ? linked.video_ids : []);
      const provenanceMarker = `playlist?list=${id}`;
      const timestamp = now();
      const nextItems = data.items.slice();
      for (let i = 0; i < nextItems.length; i++) {
        const current = nextItems[i];
        if (current.trashed) continue;
        const memberships = current.collections || (current.collection ? [current.collection] : []);
        if (collection && !memberships.includes(collection)) continue;
        const vid = youtubeVideoId(current.url) || (Array.isArray(current.urls) ? current.urls.map(youtubeVideoId).find(Boolean) : null);
        const fromPlaylist = (vid && playlistVideoSet.has(vid)) || String(current.body || '').includes(provenanceMarker);
        if (!fromPlaylist) continue;
        const updated = {...current, updatedAt: timestamp, revision: nextUuid(uuid)};
        const remaining = collection ? memberships.filter(c => c !== collection) : [];
        if (remaining.length) {
          updated.collections = remaining;
          updated.collection = remaining[0];
        } else {
          updated.trashed = true;
        }
        nextItems[i] = updated;
        deletedCount++;
      }
      if (deletedCount) data.items = nextItems;
    }
    if (settingsChanged) {
      data.settings.youtubePlaylists = nextLinks;
      data.settings.youtubeRequests = nextRequests;
    }
    return {total: 0, changed: deletedCount, deletedCount, created: 0, filed: 0, restored: 0, updatedTitles: 0, settingsChanged};
  }
  if (action === 'refresh' && !linked) throw Error('This playlist is no longer linked.');
  if (linked && (!Array.isArray(linked.video_ids) || linked.video_ids.some(video => !videoPattern.test(video)))) {
    throw Error('The saved playlist link is invalid.');
  }
  const checked = validatePlaylistSnapshot(snapshot, id), timestamp = now();
  if (typeof timestamp !== 'string' || !Number.isFinite(Date.parse(timestamp))) throw Error('Could not date the playlist import.');
  const nextItems = data.items.slice(), usedIds = new Set(data.items.map(item => item.id)), byVideo = new Map();
  const membershipsFor = item => item.collections || (item.collection ? [item.collection] : []);
  // Reuse a visible card before restoring an existing hidden copy. Within the
  // same visibility state, prefer the card already filed in the target.
  const priority = item => (item.trashed ? 0 : item.archived ? 2 : 4) + (collection && membershipsFor(item).includes(collection) ? 1 : 0);
  for (let index = 0; index < nextItems.length; index++) {
    const item = nextItems[index];
    const video = youtubeVideoId(item.url) || (Array.isArray(item.urls) ? item.urls.map(youtubeVideoId).find(Boolean) : null);
    if (!video) continue;
    const before = byVideo.get(video);
    if (before === undefined || priority(item) > priority(nextItems[before])) byVideo.set(video, index);
  }
  let changed = 0, created = 0, filed = 0, restored = 0, updatedTitles = 0, skippedDuplicates = 0;
  for (const video of checked.videos) {
    yield;
    const index = byVideo.get(video.video_id);
    if (index !== undefined) {
      const current = nextItems[index];
      // Refresh is routine upkeep. Only a new explicit save/link expresses
      // intent to restore a previously trashed or archived video.
      if (action === 'refresh' && current.trashed) { skippedDuplicates++; continue; }
      const restore = action !== 'refresh' && (current.trashed || current.archived);
      const memberships = membershipsFor(current);
      const addMembership = collection && !memberships.includes(collection);
      const replaceTitle = isYouTubePlaceholder(current) && !isYouTubePlaceholder({url: current.url, title: video.title});
      if (!restore && !addMembership && !replaceTitle) { skippedDuplicates++; continue; }
      const item = {...current};
      if (restore) { item.trashed = false; item.archived = false; restored++; }
      if (addMembership) {
        item.collections = [...memberships, collection];
        item.collection = item.collections[0] || '';
        filed++;
      }
      if (replaceTitle) {
        const heading = globalThis.inntakeEntryText.leadingTitle(current.body);
        item.body = globalThis.inntakeEntryText.hydrateGeneratedBody(current.body, globalThis.inntakeEntryText.generatedHeading(heading, current.url) ? heading : current.title, video.title);
        item.title = video.title; item.titleSource = 'metadata';
        if (video.author) item.youtubeAuthor = video.author;
        updatedTitles++;
      }
      // Adding membership and restoring the same card materializes one video.
      if (restore || addMembership) changed++;
      item.updatedAt = timestamp;
      item.revision = nextUuid(uuid);
      nextItems[index] = item;
      continue;
    }
    const url = 'https://www.youtube.com/watch?v=' + video.video_id;
    const itemId = itemIds?.[video.video_id];
    if (!uuidPattern.test(itemId) || usedIds.has(itemId)) throw Error('Prepare playlist item identifiers before importing.');
    usedIds.add(itemId);
    const item = {
      id: itemId, url, title: video.title,
      titleSource: isYouTubePlaceholder({url, title: video.title}) ? 'automatic' : 'metadata',
      collections: collection ? [collection] : [], collection,
      createdAt: timestamp, updatedAt: timestamp, revision: nextUuid(uuid),
      body: `# ${video.title}\n\n## Sources and provenance\n<${url}>\nSaved from <https://www.youtube.com/playlist?list=${id}>.\n`,
      note: '', category: '', impact: null, core: false, archived: false, trashed: false,
    };
    if (video.author) item.youtubeAuthor = video.author;
    byVideo.set(video.video_id, nextItems.length); nextItems.push(item); created++; changed++;
  }
  let nextLinks = links, linkChanged = false;
  if (action !== 'import') {
    const videoIds = [...new Set([...(linked?.video_ids || []), ...checked.videos.map(video => video.video_id)])];
    const nextLink = {id, collection, title: checked.title, video_ids: videoIds, executor: 'device', synced_at: timestamp};
    linkChanged = !linked || linked.queued === true || linked.executor !== 'device' || linked.title !== nextLink.title || linked.video_ids.length !== videoIds.length ||
      linked.video_ids.some((video, index) => video !== videoIds[index]) || linked.synced_at !== timestamp;
    if (linkChanged) nextLinks = linked ? links.map(row => row === linked ? nextLink : row) : [...links, nextLink];
  }
  const nextRequests = removeAcknowledgedRequests(requests, request, legacyRequestKey);
  const settingsChanged = linkChanged || nextRequests.length !== requests.length;
  yield;
  if (changed || updatedTitles) data.items = nextItems;
  if (settingsChanged) {
    data.settings.youtubePlaylists = nextLinks;
    data.settings.youtubeRequests = nextRequests;
  }
  return {total: action === 'import' ? checked.videos.length : nextLinks.find(matches).video_ids.length,
    changed, created, filed, restored, updatedTitles, skippedDuplicates, settingsChanged, availableCount: checked.videos.length, unavailableCount: checked.unavailableCount};
}

export function applyPlaylistSnapshot(data, input, snapshot, options = {}) {
  const steps = applyPlaylistSnapshotSteps(data, input, snapshot, options); let next;
  do { next = steps.next(); } while (!next.done);
  return next.value;
}

export async function applyPlaylistSnapshotAsync(data, input, snapshot, options = {}) {
  const steps = applyPlaylistSnapshotSteps(data, input, snapshot, options); let next, deadline = performance.now() + 8;
  do {
    if (options.signal?.aborted) throw new DOMException('Playlist import paused.', 'AbortError');
    next = steps.next();
    if (!next.done && performance.now() >= deadline) { await new Promise(resolve => setTimeout(resolve, 0)); deadline = performance.now() + 8; }
  } while (!next.done);
  return next.value;
}

// Planning is pure. The owner must persist these device jobs and removal of
// their legacy shared intents in ONE storage transaction before starting work.
// Unknown rows remain untouched so a failed migration never drops user intent.
export function planLegacyPlaylistMigration(requests = [], deviceJobs = []) {
  if (!Array.isArray(requests) || !Array.isArray(deviceJobs)) throw Error('The saved playlist requests are invalid.');
  const jobs = deviceJobs.map(job => ({...job})), remainingRequests = [], acknowledgedKeys = [];
  for (const row of requests) {
    const valid = row && typeof row.key === 'string' && uuidPattern.test(row.key) &&
      playlistPattern.test(row.id) && !['WL', 'HL', 'LL'].includes(row.id) && ['import', 'link', 'refresh'].includes(row.action) &&
      typeof row.collection === 'string' && row.collection === row.collection.trim() && row.collection.length <= 100 &&
      (row.collection || row.action === 'import');
    if (!valid) { remainingRequests.push(row); continue; }
    if (!jobs.some(job => job.legacyKey === row.key)) {
      jobs.push({key: row.key, legacyKey: row.key, id: row.id, action: row.action, collection: row.collection, status: 'pending'});
    }
    acknowledgedKeys.push(row.key);
  }
  return {jobs, remainingRequests, acknowledgedKeys};
}

const cursorPattern = /^[A-Za-z0-9_.~%+/=-]{1,4096}$/;
const versionPattern = /^\d[\d.]{1,62}\d$/;
const maxSourceBytes = 3 * 1024 * 1024;

export function appendPlaylistPage(checkpoint, page, {maxPages = 64, maxItems = 6000} = {}) {
  const previous = checkpoint || {id: page.id, title: page.title, total: page.total, clientVersion: page.clientVersion,
    videos: [], unavailableCount: 0, seenTokens: [], pages: 0, nextToken: null};
  if (page.id !== previous.id || (previous.total !== null && page.total !== null && page.total !== previous.total)) throw Error('The playlist changed during retrieval. Try again.');
  if (previous.pages >= maxPages) throw Error('This playlist exceeds the on-device import page limit.');
  if (page.nextToken && previous.seenTokens.includes(page.nextToken)) throw Error('YouTube repeated a playlist page. No partial playlist was imported.');
  const videos = [...previous.videos, ...page.videos];
  let lastPosition = previous.lastPosition ?? null;
  for (const row of page.videos) {
    if (row.position === undefined || row.position === null) continue;
    if (!Number.isSafeInteger(row.position) || row.position < 0 || lastPosition !== null && row.position <= lastPosition) throw Error('The playlist order changed during retrieval. Try again.');
    lastPosition = row.position;
  }
  if (videos.length > maxItems) throw Error('This playlist exceeds the on-device import size limit.');
  if (page.nextToken && !page.videos.length) throw Error('YouTube returned an empty continuation page.');
  const total = previous.total ?? page.total;
  const unavailableCount = (previous.unavailableCount || 0) + (page.unavailableCount || 0);
  if (!page.nextToken && (page.complete !== true || total !== null && videos.length + unavailableCount !== total)) throw Error('YouTube returned an incomplete playlist. No partial playlist was imported.');
  return {...previous, title: previous.title || page.title, total, clientVersion: previous.clientVersion || page.clientVersion,
    videos, unavailableCount, lastPosition, pages: previous.pages + 1, nextToken: page.nextToken,
    seenTokens: page.nextToken ? [...previous.seenTokens, page.nextToken] : previous.seenTokens, complete: !page.nextToken};
}

function requestError(message, status, code, retryAfter = 0) {
  const error = new Error(message); Object.assign(error, {status, code, retryAfter}); return error;
}

async function boundedText(response, maximum = maxSourceBytes) {
  if (!response.body?.getReader) {
    const raw = await response.text();
    if (new TextEncoder().encode(raw).length > maximum) throw Error('YouTube returned an oversized playlist page.');
    return raw;
  }
  const reader = response.body.getReader(), chunks = []; let size = 0;
  while (true) {
    const {done, value} = await reader.read(); if (done) break;
    size += value.byteLength;
    if (size > maximum) { await reader.cancel(); throw Error('YouTube returned an oversized playlist page.'); }
    chunks.push(value);
  }
  const bytes = new Uint8Array(size); let offset = 0;
  for (const part of chunks) { bytes.set(part, offset); offset += part.byteLength; }
  return new TextDecoder('utf-8', {fatal: true}).decode(bytes);
}

function childSignal(parent, timeoutMs) {
  const controller = new AbortController(), abort = () => controller.abort(parent?.reason);
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  if (parent?.aborted) abort(); else parent?.addEventListener('abort', abort, {once: true});
  return {signal: controller.signal, dispose() { clearTimeout(timer); parent?.removeEventListener('abort', abort); }};
}

// The optional same-origin relay fetches public source bytes only. This client
// parses every page on the device; no GitHub identity or library payload is sent.
export function createPublicPlaylistClient({
  fetch: network = globalThis.fetch?.bind(globalThis), base = typeof location === 'undefined' ? 'http://127.0.0.1/' : location.href,
  parse, timeoutMs = 15000, now = Date.now, maxPages = 64, maxItems = 6000,
} = {}) {
  if (typeof network !== 'function') throw Error('A playlist network client is required.');
  const origin = new URL(base).origin;
  let csrf = null, opening;
  const inflight = new Map(), snapshots = new Map();
  const parser = parse || (async (raw, {format, id}) => {
    const module = await import('./youtube-playlist-parser.js');
    return format === 'html' ? module.parseInitialPlaylistPage(raw, id) : module.parseContinuationPlaylistPage(raw, id);
  });
  async function session(signal, force = false) {
    if (force) { csrf = null; setSharedCsrfToken(null); }
    if (!force) {
      const shared = csrf || getSharedCsrfToken();
      if (shared) return csrf = shared;
    }
    if (opening && !force) return opening;
    const work = (async () => {
      const request = childSignal(signal, timeoutMs);
      try {
        const response = await network(new URL('/api/auth/session', origin), {cache: 'no-store', credentials: 'same-origin', redirect: 'error',
          referrerPolicy: 'no-referrer', signal: request.signal, headers: {Accept: 'application/json'}});
        const raw = await boundedText(response, 100000); let value;
        try { value = JSON.parse(raw); } catch {}
        if (!response.ok || typeof value?.csrfToken !== 'string' || value.csrfToken.length > 300) throw requestError('Could not initialize public playlist access. Try again.', response.status, 'playlist_session');
        csrf = value.csrfToken;
        setSharedCsrfToken(csrf);
        return csrf;
      } catch (error) {
        if (request.signal.aborted && !signal?.aborted) throw requestError('The public playlist request timed out. Retry on this device.', 504, 'playlist_fetch_timeout');
        throw error;
      } finally { request.dispose(); }
    })();
    opening = work;
    try { return await work; } finally { if (opening === work) opening = null; }
  }
  async function page(body, {signal, retried = false} = {}) {
    const token = await session(signal), request = childSignal(signal, timeoutMs);
    try {
      const response = await network(new URL('/api/youtube/public', origin), {method: 'POST', cache: 'no-store', credentials: 'same-origin', redirect: 'error',
        referrerPolicy: 'no-referrer', signal: request.signal, headers: {'Content-Type': 'application/json', Accept: 'text/plain', 'X-CSRF-Token': token}, body: JSON.stringify(body)});
      const raw = await boundedText(response);
      if (!response.ok) {
        let value; try { value = JSON.parse(raw); } catch {}
        if (body.language && response.status === 400 && value?.code === 'bad_request' && value.error === 'Use a public playlist ID and optional continuation only.') {
          throw requestError('This playlist service needs an update for the selected title language. Choose English for now.', 409, 'playlist_language_unavailable');
        }
        if (response.status === 403 && value?.code === 'csrf_failed' && !retried) {
          await session(signal, true); return page(body, {signal, retried: true});
        }
        const seconds = Number(response.headers.get('Retry-After'));
        throw requestError(value?.error || 'Could not retrieve the public playlist. Try again.', response.status, value?.code || 'playlist_fetch',
          Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : response.status === 429 ? 60000 : 0);
      }
      const format = response.headers.get('X-Inntake-Playlist-Format'), expected = body.continuation ? 'json' : 'html';
      if (format !== expected) throw Error('The playlist service returned an unexpected source format.');
      const parsed = await parser(raw, {format, id: body.playlistId});
      return {...parsed, requestedLanguage: response.headers.get('X-Inntake-Requested-Language')};
    } catch (error) {
      if (request.signal.aborted && !signal?.aborted) throw requestError('The public playlist request timed out. Retry on this device.', 504, 'playlist_fetch_timeout');
      throw error;
    } finally { request.dispose(); }
  }
  function rememberSnapshot(cacheKey, snapshot) {
    snapshots.delete(cacheKey);
    snapshots.set(cacheKey, {snapshot: structuredClone(snapshot), expiresAt: now() + 60000});
    while (snapshots.size > 16) snapshots.delete(snapshots.keys().next().value);
  }
  function awaitShared(shared, signal) {
    if (signal?.aborted) return Promise.reject(new DOMException('Playlist request paused.', 'AbortError'));
    shared.waiters++;
    let settled = false;
    const release = () => {
      if (settled) return;
      settled = true;
      shared.waiters--;
      if (shared.waiters <= 0) shared.controller.abort();
    };
    return new Promise((resolve, reject) => {
      const onAbort = () => { release(); reject(new DOMException('Playlist request paused.', 'AbortError')); };
      signal?.addEventListener('abort', onAbort, {once: true});
      shared.promise.then(
        value => { settled = true; signal?.removeEventListener('abort', onAbort); resolve(structuredClone(value)); },
        err => { settled = true; signal?.removeEventListener('abort', onAbort); reject(err); },
      );
    });
  }
  return {
    async read(playlist, {checkpoint = null, language = 'en', signal, report = () => {}, persist = async () => {}} = {}) {
      const id = playlistId(playlist);
      if (id.length < 10) throw Error('Choose a regular public YouTube playlist.');
      if (checkpoint && (checkpoint.id !== id || !Array.isArray(checkpoint.videos) || !Array.isArray(checkpoint.seenTokens) || !Number.isInteger(checkpoint.pages) ||
          checkpoint.pages < 1 || checkpoint.pages > maxPages || checkpoint.videos.length > maxItems ||
          (checkpoint.nextToken && (!cursorPattern.test(checkpoint.nextToken) || !versionPattern.test(checkpoint.clientVersion))))) throw Error('The saved playlist checkpoint is invalid. Retry the import.');
      language = videoTitleLanguage(language);
      const cacheKey = id + ':' + language;
      if (!checkpoint) {
        const cached = snapshots.get(cacheKey);
        if (cached && cached.expiresAt > now()) {
          report({phase: 'reading', completed: cached.snapshot.videos.length, total: cached.snapshot.videos.length, pages: 1});
          return structuredClone(cached.snapshot);
        }
        if (cached) snapshots.delete(cacheKey);
        if (inflight.has(cacheKey)) return awaitShared(inflight.get(cacheKey), signal);
      }
      const runRead = async activeSignal => {
        const requestPolicy = 'title-locale-v2:' + language;
        let current = checkpoint?.titleRequestPolicy === requestPolicy ? checkpoint : null;
        let qualified = true;
        // Provider continuation cursors are short-lived. Restarting an old device
        // checkpoint is safe because no partial inventory has been published.
        if (current?.savedAt && now() - current.savedAt > 15 * 60 * 1000) current = null;
        while (!current?.complete) {
          if (activeSignal?.aborted) throw new DOMException('Playlist request paused.', 'AbortError');
          const body = current?.nextToken ? {playlistId: id, continuation: current.nextToken, clientVersion: current.clientVersion} : {playlistId: id};
          if (language !== 'en') body.language = language;
          report({phase: 'reading', completed: current?.videos.length || 0, total: current?.total ?? null, pages: current?.pages || 0});
          const parsed = await page(body, {signal: activeSignal});
          if (language !== 'en' && parsed.requestedLanguage !== language) throw requestError('This playlist service needs an update for the selected title language. Choose English for now.', 409, 'playlist_language_unavailable');
          qualified = qualified && parsed.requestedLanguage === language;
          current = appendPlaylistPage(current, {...parsed, nextToken: parsed.continuation}, {maxPages, maxItems});
          current.savedAt = now();
          current.titleRequestPolicy = qualified ? requestPolicy : null;
          await persist(current);
          report({phase: 'reading', completed: current.videos.length, total: current.total, pages: current.pages});
          await new Promise(resolve => setTimeout(resolve, 0));
        }
        const validated = validatePlaylistSnapshot(current, id);
        rememberSnapshot(cacheKey, validated);
        return validated;
      };
      if (checkpoint) return structuredClone(await runRead(signal));
      const shared = {controller: new AbortController(), waiters: 0, promise: null};
      shared.promise = runRead(shared.controller.signal).finally(() => {
        if (inflight.get(cacheKey) === shared) inflight.delete(cacheKey);
      });
      inflight.set(cacheKey, shared);
      return awaitShared(shared, signal);
    },
  };
}
