import {base64Bytes} from './base64.js';
import '../links/link-cleanup.js';
import {validSavedLinkPreview} from '../links/link-previews.js';
import {exclusive, mounted} from './browser-store.js';

export const libraryKey = 'inntake-local-library-v1';
export const libraryId = 'inntake-browser-library' + (mounted === null ? '' : ':' + mounted.toLowerCase());
export const backupFormat = 'inntake-local-library';
export const categories = new Set(['', 'idea', 'consideration', 'question', 'todo', 'resource', 'reference', 'bookmark', 'project-log']);
export const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export const entryPath = /^entries\/([0-9a-f-]{36})\.md$/;
export const appBase = new URL('../', import.meta.url);
export const has = (record, key) => Object.hasOwn(record, key);
export const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
export const dictionary = value => Object.assign(Object.create(null), value);
export const unique = values => [...new Set(values)];
export const forbiddenSettingsKeys = new Set([
  'grants', 'acls', 'acl', 'public_links', 'publicLinks', 'agents',
  'receipts', 'activity', 'pending_op', 'pendingOp', 'privateRegistry',
  'private_registry', 'credentials', 'credential', 'tokens', 'token',
  'token_hash', 'tokenHash', 'access', 'sidecar',
]);
export const knownSettingsKeys = new Set([
  'version', 'youtubePlaylists', 'youtubeRequests', 'sharedRepositories',
  'parents', 'icons', 'appearance', 'pinned', 'playlistCollections', 'order', 'collectionIds', 'collectionTrash',
]);

export class LocalError extends Error {
  constructor(message, status = 400) { super(message); this.status = status; }
}

export function field(value, max, message) {
  if (typeof value !== 'string' || value.length > max) throw new LocalError(message);
  return value;
}

export function name(value) {
  const text = field(value, 100, 'Use a collection name up to 100 characters.').trim();
  if (!text || /[\u0000-\u001f\u007f]/.test(text)) throw new LocalError('Choose a valid collection name.');
  return text;
}

export function names(values) {
  if (!Array.isArray(values)) throw new LocalError('Choose valid collection names.');
  return unique(values.map(name));
}

export function address(value, cleanup = false) {
  const text = field(value, 8192, 'Enter a valid HTTP or HTTPS link.').trim();
  let url;
  try { url = new URL(text); } catch {}
  if (!/^https?:\/\//i.test(text) || /[\s\x00-\x1f\x7f<>\\]/.test(text) || !url?.hostname || url.username || url.password) {
    throw new LocalError('Enter a valid HTTP or HTTPS link without credentials.');
  }
  return cleanup ? inntakeLinkCleanup.cleanUrl(url.href) : url.href;
}

export function youtubeId(value) {
  const url = new URL(value);
  const host = url.hostname.toLowerCase().replace(/^(www\.|m\.|music\.)/, '');
  let id;
  if (host === 'youtu.be') id = url.pathname.split('/')[1];
  if (['youtube.com', 'youtube-nocookie.com'].includes(host)) {
    id = url.pathname === '/watch' ? url.searchParams.get('v') : /^\/(?:shorts|embed|live)\/([^/]+)/.exec(url.pathname)?.[1];
  }
  return typeof id === 'string' && /^[A-Za-z0-9_-]{11}$/.test(id) ? id : null;
}

export function metadataText(value) {
  return typeof value === 'string' ? value.replace(/\s+/g, ' ').trim().slice(0, 200) : '';
}

export function redditPost(url) {
  if (url.hostname === 'redd.it') return /^\/[a-z0-9]+\/?$/i.test(url.pathname);
  return /^(?:www\.|old\.|new\.|m\.)?reddit\.com$/i.test(url.hostname)
    && /^\/(?:r\/[a-z0-9_]+\/)?(?:s|comments)\/[a-z0-9]+(?:\/|$)/i.test(url.pathname);
}

