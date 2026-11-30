import {gitBlobId, makeArchive, parseArchive, prepareFiles} from './library-archive.js';
import {playlistRows, createDevicePlaylistQueue, mergeDevicePlaylistState, resolvePlaylistTarget} from './playlist-requests.js';
import {applyPlaylistSnapshot, applyPlaylistSnapshotAsync, createPublicPlaylistClient, planLegacyPlaylistMigration} from './youtube-playlist.js';
import {exclusive, libraryView, mounted, readThumbnail, readValue, writeThumbnail, writeValues} from './browser-store.js';
import {createThumbnailCache} from './image-tools.js';
import {createRemoteThumbnailCache} from './remote-thumbnails.js';
import {createYouTubeMetadataQueue, isYouTubePlaceholder} from './link-metadata.js';
import './link-cleanup.js';
const libraryKey = 'inntake-local-library-v1';
const libraryId = 'inntake-browser-library' + (mounted === null ? '' : ':' + mounted.toLowerCase());
const backupFormat = 'inntake-local-library';
const categories = new Set(['', 'idea', 'consideration', 'question', 'todo', 'resource', 'reference', 'bookmark', 'project-log']);
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const entryPath = /^entries\/([0-9a-f-]{36})\.md$/;
const appBase = new URL('./', import.meta.url);
const has = (record, key) => Object.hasOwn(record, key);
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const dictionary = value => Object.assign(Object.create(null), value);
const unique = values => [...new Set(values)];
const forbiddenSettingsKeys = new Set([
  'grants', 'acls', 'acl', 'public_links', 'publicLinks', 'agents',
  'receipts', 'activity', 'pending_op', 'pendingOp', 'privateRegistry',
  'private_registry', 'credentials', 'credential', 'tokens', 'token',
  'token_hash', 'tokenHash', 'access', 'sidecar',
]);
const knownSettingsKeys = new Set([
  'version', 'youtubePlaylists', 'youtubeRequests', 'sharedRepositories',
  'parents', 'icons', 'appearance', 'pinned', 'order', 'collectionIds',
]);

class LocalError extends Error {
  constructor(message, status = 400) { super(message); this.status = status; }
}

function field(value, max, message) {
  if (typeof value !== 'string' || value.length > max) throw new LocalError(message);
  return value;
}

function name(value) {
  const text = field(value, 100, 'Use a collection name up to 100 characters.').trim();
  if (!text || /[\u0000-\u001f\u007f]/.test(text)) throw new LocalError('Choose a valid collection name.');
  return text;
}

function names(values) {
  if (!Array.isArray(values)) throw new LocalError('Choose valid collection names.');
  return unique(values.map(name));
}

function address(value, cleanup = false) {
  const text = field(value, 8192, 'Enter a valid HTTP or HTTPS link.').trim();
  let url;
  try { url = new URL(text); } catch {}
  if (!/^https?:\/\//i.test(text) || /[\s\x00-\x1f\x7f<>\\]/.test(text) || !url?.hostname || url.username || url.password) {
    throw new LocalError('Enter a valid HTTP or HTTPS link without credentials.');
  }
  return cleanup ? inntakeLinkCleanup.cleanUrl(url.href) : url.href;
}

function youtubeId(value) {
  const url = new URL(value);
  const host = url.hostname.toLowerCase().replace(/^(www\.|m\.|music\.)/, '');
  let id;
  if (host === 'youtu.be') id = url.pathname.split('/')[1];
  if (['youtube.com', 'youtube-nocookie.com'].includes(host)) {
    id = url.pathname === '/watch' ? url.searchParams.get('v') : /^\/(?:shorts|embed|live)\/([^/]+)/.exec(url.pathname)?.[1];
  }
  return typeof id === 'string' && /^[A-Za-z0-9_-]{11}$/.test(id) ? id : null;
}

function metadataText(value) {
  return typeof value === 'string' ? value.replace(/\s+/g, ' ').trim().slice(0, 200) : '';
}

function redditPost(url) {
  if (url.hostname === 'redd.it') return /^\/[a-z0-9]+\/?$/i.test(url.pathname);
  return /^(?:www\.|old\.|new\.|m\.)?reddit\.com$/i.test(url.hostname)
    && /^\/(?:r\/[a-z0-9_]+\/)?(?:s|comments)\/[a-z0-9]+(?:\/|$)/i.test(url.pathname);
}

function fallbackTitle(value) {
  const url = new URL(value);
  if (youtubeId(value)) return 'YouTube video';
  const reddit = url.hostname === 'reddit.com' || url.hostname.endsWith('.reddit.com');
  const post = reddit && /^\/(?:r\/[A-Za-z0-9_]+\/)?comments\/[A-Za-z0-9]+\/([^/]+)/.exec(url.pathname);
  const tail = post ? post[1] : url.pathname.split('/').filter(Boolean).at(-1) || '';
  let title = '';
  try { title = metadataText(decodeURIComponent(tail).replace(/\.html?$/i, '').replace(/[-_]+/g, ' ')); } catch {}
  if (title && ((post && post[1] !== 'comment') || (title.includes(' ') && /\p{L}{3}/u.test(title)))) return title[0].toUpperCase() + title.slice(1);
  if (redditPost(url)) {
    const sub = /^\/r\/([a-z0-9_]+)\//i.exec(url.pathname);
    return sub ? 'Post in r/' + sub[1] : 'Reddit post';
  }
  return url.hostname;
}

