import {base64Bytes} from '../storage/base64.js';
import {imageMarker,imageTokens} from '../items/entry-images.js';
// The private repository uses the same Markdown and attachment paths as the Mac library.
const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', {fatal: true});
const entryPath = /^entries\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.md$/;
const fallbackDate = '1970-01-01T00:00:00Z';
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const forbiddenSettingsKeys = new Set([
  'grants', 'acls', 'acl', 'public_links', 'publicLinks', 'agents',
  'receipts', 'activity', 'pending_op', 'pendingOp', 'privateRegistry',
  'private_registry', 'credentials', 'credential', 'tokens', 'token',
  'token_hash', 'tokenHash', 'access', 'sidecar',
]);
const knownSettingsKeys = new Set([
  'version', 'youtubePlaylists', 'youtubeRequests', 'sharedRepositories',
  'parents', 'icons', 'appearance', 'pinned', 'playlistCollections', 'order', 'collectionIds', 'collectionTrash', 'collectionRecovery',
]);
const has = (value, key) => Object.hasOwn(value, key);

// A resolved promise only yields to other microtasks, not to scrolling or paint.
// Share one budget across a sync so a page of small files also gives input time.
export function createSyncCheckpoint(budget = 8) {
  let deadline = performance.now() + budget;
  return async (force = false) => {
    if (!force && performance.now() < deadline) return;
    // A normal task also lets timers run; prioritized scheduler continuations
    // can repeatedly jump ahead of them during a long initial import.
    await new Promise(resolve => setTimeout(resolve, 0));
    deadline = performance.now() + budget;
  };
}

