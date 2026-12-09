import './entry-text.js';
import {entryImages, imageTokens, safeImagePath} from './entry-images.js';
import {createLinkPreviewQueue, validSavedLinkPreview, previewImagePath} from './link-previews.js';
import {gitBlobId, makeArchive, parseArchive, prepareFiles} from './library-archive.js';
import {playlistRows, createDevicePlaylistQueue, mergeDevicePlaylistState, resolvePlaylistTarget} from './playlist-requests.js';
import {applyPlaylistSnapshot, applyPlaylistSnapshotAsync, createPublicPlaylistClient, planLegacyPlaylistMigration, preparePlaylistItemIds} from './youtube-playlist.js';
import {playlistScopeForStore, sameEntryContent} from './entry-identity.js';
import {entryMetadataExtras} from './github-codec.js';
import {exclusive, libraryView, mounted, readThumbnail, readValue, writeThumbnail, writeValues} from './browser-store.js';
import {createThumbnailCache} from './image-tools.js';
import {createRemoteThumbnailCache} from './remote-thumbnails.js';
import {createYouTubeMetadataQueue, isYouTubePlaceholder, youtubeVideoId} from './link-metadata.js';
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
  'parents', 'icons', 'appearance', 'pinned', 'order', 'collectionIds', 'collectionTrash',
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
  const host = url.hostname.toLowerCase().replace(/^(?:www\.|mobile\.|m\.)/, '');
  if (host === 'x.com' || host === 'twitter.com') {
    const status = /^\/([A-Za-z0-9_]{1,30})\/status\/\d+/.exec(url.pathname);
    if (status && !['i', 'web'].includes(status[1].toLowerCase())) return `Post by @${status[1]} on X`;
    if (/^\/(?:i\/(?:web\/)?)?status\/\d+/.test(url.pathname)) return 'Post on X';
  }
  if (host === 'instagram.com') {
    if (/^\/(?:[A-Za-z0-9_.]+\/)?reels?\/[^/]+/.test(url.pathname)) return 'Instagram reel';
    if (/^\/(?:[A-Za-z0-9_.]+\/)?p\/[^/]+/.test(url.pathname)) return 'Instagram post';
  }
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
  const preview = validSavedLinkPreview(value.linkPreview, record.id, record.url);
  if (preview) {
    record.linkPreview = preview;
    if (preview.image) record.sourcePaths = [...new Set([...(record.sourcePaths || []), preview.image])];
  }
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