function category(value) {
  if (!categories.has(value)) throw new LocalError('Choose a valid category.');
  return value;
}

function sectionSpan(body, heading) {
  const current = new RegExp(`^##[ \\t]+${heading}[ \\t]*\\r?\\n`, 'im').exec(body);
  if (!current) return null;
  const start = current.index + current[0].length;
  const next = body.slice(start).search(/^##[ \t]+/m);
  return [start, next < 0 ? body.length : start + next];
}

function section(body, heading) {
  const span = sectionSpan(body, heading);
  return span ? body.slice(...span).trim() : '';
}

function withSection(body, heading, contents) {
  const span = sectionSpan(body, heading);
  const text = contents.trim();
  if (span) return body.slice(0, span[0]) + text + '\n\n' + body.slice(span[1]);
  return text ? `${body.trimEnd()}\n\n## ${heading}\n${text}\n` : body;
}

function newBody(title, note, url, image) {
  const provenance = url ? '<'+url+'>' : image ? 'Image saved from browser' : 'Note saved from browser';
  const body = !url && !image && note
    ? `# ${title}\n\n## User notes\n${note.replace(/^##[ \t]/gm, ' $&')}\n`
    : withSection(`# ${title}\n`, 'User notes', note);
  return `${body.trimEnd()}\n\n## Sources and provenance\n${provenance}\n${url || note ? 'Saved links omit known tracking/share identifiers automatically.\n' : ''}`;
}

function validatedAppearance(value) {
  if (!object(value) || !['auto', 'moss', 'ocean', 'ember', 'violet', 'graphite'].includes(value.theme) || typeof value.motion !== 'boolean') throw new LocalError('Choose a collection theme and animation preference.');
  const result = {theme: value.theme, motion: value.motion};
  if (has(value, 'motionOverride')) {
    if (typeof value.motionOverride !== 'boolean') throw new LocalError('Invalid background motion preference.');
    result.motionOverride = value.motionOverride;
  }
  if (has(value, 'colors')) {
    if (!Array.isArray(value.colors) || value.colors.length !== 3 || value.colors.some(color => typeof color !== 'string' || !/^#[a-f0-9]{6}$/i.test(color))) throw new LocalError('Choose three valid background colours.');
    result.colors = value.colors;
  }
  return result;
}

function validatedIcon(value) {
  const icon = field(value, 90, 'Choose an icon or a short symbol.').trim();
  if (!icon || /[\u0000-\u001f\u007f]/.test(icon) || (icon.startsWith('lucide:') ? !/^lucide:[a-z0-9-]{1,80}$/.test(icon) : icon.length > 32)) throw new LocalError('Choose an icon or a short symbol.');
  return icon;
}

function assertHierarchy(parents) {
  for (const start of Object.keys(parents)) {
    const seen = new Set();
    for (let next = start; next !== null; next = parents[next]) {
      if (seen.has(next) || !has(parents, next)) throw new LocalError('Choose a parent outside this collection and its subcollections.');
      seen.add(next);
    }
  }
}

function imageData(value) {
  if (!value) return '';
  if (typeof value !== 'string' || value.length > 16800000 || !/^data:image\/(png|jpeg|gif|webp);base64,[A-Za-z0-9+/]+=*$/.test(value)) throw new LocalError('Invalid image data.');
  return value;
}
const imagePaths = new Map();

function normalizeRecord(value) {
  if (!object(value) || typeof value.id !== 'string' || !uuid.test(value.id)) throw new LocalError('The browser library has an invalid item.');
  const image = imageData(value.image);
  const url = value.url === '' || (value.canonical || image) && !value.url ? '' : address(value.url);
  const title = field(value.title, 200, 'An item title is invalid.').trim() || (url ? new URL(url).hostname : image ? 'Saved image' : 'Saved note');
  const primary = value.collection || '';
  const collections = names(value.collections ?? (primary ? [primary] : []));
  const createdAt = value.createdAt;
  if (typeof createdAt !== 'string' || !Number.isFinite(Date.parse(createdAt))) throw new LocalError('An item has an invalid date.');
  const body = has(value, 'body') ? field(value.body, 100000, 'An item note is too long.') : newBody(title, field(value.note || '', 20000, 'An item note is too long.'), url, image);
  const impact = value.impact ?? null;
  if (impact !== null && (!Number.isInteger(impact) || impact < 0 || impact > 7)) throw new LocalError('An item has an invalid impact score.');
  const record = {id: value.id, url, title, note: section(body, 'User notes'), collection: collections[0] || '', collections, createdAt,
    updatedAt: typeof value.updatedAt === 'string' && Number.isFinite(Date.parse(value.updatedAt)) ? value.updatedAt : createdAt,
    body, category: category(value.category ?? ''), impact, core: value.core === true, archived: value.archived === true, trashed: value.trashed === true,
    revision: typeof value.revision === 'string' ? value.revision : `legacy-${value.id}`};
  if (value.canonical === true) {
    record.canonical = true;
    for (const key of ['tags', 'sourcePaths', 'relatedIds', 'urls']) {
      record[key] = Array.isArray(value[key]) ? value[key].filter(item => typeof item === 'string') : [];
    }
    record.sourcePaths = record.sourcePaths.filter(path => path.startsWith('sources/') && path.split('/').every(part => part && !part.startsWith('.')));
    record.urls = record.urls.filter(url => { try { address(url); return true; } catch { return false; } });
  }
  if (image) record.image = image;
  if (typeof value.captureHash === 'string') record.captureHash = value.captureHash;
  if (metadataText(value.youtubeAuthor)) record.youtubeAuthor = metadataText(value.youtubeAuthor);
  if (['manual', 'automatic', 'metadata'].includes(value.titleSource)) record.titleSource = value.titleSource;
  if (value.titleEdited === true) record.titleSource = 'manual';
  return record;
}

function validatedCollectionIds(value, validCollections = null) {
  if (value === undefined || value === null) return dictionary();
  if (!object(value)) throw new LocalError('Invalid collection IDs in settings.');
  const result = dictionary();
  const seenIds = new Set();
  for (const [rawName, rawId] of Object.entries(value)) {
    const colName = name(rawName);
    if (rawName !== colName) throw new LocalError('Invalid collection name in collectionIds.');
    if (typeof rawId !== 'string' || !uuid.test(rawId)) throw new LocalError('Invalid collection UUID in collectionIds.');
    if (seenIds.has(rawId)) throw new LocalError('Duplicate collection UUID in collectionIds.');
    seenIds.add(rawId);
    if (!validCollections || validCollections.has(colName)) result[colName] = rawId;
  }
  return result;
}

export function normalizeLibrary(value, backup = false) {
  if (!object(value) || value.version !== 1 || !Array.isArray(value.items) || (backup && value.format !== backupFormat)) {
    throw new LocalError('Choose a JSON backup exported from the browser library.');
  }
  const items = value.items.map(normalizeRecord);
  if (new Set(items.map(item => item.id)).size !== items.length) throw new LocalError('The browser library contains duplicate item IDs.');
  const collections = unique([...names(value.collections), ...items.flatMap(item => item.collections)]);
  const settings = object(value.settings) ? value.settings : {};
  const sharedRepositories = dictionary(object(settings.sharedRepositories) ? settings.sharedRepositories : {});
  const parents = dictionary(Object.fromEntries(collections.map(collection => [collection, null])));
  const icons = dictionary(), appearance = dictionary();
  for (const collection of collections) {
    if (object(settings.parents) && has(settings.parents, collection)) {
      const parent = settings.parents[collection];
      parents[collection] = parent === null ? null : name(parent);
    }
    if (object(settings.icons) && has(settings.icons, collection)) icons[collection] = validatedIcon(settings.icons[collection]);
    if (object(settings.appearance) && has(settings.appearance, collection)) appearance[collection] = validatedAppearance(settings.appearance[collection]);
  }
  assertHierarchy(parents);
  const collectionIds = validatedCollectionIds(settings.collectionIds, new Set(collections));
  const pinned = names(settings.pinned ?? []).filter(collection => has(parents, collection));
  const order = names(settings.order ?? []).filter(collection => has(parents, collection));
  const extra = dictionary();
  for (const [k, v] of Object.entries(settings)) {
    if (!knownSettingsKeys.has(k) && !forbiddenSettingsKeys.has(k) && v !== undefined) extra[k] = v;
  }
  return {version: 1, collections, items, settings: {...extra, version: 1, youtubePlaylists:settings.youtubePlaylists || [], youtubeRequests:settings.youtubeRequests || [], sharedRepositories, parents, icons, appearance, pinned, order, collectionIds},
    revision: typeof value.revision === 'string' ? value.revision : 'legacy',
    settingsRevision: typeof value.settingsRevision === 'string' ? value.settingsRevision : null};
}

// Serialize read-modify-write operations across tabs sharing this library.
function writeLibrary(storage, operation) {
  if (storage.refresh) return exclusive(async () => {
    await storage.refresh();
    const result = await operation();
    await storage.flush();
    return result;
  });
  const locks = globalThis.navigator?.locks;
  return locks ? locks.request(libraryKey, operation) : operation();
}

export function load(storage) {
  const raw = storage.getItem(libraryKey);
  if (raw === null) return normalizeLibrary({version: 1, collections: [], items: []});
  try { return normalizeLibrary(JSON.parse(raw)); }
  catch { throw new LocalError('Could not read this browser’s saved library.', 500); }
}

export function save(storage, data, settingsChanged = false) {
  data.revision = crypto.randomUUID();
  if (settingsChanged) data.settingsRevision = crypto.randomUUID();
  storage.setItem(libraryKey, JSON.stringify(data));
}

function display(record) {
  const item = {category: record.category, collection: record.collection, collections: record.collections, body: record.body, notes: record.note,
    strengths: section(record.body, 'Strengths'), limitations: section(record.body, 'Limitations'), archived: record.archived, trashed: record.trashed,
    core: record.core, impact: record.impact, revision: record.revision};
  const title = /^(?:(?:www|old|new|m)\.)?reddit\.com$|^redd\.it$/i.test(record.title) && record.url && redditPost(new URL(record.url))
    ? fallbackTitle(record.url) : record.title;
  const source = {id: record.id, title, summary: section(record.body, 'Summary') || record.youtubeAuthor || '', category: record.category, collection: record.collection,
    collections: record.collections, tags: [], addedAt: record.createdAt, updatedAt: record.updatedAt, url: record.url, urls: record.url ? [record.url] : [],
    path: `entries/${record.id}.md`, sourceType: 'note', images: [], attachments: [], fullText: record.body, relatedIds: []};
  if (record.canonical) {
    source.tags = record.tags;
    source.relatedIds = record.relatedIds;
    source.urls = record.urls;
    const files = record.sourcePaths.map(path => ({path, title:path.split('/').at(-1)}));
    source.images = files.filter(file => /\.(png|webp|jpe?g|gif)$/i.test(file.path));
    source.attachments = files.filter(file => !source.images.includes(file));
  }
  if (record.image) {
    const prefix = 'sources/' + record.id + '/image.';
    const path = record.sourcePaths?.find(path => path.startsWith(prefix) && /\.(jpe?g|png|webp|gif)$/i.test(path)) ||
      prefix + record.image.slice(11,record.image.indexOf(';')).replace(/^jpeg$/, 'jpg');
    imagePaths.set(path, record.image);
    source.images = [{path, title:record.title}]; source.sourceType = 'image'; source.urls = [];
  }
  return {item, source, warning: null};
}

function catalog(data, playlistJobs = []) {
  imagePaths.clear();
  const records = data.items.map(display);
  return {sources: records.map(record => record.source), items: Object.fromEntries(records.map(record => [record.source.id, record.item])),
    errors: [], version: data.revision, libraryId, sharedRepositories:data.settings.sharedRepositories, collectionIds: data.settings.collectionIds || {},
    collectionIcons: data.settings.icons, collectionIconsRevision: data.settingsRevision,
    collectionParents: data.settings.parents, pinnedCollections: data.settings.pinned, collectionAppearance: data.settings.appearance, collectionOrder: data.settings.order, youtubePlaylists: playlistRows(data.settings, playlistJobs)};
}

async function capture(storage, input) {
  if (typeof input.id !== 'string' || !uuid.test(input.id)) throw new LocalError('A valid capture ID is required.');
  const image = imageData(input.image);
  const note = inntakeLinkCleanup.cleanText(field(input.note ?? '', 20000, 'Use a shorter note.').trim());
  const noteOnly = Boolean(note && (input.url === undefined || input.url === ''));
  const url = image || noteOnly ? '' : address(input.url, true);
  const enteredTitle = field(input.title ?? '', 200, 'Use a shorter title.').trim();
  const firstLine = note.split(/\r?\n/, 1)[0].trim().replace(/\s+/g, ' ');
  const title = enteredTitle || (image ? 'Saved image' : url ? fallbackTitle(url) : Array.from(firstLine).slice(0, 100).join(''));
  const collection = field(input.collection ?? '', 100, 'Choose an existing collection.').trim();
  const kind = category(input.category ?? '');
  const bytes = new TextEncoder().encode(JSON.stringify([image || url, enteredTitle || (url ? new URL(url).hostname : title), note, collection, kind]));
  const captureHash = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)), byte => byte.toString(16).padStart(2, '0')).join('');
  const data = load(storage);
  const previous = data.items.find(item => item.id === input.id);
  if (previous) {
    if (previous.captureHash !== captureHash) throw new LocalError('That capture ID is already in use.', 409);
    return {created: false, ...display(previous)};
  }
  if (collection && !data.collections.includes(collection)) throw new LocalError('Choose an existing collection or leave it blank.');
  const createdAt = new Date().toISOString();
  const record = normalizeRecord({id: input.id, image, url, title, titleSource: enteredTitle ? 'manual' : 'automatic', note, collection, category: kind, createdAt, revision: crypto.randomUUID(), captureHash});
  data.items.push(record);
  save(storage, data);
  return {created: true, ...display(record)};
}