function scalar(value) {
  try { return JSON.parse(value); } catch {}
  if (value.startsWith("'") && value.endsWith("'")) return value.slice(1, -1).replaceAll("''", "'");
  if (/^["\[{]/.test(value)) throw new Error('Invalid Markdown metadata.');
  return value;
}

function parse(bytes) {
  const raw = decoder.decode(bytes);
  const match = /^---[ \t]*\r?\n([\s\S]*?)^---[ \t]*(?:\r?\n|$)/m.exec(raw);
  if (!match || match.index !== 0) throw new Error('Missing Markdown front matter.');
  const meta = Object.create(null);
  let list = null;
  for (const line of match[1].split(/\r?\n/)) {
    if (!line.trim() || line.trimStart().startsWith('#')) continue;
    const key = /^([A-Za-z_][\w-]*):[ \t]*(.*)$/.exec(line);
    if (key) {
      if (has(meta, key[1])) throw new Error('Duplicate Markdown metadata field.');
      const value = key[2].trim();
      list = value ? null : key[1];
      meta[key[1]] = value ? scalar(value) : null;
    } else if (list && /^\s+-\s+/.test(line)) {
      (meta[list] ??= []).push(scalar(line.replace(/^\s+-\s+/, '').trim()));
    } else throw new Error('Unsupported Markdown metadata.');
  }
  return {meta, body: raw.slice(match[0].length)};
}

export function entryMetadataExtras(bytes) {
  if (!bytes) return {};
  const {meta} = parse(bytes);
  const supported = new Set(['id','title','category','collections','collection','tags','created_at','updated_at','status','queue','core','impact','trashed','related_ids','source_urls','source_paths','browser_capture_hash','youtube_author','browser_link_preview','browser_title_source']);
  return Object.fromEntries(Object.entries(meta).filter(([key]) => !supported.has(key)));
}

function serialize(meta, body) {
  return encoder.encode('---\n' + Object.entries(meta).map(([k, v]) => k + ': ' + JSON.stringify(v)).join('\n') + '\n---\n' + body);
}

function webUrl(value) {
  try {
    const u = new URL(value);
    return ['https:', 'http:'].includes(u.protocol) && !u.username && !u.password;
  } catch { return false; }
}

function safeSource(path) {
  return typeof path === 'string' && path.startsWith('sources/') && !path.toLowerCase().startsWith('sources/migrations/')
    && !/[\\\x00-\x1f]/.test(path) && path.split('/').every(p => p && !p.startsWith('.'));
}

function base64(bytes) {
  const parts = [];
  for (let i = 0; i < bytes.length; i += 16384) parts.push(String.fromCharCode(...bytes.subarray(i, i + 16384)));
  return btoa(parts.join(''));
}

async function base64Async(bytes, checkpoint) {
  const parts = [];
  // Multiples of three keep padding confined to the last chunk. In particular,
  // a single large photo must not monopolize the thread until its file is done.
  for (let i = 0; i < bytes.length; i += 49152) {
    const end = Math.min(i + 49152, bytes.length), binary = [];
    for (let j = i; j < end; j += 16384) binary.push(String.fromCharCode(...bytes.subarray(j, Math.min(j + 16384, end))));
    parts.push(btoa(binary.join('')));
    await checkpoint();
  }
  return parts.join('');
}

async function imageBytesAsync(content, checkpoint) {
  const chunks = [];
  let length = 0;
  for (let start = 0; start < content.length; start += 65536) {
    const binary = atob(content.slice(start, start + 65536)), bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    chunks.push(bytes); length += bytes.length;
    await checkpoint();
  }
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length; }
  return bytes;
}

function imageSource(item, files) {
  const prefix = 'sources/' + item.id + '/image.';
  const path = item.sourcePaths.find(p => p.startsWith(prefix) && /\.(jpe?g|png|webp|gif)$/i.test(p));
  return !item.urls.length && path && files.has(path)
    ? {path, type: path.slice(prefix.length).replace(/^jpg$/, 'jpeg'), bytes: files.get(path)} : null;
}

function itemFrom(path, files, archive, skipImage = false) {
  const {meta, body} = parse(files.get(path));
  if (entryPath.exec(path)?.[1] !== meta.id || typeof meta.title !== 'string' || !meta.title.trim()) throw new Error('Invalid Markdown entry at ' + path);
  if (archive) {
    for (const key of ['tags','source_paths','source_urls','related_ids','collections']) {
      if (has(meta,key) && (!Array.isArray(meta[key]) || meta[key].some(v=>typeof v!=='string'))) throw Error('Invalid Markdown field: '+key);
    }
    for (const source of meta.source_paths || []) {
      if (!source.startsWith('sources/') || !files.has(source)) throw Error('Missing or invalid source file: '+source);
    }
    if (!['active','archived'].includes(meta.status ?? 'active') || ![undefined,null,'watch-later'].includes(meta.queue) ||
        ['core','trashed'].some(key=>has(meta,key) && typeof meta[key]!=='boolean')) throw Error('Invalid Markdown entry state.');
  }
  const collections = [...new Set(meta.collections ?? (meta.collection ? [meta.collection] : []))];
  if (meta.queue === 'watch-later' && !collections.includes('Watch later')) collections.push('Watch later');
  const urls = (meta.source_urls ?? []).filter(webUrl);
  const sourcePaths = (meta.source_paths ?? []).filter(safeSource);
  const item = {
    canonical: true, id: meta.id, title: meta.title, url: urls[0] || '', urls, sourcePaths,
    tags: meta.tags || [], relatedIds: meta.related_ids || [], collections, collection: collections[0] || '',
    createdAt: meta.created_at || fallbackDate, updatedAt: meta.updated_at || meta.created_at || fallbackDate,
    category: meta.category ?? 'reference', impact: meta.impact ?? null, core: meta.core === true,
    archived: meta.status === 'archived', trashed: meta.trashed === true, body,
  };
  const image = !skipImage && imageSource(item, files);
  if (image) item.image = 'data:image/' + image.type + ';base64,' + base64(image.bytes);
  if (meta.browser_capture_hash) item.captureHash = meta.browser_capture_hash;
  if (meta.youtube_author) item.youtubeAuthor = meta.youtube_author;
  if (meta.browser_link_preview) item.linkPreview = meta.browser_link_preview;
  if (['manual', 'automatic', 'metadata'].includes(meta.browser_title_source)) item.titleSource = meta.browser_title_source;
  return {meta, item};
}

function readSettings(files) {
  const settings = files.has('collections.json') ? JSON.parse(decoder.decode(files.get('collections.json'))) : {};
  if (!settings || typeof settings !== 'object' || Array.isArray(settings)) throw new Error('Invalid collection settings.');
  const cleaned = Object.create(null);
  for (const [k, v] of Object.entries(settings)) {
    if (!forbiddenSettingsKeys.has(k)) cleaned[k] = v;
  }
  if (has(cleaned, 'playlistCollections') && (!Array.isArray(cleaned.playlistCollections) ||
      cleaned.playlistCollections.some(name => typeof name !== 'string' || !name.trim() || name.trim() !== name ||
        name.length > 100 || /[\u0000-\u001f\u007f]/.test(name)))) {
    throw new Error('Invalid playlist collections in collection settings.');
  }
  if (has(cleaned, 'collectionIds') && cleaned.collectionIds !== undefined) {
    if (!cleaned.collectionIds || typeof cleaned.collectionIds !== 'object' || Array.isArray(cleaned.collectionIds)) {
      throw new Error('Invalid collectionIds in collection settings.');
    }
    const validIds = Object.create(null);
    const seen = new Set();
    for (const [colName, colId] of Object.entries(cleaned.collectionIds)) {
      if (typeof colName !== 'string' || !colName.trim() || colName.trim() !== colName || colName.length > 100 || /[\u0000-\u001f\u007f]/.test(colName)) {
        throw new Error('Invalid collection name in collectionIds.');
      }
      if (typeof colId !== 'string' || !uuidPattern.test(colId) || seen.has(colId)) {
        throw new Error('Invalid or duplicate collection ID in collectionIds.');
      }
      seen.add(colId);
      validIds[colName] = colId;
    }
    cleaned.collectionIds = validIds;
  }
  return {version: 1, parents: {}, icons: {}, appearance: {}, pinned: [], order: [], ...cleaned};
}

function workspace(settings, items) {
  const collections = [...new Set([...Object.keys(settings.parents), ...Object.values(settings.parents).filter(Boolean),
    ...Object.keys(settings.icons), ...Object.keys(settings.appearance), ...Object.keys(settings.collectionIds || {}), ...settings.order, ...settings.pinned,
    ...items.flatMap(item => item.collections)])];
  settings.parents = Object.assign(Object.create(null), Object.fromEntries(collections.map(name => [name, null])), settings.parents);
  return {version: 1, collections, settings, items};
}

export function decodeWorkspace(files, archive = false) {
  const settings = readSettings(files);
  const items = [...files.keys()].filter(path => entryPath.test(path)).sort().map(path => {
    try { return itemFrom(path, files, archive).item; }
    catch (error) { error.entryPath = path; throw error; }
  });
  return workspace(settings, items);
}

export async function decodeWorkspaceAsync(files, {archive = false, checkpoint = createSyncCheckpoint(), imageCache, blobShas} = {}) {
  const settings = readSettings(files), items = [];
  for (const path of [...files.keys()].filter(path => entryPath.test(path)).sort()) {
    const {item} = itemFrom(path, files, archive, true);
    const image = imageSource(item, files);
    if (image) {
      const id = blobShas?.get(image.path), key = id && image.type + ':' + id;
      item.image = key && imageCache?.get(key);
      if (!item.image) {
        item.image = 'data:image/' + image.type + ';base64,' + await base64Async(image.bytes, checkpoint);
        if (key) imageCache?.set(key, item.image);
      }
    }
    items.push(item);
    await checkpoint();
  }
  return workspace(settings, items);
}

function equal(a, b) {
  if (a === b) return true;
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object' || Array.isArray(a) !== Array.isArray(b)) return false;
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every(key => has(b, key) && equal(a[key], b[key]));
}

// Encode only edits. Untouched entries (including hand formatting) and assets keep their original Git blobs.
function* encodeWorkspaceSteps(library, files, original) {
  const changes = new Map();
  const previous = new Map(original.items.map(item => [item.id, item]));
  for (const item of library.items) {
    const path = 'entries/' + item.id + '.md';
    if (!entryPath.test(path)) throw new Error('Invalid item ID.');
    const before = previous.get(item.id);
    const meta = before ? parse(files.get(path)).meta : Object.assign(Object.create(null), {
      id: item.id, tags: item.tags || [], related_ids: item.relatedIds || [], source_urls: item.urls || [], source_paths: item.sourcePaths || [],
    });
    let changed = !before || before.body !== item.body;
    function set(field, key, value = item[field]) {
      if (!before || !equal(before[field], item[field])) {
        meta[key] = value;
        changed = true;
        return true;
      }
      return false;
    }
    set('title', 'title');
    set('category', 'category');
    set('createdAt', 'created_at');
    set('updatedAt', 'updated_at');
    set('archived', 'status', item.archived ? 'archived' : 'active');
    set('trashed', 'trashed', !!item.trashed);
    set('core', 'core', !!item.core);
    set('impact', 'impact', item.impact ?? null);
    if (Array.isArray(item.sourcePaths)) set('sourcePaths', 'source_paths', item.sourcePaths);
    if (set('collections', 'collections', item.collections || [])) {
      meta.collection = (item.collections || [])[0] || '';
      if (meta.queue === 'watch-later') delete meta.queue;
    }
    // The viewer normalizes simple HTTP addresses. Keep existing provenance URLs verbatim.
    if (!before && item.url && !meta.source_urls.length) meta.source_urls = [item.url];
    if (item.captureHash && before?.captureHash !== item.captureHash) { meta.browser_capture_hash = item.captureHash; changed = true; }
    if (item.youtubeAuthor && before?.youtubeAuthor !== item.youtubeAuthor) { meta.youtube_author = item.youtubeAuthor; changed = true; }
    if (item.titleSource && before?.titleSource !== item.titleSource) { meta.browser_title_source = item.titleSource; changed = true; }
    if (item.linkPreview && !equal(before?.linkPreview, item.linkPreview)) {
      meta.browser_link_preview = item.linkPreview;
      if (item.linkPreview.image) meta.source_paths = [...new Set([...(meta.source_paths || []),item.linkPreview.image])];
      changed = true;
    }
    if (item.image && item.image !== before?.image) {
      const image = /^data:image\/(png|jpeg|gif|webp);base64,([A-Za-z0-9+/]+=*)$/.exec(item.image);
      if (!image) throw new Error('Invalid captured image.');
      const asset = 'sources/' + item.id + '/image.' + (image[1] === 'jpeg' ? 'jpg' : image[1]);
      const bytes = yield {imageContent: image[2]};
      changes.set(asset, bytes);
      meta.source_paths = [...new Set([...(meta.source_paths || []), asset])];
      changed = true;
    }
    if(String(item.body||'').includes(imageMarker)) {
      const active=new Set(imageTokens(item.body).map(image=>image.path));
      const selected=(meta.source_paths||[]).filter(path=>! /\.(?:png|jpe?g|gif|webp)$/i.test(path)||active.has(path));
      if(!equal(meta.source_paths,selected)){meta.source_paths=selected;changed=true;}
      if(meta.browser_link_preview?.image&&!active.has(meta.browser_link_preview.image)){meta.browser_link_preview={...meta.browser_link_preview};delete meta.browser_link_preview.image;changed=true;}
    }
    if (changed) changes.set(path, serialize(meta, item.body));
    yield;
  }
  const settings = readSettings(files);
  let changed = false;
  for (const key of ['parents', 'icons', 'appearance', 'pinned', 'order']) {
    if (!equal(original.settings[key], library.settings[key])) {
      settings[key] = library.settings[key];
      changed = true;
    }
  }
  // Only membership matters. Devices may enumerate their collections in different orders.
  const playlists = library.settings.playlistCollections || [];
  if (!equal([...(original.settings.playlistCollections || [])].sort(), [...playlists].sort())) {
    settings.playlistCollections = playlists;
    changed = true;
  }
  for (const key of ['youtubeRequests', 'youtubePlaylists', 'collectionTrash']) {
    if (!equal(original.settings[key] || [], library.settings[key] || [])) {
      settings[key] = library.settings[key] || [];
      changed = true;
    }
  }
  if (has(library.settings, 'collectionTrash') && !library.settings.collectionRecovery?.pending && has(settings, 'collectionRecovery')) {
    delete settings.collectionRecovery; changed = true;
  }
  if (library.settings.collectionRecovery?.pending && !equal(settings.collectionRecovery, library.settings.collectionRecovery)) {
    settings.collectionRecovery = library.settings.collectionRecovery; changed = true;
  }
  const origIds = original.settings.collectionIds || {};
  const nextIds = library.settings.collectionIds || {};
  if (!equal(origIds, nextIds)) {
    if (Object.keys(nextIds).length) settings.collectionIds = nextIds;
    else delete settings.collectionIds;
    changed = true;
  }
  for (const [key, value] of Object.entries(library.settings || {})) {
    if (knownSettingsKeys.has(key) || forbiddenSettingsKeys.has(key)) continue;
    if (!equal(original.settings[key], value)) {
      settings[key] = value;
      changed = true;
    }
  }
  if (!files.has('collections.json') && library.settings.sharedRepositories && Object.keys(library.settings.sharedRepositories).length) {
    settings.sharedRepositories = library.settings.sharedRepositories;
  }
  if (changed || !files.has('collections.json')) changes.set('collections.json', encoder.encode(JSON.stringify(settings, null, 2) + '\n'));
  return changes;
}

export function encodeWorkspace(library, files, original = decodeWorkspace(files)) {
  const steps = encodeWorkspaceSteps(library, files, original);
  let next = steps.next();
  while (!next.done) {
    const bytes = next.value ? base64Bytes(next.value.imageContent) : undefined;
    next = steps.next(bytes);
  }
  return next.value;
}

export async function encodeWorkspaceAsync(library, files, {original, checkpoint = createSyncCheckpoint()} = {}) {
  original ??= await decodeWorkspaceAsync(files, {checkpoint});
  const steps = encodeWorkspaceSteps(library, files, original);
  let next = steps.next();
  while (!next.done) {
    const bytes = next.value ? await imageBytesAsync(next.value.imageContent, checkpoint) : undefined;
    await checkpoint();
    next = steps.next(bytes);
  }
  return next.value;
}

// Shared parser contract used by the source Worker collection adapter.
export {parse as parseEntryBytes, serialize as serializeEntryBytes};