export function collectionTrashRecords(settings) {
  const records = settings.collectionTrash === undefined ? [] : settings.collectionTrash;
  if (!Array.isArray(records)) throw new LocalError('Invalid deleted collections.');
  const result = records.map(value => ({...value}));
  const legacy = settings.collectionRecovery;
  if (legacy && !result.some(value => value.recoveryId === (legacy.recoveryId || 'legacy'))) result.push({...legacy, recoveryId: legacy.recoveryId || 'legacy'});
  else if (legacy?.pending) Object.assign(result.find(value => value.recoveryId === (legacy.recoveryId || 'legacy')), legacy);
  const seen = new Set();
  for (const value of result) {
    if (!object(value) || typeof value.recoveryId !== 'string' || (value.recoveryId !== 'legacy' && !uuid.test(value.recoveryId)) || seen.has(value.recoveryId) ||
        name(value.name) !== value.name || !Array.isArray(value.items) || value.items.some(id => !uuid.test(id)) || !Array.isArray(value.children) ||
        value.children.some(child => name(child) !== child) || !Array.isArray(value.playlists) || !Number.isInteger(value.index) || value.index < 0 ||
        (value.parent !== null && name(value.parent) !== value.parent)) throw new LocalError('Invalid deleted collection recovery.');
    seen.add(value.recoveryId);
    if (has(value, 'collectionIds') && !uuid.test(value.collectionIds)) throw new LocalError('Invalid deleted collection ID.');
    if (value.parentId != null && !uuid.test(value.parentId)) throw new LocalError('Invalid deleted parent ID.');
    if (value.icons !== undefined) validatedIcon(value.icons);
    if (value.appearance !== undefined) validatedAppearance(value.appearance);
    if (!object(value.childIds) || Object.entries(value.childIds).some(([child, id]) => name(child) !== child || id !== null && !uuid.test(id))) throw new LocalError('Invalid deleted child IDs.');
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
  const collectionTrash = collectionTrashRecords(settings);
  const extra = dictionary();
  for (const [k, v] of Object.entries(settings)) {
    if (!knownSettingsKeys.has(k) && !forbiddenSettingsKeys.has(k) && v !== undefined) extra[k] = v;
  }
  if (!settings.collectionRecovery?.pending) delete extra.collectionRecovery;
  return {version: 1, collections, items, settings: {...extra, collectionTrash, version: 1, youtubePlaylists:settings.youtubePlaylists || [], youtubeRequests:settings.youtubeRequests || [], sharedRepositories, parents, icons, appearance, pinned, order, collectionIds},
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

const catalogCache = new WeakMap();

function parseLibraryRaw(raw) {
  if (raw === null) return normalizeLibrary({version: 1, collections: [], items: []});
  try { return normalizeLibrary(JSON.parse(raw)); }
  catch { throw new LocalError('Could not read this browser’s saved library.', 500); }
}

export function load(storage) {
  return parseLibraryRaw(storage.getItem(libraryKey));
}

export function save(storage, data, settingsChanged = false) {
  data.revision = crypto.randomUUID();
  if (settingsChanged) data.settingsRevision = crypto.randomUUID();
  storage.setItem(libraryKey, JSON.stringify(data));
  catalogCache.delete(storage);
}

function display(record) {
  const body = globalThis.inntakeEntryText.canonicalBody(record);
  const item = {category: record.category, collection: record.collection, collections: record.collections, body: body, notes: record.note,
    strengths: section(body, 'Strengths'), limitations: section(body, 'Limitations'), archived: record.archived, trashed: record.trashed,
    core: record.core, impact: record.impact, titleSource:record.titleSource, revision: record.revision};
  const title = /^(?:(?:www|old|new|m)\.)?reddit\.com$|^redd\.it$/i.test(record.title) && record.url && redditPost(new URL(record.url))
    ? fallbackTitle(record.url) : record.title;
  const source = {id: record.id, title, summary: section(body, 'Summary') || record.youtubeAuthor || '', category: record.category, collection: record.collection,
    collections: record.collections, tags: [], addedAt: record.createdAt, updatedAt: record.updatedAt, url: record.url, urls: record.url ? [record.url] : [],
    path: `entries/${record.id}.md`, sourceType: 'note', images: [], attachments: [], fullText: body, relatedIds: []};
  if (record.canonical) {
    source.tags = record.tags;
    source.relatedIds = record.relatedIds;
    source.urls = record.urls;
    const files = record.sourcePaths.map(path => ({path, title:path.split('/').at(-1)}));
    source.images = files.filter(file => /\.(png|webp|jpe?g|gif)$/i.test(file.path));
    source.attachments = files.filter(file => !source.images.includes(file));
  }
  if (record.linkPreview) {
    source.linkPreview = record.linkPreview;
    source.images = source.images.filter(image => image.path !== record.linkPreview.image);
  }
  if (record.image) {
    const prefix = 'sources/' + record.id + '/image.';
    const path = record.sourcePaths?.find(path => path.startsWith(prefix) && /\.(jpe?g|png|webp|gif)$/i.test(path)) ||
      prefix + record.image.slice(11,record.image.indexOf(';')).replace(/^jpeg$/, 'jpg');
    imagePaths.set(path, record.image);
    source.images = [{path, title:record.title}]; source.sourceType = 'image'; source.urls = [];
  }
  source.images = entryImages(source, body);
  return {item, source, warning: null};
}

function catalog(data, playlistJobs = []) {
  imagePaths.clear();
  const records = data.items.map(display);
  return {sources: records.map(record => record.source), items: Object.fromEntries(records.map(record => [record.source.id, record.item])),
    errors: [], version: data.revision, libraryId, capabilities: {collectionRename: true}, publicationStates:Object.fromEntries(Object.entries(data.settings.publications?.shares||{}).map(([id,row])=>[id,row.state])), sharedRepositories:data.settings.sharedRepositories, collectionIds: data.settings.collectionIds || {},
    deletedCollections: collectionTrashRecords(data.settings).map(value => ({name:value.name, recoveryId:value.recoveryId, deletedAt:value.deletedAt || null, collectionId:value.collectionIds || null, icon:value.icons || null, parent:value.parent, parentId:value.parentId || null, childIds:value.childIds, count:value.items.length})),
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
  let localNamespace, identityTail = Promise.resolve();
  const identityStore = options.identityStore || (persistent ? {
    read: () => readValue('state', 'playlist-identity-v1'),
    write: value => writeValues('state', [['playlist-identity-v1', value]]), exclusive,
  } : {
    read: () => localNamespace, write: value => { localNamespace = value; },
    exclusive: operation => { const task = identityTail.then(operation); identityTail = task.catch(() => {}); return task; },
  });
  const report = detail => {
    options.report?.(detail);
    if (typeof window !== 'undefined') window.dispatchEvent(new CustomEvent('inntake-playlist-progress', {detail}));
  };
  const queue = createDevicePlaylistQueue({
    client: options.client || createPublicPlaylistClient({fetch: nativeFetch, base}),
    prepareItemIds: async videos => {
      const binding = options.readIdentityContext ? await options.readIdentityContext() : persistent ? await readValue('state', 'sync') : null;
      const scope = await playlistScopeForStore(identityStore, binding);
      return preparePlaylistItemIds(videos, {scope});
    },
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
        const heading = globalThis.inntakeEntryText.leadingTitle(current.body);
        current.body = globalThis.inntakeEntryText.hydrateGeneratedBody(current.body, globalThis.inntakeEntryText.generatedHeading(heading, current.url) ? heading : current.title, metadata.title);
        current.title = metadata.title;
        current.titleSource = 'metadata';
        current.revision = crypto.randomUUID();
        current.updatedAt = new Date().toISOString();
        if (metadata.author) current.youtubeAuthor = metadata.author;
        save(storage, data);
        if (typeof window !== 'undefined') window.dispatchEvent(new Event('inntake-metadata-saved'));
      });
    },
  });
  metadataQueues.set(storage, queue);
  return queue;
}

const linkPreviewQueues = new WeakMap();
export function localLinkPreviewQueue(storage, nativeFetch, options = {}) {
  if (linkPreviewQueues.has(storage)) return linkPreviewQueues.get(storage);
  const queue = createLinkPreviewQueue({fetch:nativeFetch, base:appBase, readState:options.read, writeState:options.write,
    ...(options.compact ? {compact:options.compact} : {}),
    async applyPreview(candidate, metadata) {
      const image = metadata.thumbnail;
      const path = image ? previewImagePath(candidate.id, await gitBlobId(image.bytes), image.mime) : null;
      return writeLibrary(storage, async () => {
        const data = load(storage), current = data.items.find(item => item.id === candidate.id);
        if (!current || current.trashed || current.url !== candidate.url || validSavedLinkPreview(current.linkPreview,current.id,current.url)) return;
        const preview = {url:current.url,title:metadata.title,description:metadata.description,retrievedAt:new Date().toISOString()};
        if (path && storage.stageArchive) {
          const incoming = {...current,sourcePaths:[...new Set([...(current.sourcePaths || []),path])]};
          await prepareFiles(storage,new Map([[path,image.bytes]]),[incoming],false);
          current.sourcePaths = incoming.sourcePaths; preview.image = path;
        }
        const previousTitle = current.title;
        if (metadata.title && current.title === candidate.title && current.titleSource !== 'manual' &&
            (current.titleSource === 'automatic' || current.captureHash && current.title === fallbackTitle(current.url))) {
          current.title=metadata.title; current.titleSource='metadata';
        }
        current.body = globalThis.inntakeEntryText.hydrateGeneratedBody(current.body, previousTitle, current.title, current.revision === candidate.revision ? metadata.description : '');
        current.linkPreview = preview;
        current.revision=crypto.randomUUID();current.updatedAt=new Date().toISOString();
        save(storage,data);
        if (typeof window !== 'undefined') window.dispatchEvent(new Event('inntake-metadata-saved'));
      });
    },
  });
  linkPreviewQueues.set(storage,queue);return queue;
}

// Explicit confirmed repair; do not infer ownership of a non-placeholder title.
function refreshVideoTitle(storage, id, input) {
  if (Object.keys(input).some(key=>!['image','revision'].includes(key))) throw new LocalError('Expected an image and the current entry revision.');
  const data = load(storage), record = data.items.find(item => item.id === id);
  if (!record || record.trashed) throw new LocalError('This video is no longer available.', 404);
  if (!youtubeVideoId(record.url)) throw new LocalError('Choose a YouTube video.');
  if (input.revision !== record.revision || input.url !== record.url || input.previousTitle !== record.title) {
    throw new LocalError('This item changed. Reload it before refreshing its title.', 409);
  }
  const title = field(input.title, 200, 'Use a shorter title.').trim();
  if (!title || /[\u0000-\u001f\u007f]/.test(title) || isYouTubePlaceholder({url: record.url, title})) throw new LocalError('YouTube did not return a video title.');
  const heading = globalThis.inntakeEntryText.leadingTitle(record.body);
  const oldHeading = record.titleSource !== 'manual' && globalThis.inntakeEntryText.generatedHeading(heading, record.url) ? heading : record.title;
  const body = globalThis.inntakeEntryText.hydrateGeneratedBody(record.body, oldHeading, title);
  if (title === record.title && body === record.body) return {changed: false, ...display(record)};
  record.body = body;
  record.title = title;
  record.titleSource = 'metadata';
  record.updatedAt = new Date().toISOString();
  record.revision = crypto.randomUUID();
  save(storage, data);
  return {changed: true, ...display(record)};
}

async function addEntryImage(storage, id, input) {
  if (Object.keys(input).some(key=>!['image','revision'].includes(key))) throw new LocalError('Expected an image and the current entry revision.');
  const data = load(storage), record = data.items.find(item => item.id === id);
  if (!record || record.trashed) throw new LocalError('Restore or reopen this entry before adding an image.', 409);
  if (input.revision !== record.revision) throw new LocalError('This entry changed elsewhere. Your image was not added.', 409);
  const value = imageData(input.image);
  if (!value) throw new LocalError('Choose an image.');
  const [header, encoded] = value.split(','), mime = header.slice(5, header.indexOf(';'));
  const bytes = Uint8Array.from(atob(encoded), char => char.charCodeAt(0));
  const png = bytes[0]===137 && bytes[1]===80 && bytes[2]===78 && bytes[3]===71;
  const jpeg = bytes[0]===255 && bytes[1]===216 && bytes[2]===255;
  const gif = bytes[0]===71 && bytes[1]===73 && bytes[2]===70;
  const webp = String.fromCharCode(...bytes.slice(0,4))==='RIFF' && String.fromCharCode(...bytes.slice(8,12))==='WEBP';
  if (!bytes.length || bytes.length > 12*1024*1024 || !({'image/png':png,'image/jpeg':jpeg,'image/gif':gif,'image/webp':webp})[mime]) throw new LocalError('Choose a valid image up to 12 MiB.');
  const ext = mime.split('/')[1].replace('jpeg','jpg'), path = `sources/${id}/image-${crypto.randomUUID()}.${ext}`;
  const archiveIndex=await storage.archiveIndex?.();
  if ((record.sourcePaths || []).length>=256 || Object.keys(archiveIndex?.paths || {}).filter(path=>path.startsWith(`sources/${id}/`)).length>=256) throw new LocalError('This entry has reached its attachment history limit.');
  const files=new Map([[path,bytes]]);
  if(record.image){
    const prefix=`sources/${id}/image.`,old=(record.sourcePaths || []).find(path=>path.startsWith(prefix))||prefix+record.image.slice(11,record.image.indexOf(';')).replace('jpeg','jpg');
    if(!archiveIndex?.paths?.[old])files.set(old,Uint8Array.from(atob(record.image.split(',')[1]),char=>char.charCodeAt(0)));
  }
  if(Object.keys(archiveIndex?.paths||{}).filter(path=>path.startsWith(`sources/${id}/`)).length+files.size>256)throw new LocalError('This entry has reached its attachment history limit.');
  await prepareFiles(storage,files,[{sourcePaths:[...files.keys()]}],false);
  return {...display(record),path};
}

async function edit(storage, id, input) {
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
  if (has(input, 'body')) {
    const baseline = globalThis.inntakeEntryText.canonicalBody(record);
    let body = field(input.body, 100000, 'The note exceeds 100,000 characters.');
    const oldHeading = globalThis.inntakeEntryText.leadingTitle(record.body);
    if (baseline !== record.body && globalThis.inntakeEntryText.leadingTitle(body) === oldHeading) {
      body = globalThis.inntakeEntryText.hydrateGeneratedBody(body, oldHeading, record.title);
    }
    const title = globalThis.inntakeEntryText.editedTitle(baseline, body);
    if (title) { record.title = title; record.titleSource = 'manual'; }
    const existingPaths=record.sourcePaths || [],activePaths=[...new Set(imageTokens(body).map(image=>image.path))];
    const managed=body.includes('<!-- inntake:images -->');
    const addedPaths=activePaths.filter(path=>!existingPaths.includes(path));
    const inline=/^data:image\/(png|jpeg|gif|webp);base64,([A-Za-z0-9+/]+=*)$/.exec(record.image || '');
    const primary=inline?`sources/${id}/image.${inline[1]==='jpeg'?'jpg':inline[1]}`:null;
    const nextPaths=managed?[...existingPaths.filter(path=>! /\.(?:png|jpe?g|gif|webp)$/i.test(path)),...activePaths]:[...new Set([...existingPaths,...addedPaths])];
    if(new Set(nextPaths).size>256)throw new LocalError('This entry has reached its attachment limit.');
    const index=await storage.archiveIndex?.();
    if(addedPaths.some(path=>!path.startsWith(`sources/${id}/`)||!index?.paths?.[path]&&path!==primary))throw new LocalError('An image is not saved on this device. Add it again before saving.');
    // History stays in the global asset index, not public entry metadata. Stage
    // the real inline original before clearing its inactive pointer.
    if(primary && !index?.paths?.[primary] && (managed || addedPaths.includes(primary))) {
      const bytes=Uint8Array.from(atob(inline[2]),char=>char.charCodeAt(0));
      await prepareFiles(storage,new Map([[primary,bytes]]),[{sourcePaths:[primary]}],false);
    }
    if(managed || addedPaths.length){
      record.canonical=true;record.tags ||= [];record.relatedIds ||= [];record.urls ||= record.url?[record.url]:[];
      record.sourcePaths=[...new Set(nextPaths)];
    }
    if(managed){
      if(primary && !activePaths.includes(primary))delete record.image;
      if(record.linkPreview?.image && !activePaths.includes(record.linkPreview.image)){record.linkPreview={...record.linkPreview};delete record.linkPreview.image;}
    }
    record.body = body;
  }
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
  if (edited.collections.some(collection => !data.collections.includes(collection))) throw new LocalError('Choose an existing collection.');
  save(storage, data);
  return display(edited);
}

function changeCollectionLifecycle(storage, input) {
  const data = load(storage), settings = data.settings;
  if (input.revision !== data.settingsRevision) throw new LocalError('Collections changed elsewhere. Refresh and try again.', 409);
  const collection = name(input.name), restoring = input.action === 'restore';
  if (!['delete', 'restore'].includes(input.action)) throw new LocalError('Unknown collection action.');
  const pending = settings.collectionRecovery;
  if (pending?.pending && (!restoring || (input.recoveryId || settings.collectionTrash.findLast(row => row.name === collection)?.recoveryId) !== (pending.recoveryId || 'legacy'))) throw new LocalError('Restore the interrupted collection change first.', 409);
  if (restoring) {
    const recovery = settings.collectionTrash.findLast(value => value.name === collection && (!input.recoveryId || value.recoveryId === input.recoveryId));
    if (data.collections.includes(collection)) throw new LocalError(`A collection named “${collection}” already exists. Nothing changed.`, 409);
    if (!object(recovery) || recovery.name !== collection || !Array.isArray(recovery.items) || !Array.isArray(recovery.children) || !Array.isArray(recovery.playlists) || !Number.isInteger(recovery.index) || recovery.index < 0 || data.collections.includes(collection)) throw new LocalError('This collection cannot be restored. Refresh and try again.', 409);
    const originalParent = recovery.parentId ? Object.keys(settings.collectionIds).find(key => settings.collectionIds[key] === recovery.parentId) : recovery.parent;
    const parent = originalParent && data.collections.includes(originalParent) ? originalParent : null;
    data.collections.push(collection); settings.parents[collection] = parent;
    for (const key of ['icons', 'appearance', 'collectionIds']) {
      if (has(recovery, key)) {
        if (key === 'collectionIds' && Object.values(settings.collectionIds).includes(recovery[key])) throw new LocalError('That collection ID is already in use.', 409);
        settings[key][collection] = recovery[key];
      }
    }
    if (recovery.pinned) settings.pinned.push(collection);
    settings.order.splice(Math.min(recovery.index, settings.order.length), 0, collection);
    for (const previous of recovery.children) {
      const id = recovery.childIds[previous];
      const child = id ? Object.keys(settings.collectionIds).find(key => settings.collectionIds[key] === id) : previous;
      if (child && has(settings.parents, child) && settings.parents[child] === parent && (settings.collectionIds[child] || null) === (id || null)) settings.parents[child] = collection;
    }
    for (const item of data.items) if (recovery.items.includes(item.id) && !item.collections.includes(collection)) {
      item.collections.push(collection); item.collection = item.collections[0] || ''; item.updatedAt = new Date().toISOString(); item.revision = crypto.randomUUID();
    }
    settings.youtubePlaylists.push(...recovery.playlists.filter(link => !settings.youtubePlaylists.some(old => old.id === link.id && old.collection === link.collection)));
    settings.collectionTrash = settings.collectionTrash.filter(value => value.recoveryId !== recovery.recoveryId);
    delete settings.collectionRecovery;
  } else {
    if (settings.collectionRecovery?.pending) throw new LocalError('Restore the interrupted collection change first.', 409);
    if (!data.collections.includes(collection)) throw new LocalError('Unknown collection.');
    const parent = settings.parents[collection] || null;
    const recovery = {recoveryId:crypto.randomUUID(), deletedAt:new Date().toISOString(), name: collection, parent, parentId:settings.collectionIds[parent] || null, index: Math.max(0, settings.order.indexOf(collection)), pinned: settings.pinned.includes(collection),
      children: Object.keys(settings.parents).filter(child => settings.parents[child] === collection), items: data.items.filter(item => item.collections.includes(collection)).map(item => item.id),
      playlists: settings.youtubePlaylists.filter(link => link.collection === collection)};
    recovery.childIds = Object.fromEntries(recovery.children.map(child => [child, settings.collectionIds[child] || null]));
    for (const key of ['icons', 'appearance', 'collectionIds']) { if (has(settings[key], collection)) recovery[key] = settings[key][collection]; delete settings[key][collection]; }
    for (const child of recovery.children) settings.parents[child] = parent;
    delete settings.parents[collection];
    settings.pinned = settings.pinned.filter(value => value !== collection); settings.order = settings.order.filter(value => value !== collection);
    settings.youtubePlaylists = settings.youtubePlaylists.filter(link => link.collection !== collection);
    settings.youtubeRequests = settings.youtubeRequests.filter(link => link.collection !== collection);
    data.collections = data.collections.filter(value => value !== collection);
    for (const item of data.items) if (item.collections.includes(collection)) {
      item.collections = item.collections.filter(value => value !== collection); item.collection = item.collections[0] || ''; item.updatedAt = new Date().toISOString(); item.revision = crypto.randomUUID();
    }
    settings.collectionTrash.push(recovery);
  }
  // Revalidate the staged graph and stable IDs before the single atomic save.
  const checked = normalizeLibrary(data);
  save(storage, checked, true);
  return {settings: checked.settings, revision: checked.settingsRevision};
}

// Rename the label attached to a stable collection, never copy its items.
export function renameCollectionData(data, previousName, collection) {
  const settings = data.settings, id = settings.collectionIds?.[previousName];
  if (previousName === collection) return data;
  if (!data.collections.includes(previousName)) throw new LocalError('Unknown collection.');
  if (data.collections.includes(collection)) throw new LocalError('A collection with that name already exists.', 409);
  if (settings.collectionRecovery?.pending) throw new LocalError('Restore the interrupted collection change first.', 409);
  const replace = value => value === previousName ? collection : value;
  data.collections = data.collections.map(replace);
  for (const key of ['parents', 'icons', 'appearance', 'collectionIds', 'sharedRepositories']) {
    const values = settings[key];
    if (!object(values)) continue;
    settings[key] = dictionary(Object.fromEntries(Object.entries(values).map(([name, value]) => [replace(name), key === 'parents' ? replace(value) : value])));
  }
  for (const key of ['pinned', 'order']) settings[key] = (settings[key] || []).map(replace);
  for (const key of ['youtubePlaylists', 'youtubeRequests']) for (const row of settings[key] || []) row.collection = replace(row.collection);
  for (const row of [...(settings.collectionTrash || []), ...(settings.collectionRecovery ? [settings.collectionRecovery] : [])]) {
    if (row.parent === previousName && (!row.parentId || row.parentId === id)) row.parent = collection;
    if (row.children?.includes(previousName) && (!row.childIds?.[previousName] || row.childIds[previousName] === id)) {
      row.children = row.children.map(replace);
      if (row.childIds && has(row.childIds, previousName)) { row.childIds[collection] = row.childIds[previousName]; delete row.childIds[previousName]; }
    }
  }
  for (const item of data.items) {
    if (!item.collections.includes(previousName)) continue;
    item.collections = item.collections.map(replace); item.collection = item.collections[0] || '';
    // The logical membership did not change; retain content timestamps/flags.
    item.revision = crypto.randomUUID();
  }
  return data;
}

function saveCollection(storage, input, iconOnly) {
  if (!iconOnly && input.action) return changeCollectionLifecycle(storage, input);
  const data = load(storage);
  if (input.revision !== data.settingsRevision) throw new LocalError('Collections changed elsewhere. Refresh and try again.', 409);
  const collection = name(iconOnly ? input.collection : input.name);
  const settings = data.settings;
  let exists = data.collections.includes(collection);
  const previous = !iconOnly && has(input, 'previousName') ? name(input.previousName) : collection;
  if (!iconOnly && input.create && previous !== collection) throw new LocalError('Choose a valid new collection.');
  if (!iconOnly && !input.create && previous !== collection) {
    if (!data.collections.includes(previous)) throw new LocalError('Unknown collection.');
    if (exists) throw new LocalError('A collection with that name already exists.', 409);
    settings.collectionIds[previous] ??= crypto.randomUUID();
    renameCollectionData(data, previous, collection);
    exists = true;
  }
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
  // Preflight every incoming ID before filtering additions or staging bytes.
  // An exported backup remains intact when it conflicts with a current entry.
  const currentItems = new Map(data.items.map(item => [item.id, item]));
  const index = await storage.archiveIndex?.() || {};
  for (const incoming of backup.items) {
    const current = currentItems.get(incoming.id);
    if (!current) continue;
    if (!sameEntryContent(current, incoming)) throw new LocalError('This backup contains a different version of “' + incoming.title + '” (' + incoming.id + '). Nothing was imported; both your library and backup are unchanged.', 409);
    const path = 'entries/' + incoming.id + '.md';
    if (files.has(path)) {
      const original = index.files?.[path] ? await storage.getBlob?.(index.files[path]) : null;
      const stable = value => JSON.stringify(Object.fromEntries(Object.entries(value).sort(([a],[b]) => a.localeCompare(b))));
      if (stable(entryMetadataExtras(original)) !== stable(entryMetadataExtras(files.get(path)))) throw new LocalError('This backup has different extra metadata for “' + incoming.title + '”. Nothing was imported.', 409);
    }
  }
  for (const [path, bytes] of files) {
    if (path.startsWith('sources/') && index.paths?.[path] && index.paths[path] !== await gitBlobId(bytes)) throw new LocalError('This backup has different attachment bytes at ' + path + '. Nothing was imported.', 409);
  }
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
  const mergedTrash = new Map(collectionTrashRecords(data.settings).map(row => [row.recoveryId, row]));
  let trashChanged = false;
  for (const row of collectionTrashRecords(backup.settings)) {
    if (mergedTrash.has(row.recoveryId) && JSON.stringify(mergedTrash.get(row.recoveryId)) !== JSON.stringify(row)) throw new LocalError('Deleted collection recovery conflicts with this backup.', 409);
    if (!mergedTrash.has(row.recoveryId)) { mergedTrash.set(row.recoveryId, row); trashChanged = true; }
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
  let settingsUpdated = trashChanged;
  data.settings.collectionTrash = [...mergedTrash.values()];
  if (empty) data.settings = {...backup.settings, collectionTrash:[...mergedTrash.values()], youtubeRequests:[]};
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
    storage.markRestored?.();
    data.items.push(...added);
    save(storage, data, newCollections.length > 0 || settingsUpdated);
  }
  return {added: added.length, skipped:backup.items.length-added.length};
}

const json = (value, status = 200, headers = {}) => Response.json(value, {status, headers});

export function createLocalFetch(storage, nativeFetch, base = appBase, {metadataQueue, playlistQueue, linkPreviewQueue} = {}) {
  const youtubeQueue = metadataQueue || localYouTubeQueue(storage, nativeFetch);
  const deviceQueue = playlistQueue || localPlaylistQueue(storage, nativeFetch, base);
  const genericQueue = linkPreviewQueue || localLinkPreviewQueue(storage,nativeFetch);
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
        const raw = storage.getItem(libraryKey);
        const jobsKey = JSON.stringify(device.jobs || []);
        let cached = catalogCache.get(storage);
        if (!cached || cached.raw !== raw || cached.jobsKey !== jobsKey) {
          const data = parseLibraryRaw(raw);
          const result = catalog(data, device.jobs);
          // A successfully decoded snapshot distinguishes an intentional local
          // empty library from a browser with no saved catalog at all.
          result.deviceSnapshotPresent = raw !== null;
          cached = {
            raw,
            jobsKey,
            bodyText: JSON.stringify(result),
            imageEntries: [...imagePaths.entries()],
            youtubeCandidates: data.items.filter(item => !item.trashed && isYouTubePlaceholder(item)),
            genericCandidates: data.items,
          };
          catalogCache.set(storage, cached);
        } else {
          imagePaths.clear();
          for (const [path, value] of cached.imageEntries) imagePaths.set(path, value);
        }
        deviceQueue.resume();
        youtubeQueue.enqueue(cached.youtubeCandidates);
        genericQueue.enqueue(cached.genericCandidates);
        return new Response(cached.bodyText, {status: 200, headers: {'Content-Type': 'application/json'}});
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
        if (result.created && result.source.url) {
          if (youtubeId(result.source.url)) {
            if (!data.title?.trim()) youtubeQueue.enqueue([{...result.source, titleLanguage: data.titleLanguage}]);
          } else genericQueue.enqueue([load(storage).items.find(item => item.id === result.source.id)]);
        }
        return json(result, result.created ? 201 : 200);
      }
      if (route === '/api/collections' || route === '/api/collection-icon') return json(await writeLibrary(storage, () => saveCollection(storage, data, route.endsWith('icon'))));
      const imageRoute = /^\/api\/items\/([0-9a-f-]{36})\/images$/.exec(route);
      if (imageRoute) return json(await writeLibrary(storage, () => addEntryImage(storage, imageRoute[1], data)));
      const titleRoute = /^\/api\/items\/([0-9a-f-]{36})\/video-title$/.exec(route);
      if (titleRoute) return json(await writeLibrary(storage, () => refreshVideoTitle(storage, titleRoute[1], data)));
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
  let genericQueue;
  const assets = new Map(), capturedAssets = new Map(), remoteUrls = new Map();
  let loadedAssets, assetPaths = Object.create(null), loadingAssets, assetIndexReady = false;
  const mimeTypes = {jpg:'image/jpeg', jpeg:'image/jpeg', png:'image/png', gif:'image/gif', webp:'image/webp', pdf:'application/pdf', md:'text/plain', txt:'text/plain', json:'text/plain'};
  const mimeFor = path => mimeTypes[path.split('.').at(-1).toLowerCase()] || 'application/octet-stream';
  async function loadAssets(force = false) {
    if (loadingAssets) { await loadingAssets; if (!force) return; }
    loadingAssets = (async () => {
      const state = await readValue('state', 'assets');
      if (!force && assetIndexReady && state?.head === loadedAssets) return;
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
      genericQueue ||= localLinkPreviewQueue(view, window.fetch.bind(window), {read:() => readValue('state','linkPreviews'),write:value => writeValues('state',[['linkPreviews',value]])});
      if (input === '/api/catalog') await loadAssets();
      const response = await createLocalFetch(view, window.fetch.bind(window), appBase, {metadataQueue: youtubeQueue, playlistQueue, linkPreviewQueue:genericQueue})(input, init);
      const target = new URL(typeof input === 'string' || input instanceof URL ? input : input.url, appBase);
      const method = (init?.method ?? input?.method ?? 'GET').toUpperCase();
      if (response.ok && method === 'POST' && (/^\/api\/items\/[0-9a-f-]{36}\/images$/.test(target.pathname) || target.pathname === '/api/restore')) {
        // A staged file is available before the next catalog poll. The private
        // asset index may retain the same sync head while gaining local paths.
        try { await loadAssets(true); } catch { assetIndexReady = false; }
      }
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
    genericQueue?.dispose();
    playlistQueue?.dispose();
    for (const document of documents.values()) URL.revokeObjectURL(document.url);
    documents.clear();
  });
  window.addEventListener('online', () => { youtubeQueue?.resume(); playlistQueue?.resume(); genericQueue?.resume(); });
  window.addEventListener('offline', () => {playlistQueue?.pause();genericQueue?.pause();});
  globalThis.document?.addEventListener?.('visibilitychange', () => {
    if (!document.hidden) { youtubeQueue?.resume(); playlistQueue?.resume(); genericQueue?.resume(); }
    else {playlistQueue?.pause();genericQueue?.pause();}
  });
}