const attemptedRedditTitles = new Set();

const metadataQueues = new WeakMap();
const devicePlaylistQueues = new WeakMap();
const devicePlaylistStateKey = 'youtube-device-playlists-v1';

export function localPlaylistQueue(storage, nativeFetch, base = appBase, options = {}) {
  if (devicePlaylistQueues.has(storage)) return devicePlaylistQueues.get(storage);
  let memory = {version: 1, jobs: [], checked: {}};
  const persistent = typeof indexedDB !== 'undefined' && typeof storage.refresh === 'function';
  const readState = options.readState || (() => persistent ? readValue('state', devicePlaylistStateKey) : memory);
  const writeState = options.writeState || (async value => {
    if (persistent) await writeValues('state', [[devicePlaylistStateKey, value]]); else memory = value;
  });
  const locked = operation => storage.refresh ? exclusive(async () => { await storage.refresh(); return operation(); }) : operation();
  const report = detail => {
    options.report?.(detail);
    if (typeof window !== 'undefined') window.dispatchEvent(new CustomEvent('inntake-playlist-progress', {detail}));
  };
  const queue = createDevicePlaylistQueue({
    client: options.client || createPublicPlaylistClient({fetch: nativeFetch, base}),
    readState,
    patchState: patch => locked(async () => {
      const next = mergeDevicePlaylistState(await readState(), patch);
      await writeState(next); return next;
    }),
    readLibrary: () => locked(() => load(storage)),
    migrateLegacy: () => locked(async () => {
      const data = load(storage), before = await readState() || {version: 1, jobs: [], checked: {}};
      const planned = planLegacyPlaylistMigration(data.settings.youtubeRequests, before.jobs);
      if (!planned.acknowledgedKeys.length) return before;
      const next = mergeDevicePlaylistState(before, {add: planned.jobs});
      data.settings.youtubeRequests = planned.remainingRequests;
      data.settings.youtubePlaylists = data.settings.youtubePlaylists.map(link =>
        planned.jobs.some(job => job.id === link.id && job.collection === link.collection) ? {...link, executor: 'device'} : link);
      if (persistent && !options.writeState) {
        save(storage, data, true);
        // One IndexedDB commit preserves both the local intent and removal of
        // the legacy instruction from the shared library.
        await storage.flush([[devicePlaylistStateKey, next]]);
      } else {
        // In-memory/test adapters preserve intent before acknowledging it.
        await writeState(next); save(storage, data, true); await storage.flush?.();
      }
      return next;
    }),
    claim: request => writeLibrary(storage, () => {
      const data = load(storage);
      const link = data.settings.youtubePlaylists.find(row => row.id === request.id && row.collection === request.collection);
      if (link && link.executor !== 'device') { link.executor = 'device'; save(storage, data, true); }
    }),
    applySnapshot: (job, snapshot, itemIds, signal) => writeLibrary(storage, async () => {
      const current = await readState();
      if (!current?.jobs?.some(row => row.key === job.key)) return {cancelled: true};
      const data = load(storage);
      const collection = resolvePlaylistTarget(data, job);
      if (collection === null) return {cancelled: true, reason: 'collection'};
      if (job.action === 'refresh' && !data.settings.youtubePlaylists.some(row => row.id === job.id && row.collection === collection)) return {cancelled: true, reason: 'unlinked'};
      let result;
      try {
        result = await applyPlaylistSnapshotAsync(data, {action: job.action, playlist: job.id, collection}, snapshot,
          {itemIds, signal, legacyRequestKey: job.legacyKey});
      } catch (error) { error.playlistInput = true; throw error; }
      if (result.changed || result.updatedTitles || result.settingsChanged) save(storage, data, result.settingsChanged);
      return {...result, collection};
    }),
    unlink: request => writeLibrary(storage, () => {
      const data = load(storage), result = applyPlaylistSnapshot(data, {action: 'unlink', playlist: request.id, collection: request.collection});
      if (result.settingsChanged) save(storage, data, true);
      return result;
    }),
    report, ...options.queueOptions,
  });
  devicePlaylistQueues.set(storage, queue);
  return queue;
}