export function fallbackTitle(value) {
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

export function category(value) {
  if (!categories.has(value)) throw new LocalError('Choose a valid category.');
  return value;
}

export function sectionSpan(body, heading) {
  const current = new RegExp(`^##[ \\t]+${heading}[ \\t]*\\r?\\n`, 'im').exec(body);
  if (!current) return null;
  const start = current.index + current[0].length;
  const next = body.slice(start).search(/^##[ \t]+/m);
  return [start, next < 0 ? body.length : start + next];
}

export function section(body, heading) {
  const span = sectionSpan(body, heading);
  return span ? body.slice(...span).trim() : '';
}

export function withSection(body, heading, contents) {
  const span = sectionSpan(body, heading);
  const text = contents.trim();
  if (span) return body.slice(0, span[0]) + text + '\n\n' + body.slice(span[1]);
  return text ? `${body.trimEnd()}\n\n## ${heading}\n${text}\n` : body;
}

export function newBody(title, note, url, image) {
  const provenance = url ? '<' + url + '>' : image ? 'Image saved from browser' : 'Note saved from browser';
  const body = !url && !image && note
    ? `# ${title}\n\n## User notes\n${note.replace(/^##[ \t]/gm, ' $&')}\n`
    : withSection(`# ${title}\n`, 'User notes', note);
  return `${body.trimEnd()}\n\n## Sources and provenance\n${provenance}\n`;
}

export function validatedAppearance(value) {
  if (!object(value) || !['auto', 'moss', 'ocean', 'ember', 'violet', 'graphite'].includes(value.theme) || typeof value.motion !== 'boolean') {
    throw new LocalError('Choose a collection theme and animation preference.');
  }
  const result = {theme: value.theme, motion: value.motion};
  if (has(value, 'motionOverride')) {
    if (typeof value.motionOverride !== 'boolean') throw new LocalError('Invalid background motion preference.');
    result.motionOverride = value.motionOverride;
  }
  if (has(value, 'colors')) {
    if (!Array.isArray(value.colors) || value.colors.length !== 3 || value.colors.some(color => typeof color !== 'string' || !/^#[a-f0-9]{6}$/i.test(color))) {
      throw new LocalError('Choose three valid background colours.');
    }
    result.colors = value.colors;
  }
  return result;
}

export function validatedIcon(value) {
  const icon = field(value, 90, 'Choose an icon or a short symbol.').trim();
  if (!icon || /[\u0000-\u001f\u007f]/.test(icon) || (icon.startsWith('lucide:') ? !/^lucide:[a-z0-9-]{1,80}$/.test(icon) : icon.length > 32)) {
    throw new LocalError('Choose an icon or a short symbol.');
  }
  return icon;
}

export function assertHierarchy(parents) {
  for (const start of Object.keys(parents)) {
    const seen = new Set();
    for (let next = start; next !== null; next = parents[next]) {
      if (seen.has(next) || !has(parents, next)) throw new LocalError('Choose a parent outside this collection and its subcollections.');
      seen.add(next);
    }
  }
}

export function imageData(value) {
  if (!value) return '';
  if (typeof value !== 'string' || value.length > 16800000 || !/^data:image\/(png|jpeg|gif|webp);base64,[A-Za-z0-9+/]+=*$/.test(value)) {
    throw new LocalError('Invalid image data.');
  }
  return value;
}

export function attachmentData(value) {
  if (!value) return null;
  if (!object(value) || typeof value.name !== 'string' || typeof value.mime !== 'string' || typeof value.data !== 'string') {
    throw new LocalError('Invalid document attachment.');
  }
  const mime = value.mime.toLowerCase().trim();
  if (mime !== 'application/pdf') throw new LocalError('Choose a PDF document.');
  const rawName = value.name.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 80) || 'document.pdf';
  const safeName = rawName.toLowerCase().endsWith('.pdf') ? rawName : rawName + '.pdf';
  const match = /^data:application\/pdf;base64,([A-Za-z0-9+/]+=*)$/.exec(value.data);
  if (!match || value.data.length > 33600000) throw new LocalError('Choose a PDF document up to 24 MiB.');
  const bytes = base64Bytes(match[1]);
  if (bytes.length < 5 || bytes.length > 24 * 1024 * 1024 || String.fromCharCode(...bytes.slice(0, 5)) !== '%PDF-') {
    throw new LocalError('Choose a valid PDF document up to 24 MiB.');
  }
  return {name: safeName, mime, bytes};
}

export function normalizeRecord(value) {
  if (!object(value) || typeof value.id !== 'string' || !uuid.test(value.id)) throw new LocalError('The browser library has an invalid item.');
  const image = imageData(value.image);
  const url = value.url === '' || (value.canonical || image) && !value.url ? '' : address(value.url);
  const title = field(value.title, 200, 'An item title is invalid.').trim() || (url ? new URL(url).hostname : image ? 'Saved image' : 'Saved note');
  const primary = value.collection || '';
  const collections = names(value.collections ?? (primary ? [primary] : []));
  const createdAt = value.createdAt;
  if (typeof createdAt !== 'string' || !Number.isFinite(Date.parse(createdAt))) throw new LocalError('An item has an invalid date.');
  const body = has(value, 'body') ? value.body
    : newBody(title, field(value.note || '', 90000, 'An item note is too long.'), url, image);
  field(body, 100000, 'The full entry exceeds 100,000 characters. Split the document before importing.');
  const impact = value.impact ?? null;
  if (impact !== null && (!Number.isInteger(impact) || impact < 0 || impact > 7)) throw new LocalError('An item has an invalid impact score.');
  const record = {
    id: value.id, url, title, note: section(body, 'User notes'), collection: collections[0] || '', collections, createdAt,
    updatedAt: typeof value.updatedAt === 'string' && Number.isFinite(Date.parse(value.updatedAt)) ? value.updatedAt : createdAt,
    body, category: category(value.category ?? ''), impact, core: value.core === true, archived: value.archived === true, trashed: value.trashed === true,
    revision: typeof value.revision === 'string' ? value.revision : `legacy-${value.id}`,
  };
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

export function validatedCollectionIds(value, validCollections = null) {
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
    if (has(value, 'playlist') && typeof value.playlist !== 'boolean') throw new LocalError('Invalid deleted playlist collection.');
    if (!object(value.childIds) || Object.entries(value.childIds).some(([child, id]) => name(child) !== child || id !== null && !uuid.test(id))) {
      throw new LocalError('Invalid deleted child IDs.');
    }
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
  const playlistCollections = names(settings.playlistCollections ?? []).filter(collection => has(parents, collection));
  const order = names(settings.order ?? []).filter(collection => has(parents, collection));
  const collectionTrash = collectionTrashRecords(settings);
  const extra = dictionary();
  for (const [k, v] of Object.entries(settings)) {
    if (!knownSettingsKeys.has(k) && !forbiddenSettingsKeys.has(k) && v !== undefined) extra[k] = v;
  }
  if (!settings.collectionRecovery?.pending) delete extra.collectionRecovery;
  return {
    version: 1, collections, items,
    settings: {
      ...extra, collectionTrash, version: 1,
      youtubePlaylists: settings.youtubePlaylists || [],
      youtubeRequests: settings.youtubeRequests || [],
      sharedRepositories, parents, icons, appearance, pinned, playlistCollections, order, collectionIds,
    },
    revision: typeof value.revision === 'string' ? value.revision : 'legacy',
    settingsRevision: typeof value.settingsRevision === 'string' ? value.settingsRevision : null,
  };
}

// Serialize read-modify-write operations across tabs sharing this library.
export function writeLibrary(storage, operation) {
  if (storage.refresh) return exclusive(async () => {
    await storage.refresh();
    const result = await operation();
    await storage.flush();
    return result;
  });
  const locks = globalThis.navigator?.locks;
  return locks ? locks.request(libraryKey, async () => await operation()) : operation();
}

export const catalogCache = new WeakMap();

export function parseLibraryRaw(raw) {
  if (raw === null) return normalizeLibrary({version: 1, collections: [], items: []});
  try { return normalizeLibrary(JSON.parse(raw)); }
  catch { throw new LocalError('Could not read this browser’s saved library.', 500); }
}

export function load(storage) {
  if (typeof storage.getLibrary === 'function') {
    const structured = storage.getLibrary();
    return structured === null ? normalizeLibrary({version: 1, collections: [], items: []}) : normalizeLibrary(structured);
  }
  return parseLibraryRaw(storage.getItem(libraryKey));
}

export function save(storage, data, settingsChanged = false) {
  data.revision = crypto.randomUUID();
  if (settingsChanged) data.settingsRevision = crypto.randomUUID();
  if (typeof storage.setLibrary === 'function') storage.setLibrary(data);
  else storage.setItem(libraryKey, JSON.stringify(data));
  catalogCache.delete(storage);
}