export function localYouTubeQueue(storage, nativeFetch, state = {}) {
  if (metadataQueues.has(storage)) return metadataQueues.get(storage);
  let memory;
  const queue = createYouTubeMetadataQueue({
    fetch: nativeFetch,
    readState: state.read || (() => memory),
    writeState: state.write || (value => { memory = value; }),
    async applyMetadata(candidate, metadata) {
      await writeLibrary(storage, () => {
        const data = load(storage), current = data.items.find(item => item.id === candidate.id);
        if (!current || current.trashed || current.url !== candidate.url || current.title !== candidate.title || !isYouTubePlaceholder(current)) return;
        current.title = metadata.title;
        current.titleSource = 'metadata';
        if (metadata.author) current.youtubeAuthor = metadata.author;
        save(storage, data);
        if (typeof window !== 'undefined') window.dispatchEvent(new Event('inntake-metadata-saved'));
      });
    },
  });
  metadataQueues.set(storage, queue);
  return queue;
}

async function enrichLinkTitle(storage, nativeFetch, source) {
  const url = new URL(source.url);
  if (!redditPost(url) || attemptedRedditTitles.has(source.id)) return;
  attemptedRedditTitles.add(source.id);
  const endpoint = new URL('https://www.reddit.com/oembed');
  endpoint.searchParams.set('url', url.origin + url.pathname);
  endpoint.searchParams.set('format', 'json');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 4000);
  try {
    const response = await nativeFetch(endpoint, {mode: 'cors', credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer', signal: controller.signal});
    if (!response.ok) return;
    const result = await response.json();
    let title = metadataText(result.title);
    if (!title || /^reddit(?:$|\s*[-:|])/i.test(title)) {
      // Reddit may put the post title in its first embed link. Read text only.
      const template = document.createElement('template');
      template.innerHTML = typeof result.html === 'string' ? result.html : '';
      title = metadataText(template.content.querySelector('blockquote a')?.textContent);
      if (['reddit', 'comment', 'view post'].includes(title.toLowerCase())) title = '';
    }
    if (!title || title === source.title) return;
    await writeLibrary(storage, () => {
      const data = load(storage);
      const current = data.items.find(item => item.id === source.id);
      if (!current || current.trashed || current.url !== source.url || current.title !== source.title) return;
      current.title = title;
      // The display title can arrive while the user edits the note. Leave its revision and body alone.
      save(storage, data);
      if (typeof window !== 'undefined') window.dispatchEvent(new Event('inntake-metadata-saved'));
    });
  } catch {
    // The capture stays usable when a site's metadata is unavailable.
  } finally { clearTimeout(timer); }
}

function edit(storage, id, input) {
  const data = load(storage);
  const record = data.items.find(item => item.id === id);
  if (!record) throw new LocalError('Entry no longer exists. Your draft is preserved.', 404);
  if (input.revision !== record.revision) throw new LocalError('This entry changed elsewhere. Load the latest entry before saving.', 409);
  if (record.trashed && !has(input, 'trashed')) throw new LocalError('Restore this item from Trash before editing it.', 409);
  for (const key of ['core', 'archived', 'trashed']) {
    if (!has(input, key)) continue;
    if (typeof input[key] !== 'boolean') throw new LocalError(`Invalid ${key} value.`);
    record[key] = input[key];
  }
  if (has(input, 'category')) record.category = category(input.category);
  if (has(input, 'impact')) record.impact = input.impact;
  if (has(input, 'collections')) record.collections = names(input.collections);
  else if (has(input, 'collection')) {
    const primary = field(input.collection, 100, 'Choose a valid collection name.').trim();
    record.collections = unique([primary, ...record.collections.filter(value => value !== record.collection)].filter(Boolean));
  }
  record.collection = record.collections[0] || '';
  if (has(input, 'body')) record.body = field(input.body, 100000, 'The note exceeds 100,000 characters.');
  else {
    for (const [key, heading, max] of [['notes', 'User notes', 20000], ['strengths', 'Strengths', 5000], ['limitations', 'Limitations', 5000]]) {
      if (has(input, key)) record.body = withSection(record.body, heading, field(input[key], max, `${heading} is too long.`));
    }
  }
  if (!has(input, 'trashed')) {
    if (record.url) record.url = address(record.url, true);
    if (record.urls) record.urls = record.urls.map(url => address(url, true));
    record.body = inntakeLinkCleanup.cleanText(record.body);
  }
  record.revision = crypto.randomUUID();
  record.updatedAt = new Date().toISOString();
  const edited = normalizeRecord(record);
  data.items[data.items.indexOf(record)] = edited;
  const added = edited.collections.filter(collection => !data.collections.includes(collection));
  for (const collection of added) { data.collections.push(collection); data.settings.parents[collection] = null; }
  save(storage, data, added.length > 0);
  return display(edited);
}

function saveCollection(storage, input, iconOnly) {
  const data = load(storage);
  if (input.revision !== data.settingsRevision) throw new LocalError('Collections changed elsewhere. Refresh and try again.', 409);
  const collection = name(iconOnly ? input.collection : input.name);
  const settings = data.settings;
  const exists = data.collections.includes(collection);
  if (iconOnly) {
    if (!exists) throw new LocalError('Unknown collection.');
  } else {
    if (typeof input.create !== 'boolean' || typeof input.pinned !== 'boolean') throw new LocalError('Choose valid collection settings.');
    if (input.create === exists) throw new LocalError(exists ? 'A collection with that name already exists.' : 'Unknown collection.');
    const parent = input.parent === null ? null : name(input.parent);
    if (parent !== null && !has(settings.parents, parent)) throw new LocalError('Unknown parent collection.');
    if (!exists) data.collections.push(collection);
    settings.parents[collection] = parent;
    assertHierarchy(settings.parents);
    settings.pinned = settings.pinned.filter(value => value !== collection);
    if (input.pinned) settings.pinned.push(collection);
    if (has(input, 'appearance')) {
      if (input.appearance === null) delete settings.appearance[collection];
      else settings.appearance[collection] = validatedAppearance(input.appearance);
    }
    if (has(input, 'order')) {
      const order = names(input.order);
      if (order.length !== data.collections.length || order.length !== input.order.length || order.some(value => !has(settings.parents, value))) throw new LocalError('Collection order must include each collection once.');
      settings.order = order;
    }
  }
  if (has(input, 'icon')) {
    if (input.icon === null) delete settings.icons[collection];
    else settings.icons[collection] = validatedIcon(input.icon);
  }
  if (!iconOnly && !exists && has(input, 'collectionId') && input.collectionId !== null) {
    if (typeof input.collectionId !== 'string' || !uuid.test(input.collectionId)) throw new LocalError('Invalid collection ID.');
    if (Object.values(settings.collectionIds || {}).includes(input.collectionId)) {
      throw new LocalError('Collection ID is already assigned to another collection.', 409);
    }
    (settings.collectionIds ??= dictionary())[collection] = input.collectionId;
  }
  save(storage, data, true);
  return iconOnly ? {icons: settings.icons, revision: data.settingsRevision} : {settings, revision: data.settingsRevision};
}

async function restore(storage, {backup,files}) {
  const data = load(storage);
  const existingIds = data.settings.collectionIds || dictionary();
  const incomingIds = backup.settings.collectionIds || dictionary();
  const usedByOther = new Map(Object.entries(existingIds).map(([k, v]) => [v, k]));
  for (const [col, cid] of Object.entries(incomingIds)) {
    if (has(existingIds, col) && existingIds[col] !== cid) {
      throw new LocalError(`Collection ID conflict for "${col}".`, 409);
    }
    const ownerCol = usedByOther.get(cid);
    if (ownerCol && ownerCol !== col) {
      throw new LocalError(`Collection ID conflict: "${cid}" already belongs to "${ownerCol}".`, 409);
    }
  }
  const ids = new Set(data.items.map(item => item.id));
  const added = backup.items.filter(item => !ids.has(item.id));
  const newCollections = backup.collections.filter(collection => !data.collections.includes(collection));
  const empty = !data.collections.length && !data.items.length;
  for (const collection of newCollections) {
    data.collections.push(collection);
    data.settings.parents[collection] = backup.settings.parents[collection];
    if (has(backup.settings.icons, collection)) data.settings.icons[collection] = backup.settings.icons[collection];
    if (has(backup.settings.appearance, collection)) data.settings.appearance[collection] = backup.settings.appearance[collection];
    if (backup.settings.pinned.includes(collection)) data.settings.pinned.push(collection);
  }
  data.settings.order.push(...backup.settings.order.filter(collection => newCollections.includes(collection)));
  assertHierarchy(data.settings.parents);
  const linkCount = data.settings.youtubePlaylists.length;
  let settingsUpdated = false;
  if (empty) data.settings = {...backup.settings, youtubeRequests:[]};
  else {
    const existing = new Set(data.settings.youtubePlaylists.map(row=>JSON.stringify([row.collection,row.id])));
    data.settings.youtubePlaylists.push(...backup.settings.youtubePlaylists.filter(row=>!existing.has(JSON.stringify([row.collection,row.id]))));
    for (const name of newCollections) {
      if (Object.hasOwn(backup.settings.sharedRepositories,name)) data.settings.sharedRepositories[name] = backup.settings.sharedRepositories[name];
    }
    data.settings.collectionIds ??= dictionary();
    for (const [col, cid] of Object.entries(incomingIds)) {
      if (data.collections.includes(col) && !has(data.settings.collectionIds, col)) {
        data.settings.collectionIds[col] = cid;
        settingsUpdated = true;
      }
    }
    for (const [k, v] of Object.entries(backup.settings)) {
      if (!knownSettingsKeys.has(k) && !forbiddenSettingsKeys.has(k) && !has(data.settings, k)) {
        data.settings[k] = v;
        settingsUpdated = true;
      }
    }
  }
  const fileCount = await prepareFiles(storage,files,added,empty);
  if (added.length || newCollections.length || fileCount || data.settings.youtubePlaylists.length !== linkCount || settingsUpdated) {
    data.items.push(...added);
    save(storage, data, newCollections.length > 0 || settingsUpdated);
  }
  return {added: added.length, skipped:backup.items.length-added.length};
}

const json = (value, status = 200, headers = {}) => Response.json(value, {status, headers});

export function createLocalFetch(storage, nativeFetch, base = appBase, {metadataQueue, playlistQueue} = {}) {
  const youtubeQueue = metadataQueue || localYouTubeQueue(storage, nativeFetch);
  const deviceQueue = playlistQueue || localPlaylistQueue(storage, nativeFetch, base);
  return async (input, init = {}) => {
    const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url, base);
    if (url.origin !== base.origin) return nativeFetch(input, init);
    if (url.pathname === '/lucide-icons.json') return nativeFetch(new URL('./lucide-icons.json', base), init);
    const method = (init.method ?? input.method ?? 'GET').toUpperCase();
    const route = url.pathname;
    if (!route.startsWith('/api/') && !route.startsWith('/files/')) return nativeFetch(input, init);
    if (route.startsWith('/api/auth/') || route.startsWith('/api/github/') || route.startsWith('/api/share/')) {
      return nativeFetch(input, init);
    }
    try {
      if (method === 'GET' && route === '/api/health') return json({app: 'personal-reference-library', libraryId});
      if (method === 'GET' && route === '/api/catalog') {
        const device = await deviceQueue.snapshot();
        const data = load(storage);
        const result = catalog(data, device.jobs);
        deviceQueue.resume();
        youtubeQueue.enqueue(data.items.filter(item => !item.trashed && isYouTubePlaceholder(item)));
        if (globalThis.navigator?.onLine !== false) {
          // Repair legacy auto-titled captures, one per catalog visit.
          const item = data.items.find(item => item.captureHash && !item.trashed && item.url && !attemptedRedditTitles.has(item.id)
            && (item.title === new URL(item.url).hostname || /^(Reddit post|Post in r\/[a-z0-9_]+)$/i.test(item.title))
            && redditPost(new URL(item.url)));
          if (item) void enrichLinkTitle(storage, nativeFetch, item);
        }
        return json(result);
      }
      if (method === 'GET' && route === '/api/backup.zip') {
        try {
          // Freeze only the record and blob references. Compression runs after
          // releasing the capture lock; referenced blobs are immutable.
          const snapshot = async () => {
            if (storage.refresh) await storage.refresh();
            return {data:load(storage), index:await storage.archiveIndex?.() || {}};
          };
          const {data,index} = storage.refresh ? await exclusive(snapshot) : await snapshot();
          const blob = await makeArchive(data,storage,index);
          return new Response(blob,{headers:{'Content-Disposition':'attachment; filename="inntake-library.zip"'}});
        } catch (err) { throw new LocalError(err.message); }
      }
      if (method === 'GET' && route === '/api/backup') return json({format: backupFormat, ...load(storage)}, 200, {'Content-Disposition': 'attachment; filename="inntake-library.json"'});
      if (method === 'GET' && route.startsWith('/files/')) {
        const body = markdown(storage, route.slice('/files/'.length));
        if (body !== null) return new Response(body, {headers: {'Content-Type': 'text/plain; charset=utf-8'}});
      }
      if (method !== 'POST') return json({error: 'This feature is unavailable in the browser library.'}, 404);
      const raw = init.body ?? (input instanceof Request ? await input.text() : '');
      if (route === '/api/restore') {
        try {
          const parsed = await parseArchive(raw,normalizeLibrary);
          return json(await writeLibrary(storage, () => restore(storage, parsed)));
        } catch (err) {
          if (err instanceof LocalError || err.name === 'QuotaExceededError') throw err;
          throw new LocalError(err.message);
        }
      }
      const data = JSON.parse(raw);
      if (!object(data)) throw new LocalError('Expected a JSON object.');
      if (route === '/api/youtube-playlist') {
        try { return json(await deviceQueue.enqueue(data)); }
        catch (error) { throw new LocalError(error.message); }
      }
      if (route === '/api/items') {
        const result = await writeLibrary(storage, () => capture(storage, data));
        if (result.created && result.source.url && !data.title?.trim()) {
          if (youtubeId(result.source.url)) youtubeQueue.enqueue([result.source]);
          else void enrichLinkTitle(storage, nativeFetch, result.source);
        }
        return json(result, result.created ? 201 : 200);
      }
      if (route === '/api/collections' || route === '/api/collection-icon') return json(await writeLibrary(storage, () => saveCollection(storage, data, route.endsWith('icon'))));
      const itemRoute = /^\/api\/items\/([0-9a-f-]{36})$/.exec(route);
      if (itemRoute) return json(await writeLibrary(storage, () => edit(storage, itemRoute[1], data)));
      return json({error: 'This feature is unavailable in the browser library.'}, 404);
    } catch (error) {
      if (error instanceof LocalError) return json({error: error.message}, error.status);
      if (error instanceof SyntaxError) return json({error: 'Could not read the JSON data.'}, 400);
      if (error.name === 'QuotaExceededError') return json({error: 'Browser storage is full. Export a JSON backup first.'}, 507);
      return json({error: 'This browser could not access the saved library.'}, 500);
    }
  };
}

function markdown(storage, path) {
  const id = entryPath.exec(path)?.[1];
  if (!id) return null;
  const record = load(storage).items.find(item => item.id === id);
  return record ? record.body : null;
}

if (typeof window !== 'undefined') {
  // Access the browser storage only when requested, so permission errors reach the viewer.
  let storage = {getItem: () => null};
  let youtubeQueue;
  let playlistQueue;
  const assets = new Map(), capturedAssets = new Map(), remoteUrls = new Map();
  let loadedAssets, assetPaths = Object.create(null), loadingAssets, assetIndexReady = false;
  const mimeTypes = {jpg:'image/jpeg', jpeg:'image/jpeg', png:'image/png', gif:'image/gif', webp:'image/webp', pdf:'application/pdf', md:'text/plain', txt:'text/plain', json:'text/plain'};
  const mimeFor = path => mimeTypes[path.split('.').at(-1).toLowerCase()] || 'application/octet-stream';
  async function loadAssets() {
    if (loadingAssets) return loadingAssets;
    loadingAssets = (async () => {
      const state = await readValue('state', 'assets');
      if (assetIndexReady && state?.head === loadedAssets) return;
      assetPaths = state?.paths || Object.create(null);
      for (const [key, asset] of assets) if (!(asset.capturedValue && !assetPaths[asset.path]) && assetPaths[asset.path] !== asset.sha) {
        URL.revokeObjectURL(asset.url); assets.delete(key);
      }
      loadedAssets = state?.head;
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
      chunks.push(bytes); size += bytes.length;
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
    readCached: readThumbnail, writeCached: writeThumbnail,
  });
  window.inntakeImageUrl = async (path, {thumbnail = true} = {}) => {
    if (!assetIndexReady) await loadAssets();
    if (!thumbnail && imagePaths.has(path) && !assetPaths[path]) return imagePaths.get(path);
    const info = assetPaths[path] || (await capturedAsset(path))?.sha;
    const capturedValue = imagePaths.get(path);
    if (!info) return null;
    const key = path + (thumbnail ? ':thumbnail' : ':original');
    const current = assets.get(key);
    if (current?.sha === info) return current.url;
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
    if (thumbnail && capturedAssets.has(path)) capturedAssets.get(path).bytes = null;
    return url;
  };
  window.inntakeLocalAssetUrl = path => window.inntakeImageUrl(path, {thumbnail: false});
  const remoteThumbnails = createRemoteThumbnailCache({network: window.fetch.bind(window), readCached: readThumbnail, writeCached: writeThumbnail});
  window.inntakeRemoteThumbnailUrl = async value => {
    const previous = remoteUrls.get(value);
    if (previous && (navigator.onLine === false || previous.expiresAt > Date.now())) {
      remoteUrls.delete(value); remoteUrls.set(value, previous);
      return previous.url;
    }
    const record = await remoteThumbnails.get(value);
    if (!record) return null;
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
      playlistQueue ||= localPlaylistQueue(view, window.fetch.bind(window));
      if (input === '/api/catalog') await loadAssets();
      const response = await createLocalFetch(view, window.fetch.bind(window), appBase, {metadataQueue: youtubeQueue, playlistQueue})(input, init);
      if (input === '/api/catalog') {
        for (const [path, asset] of capturedAssets) if (imagePaths.get(path) !== asset.value) capturedAssets.delete(path);
        for (const [key, asset] of assets) if (asset.capturedValue && imagePaths.get(asset.path) !== asset.capturedValue) {
          URL.revokeObjectURL(asset.url); assets.delete(key);
        }
      }
      return response;
    } catch (error) { return json({error: error.message || 'Could not open browser storage.'}, 500); }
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
        const bytes = Uint8Array.from(atob(base64), char => char.charCodeAt(0));
        const blob = new Blob([bytes], {type:header.slice(5,-7)});
        const url = URL.createObjectURL(blob);
        documents.set(path,{url, image});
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
    assets.clear(); capturedAssets.clear();
    youtubeQueue?.dispose();
    playlistQueue?.dispose();
    for (const document of documents.values()) URL.revokeObjectURL(document.url);
    documents.clear();
  });
  window.addEventListener('online', () => { youtubeQueue?.resume(); playlistQueue?.resume(); });
  window.addEventListener('offline', () => playlistQueue?.pause());
  globalThis.document?.addEventListener?.('visibilitychange', () => {
    if (!document.hidden) { youtubeQueue?.resume(); playlistQueue?.resume(); }
    else playlistQueue?.pause();
  });
}
