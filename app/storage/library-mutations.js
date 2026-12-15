import {base64Bytes} from './base64.js';
import '../items/entry-text.js';
import '../links/link-cleanup.js';
import {genericSocialTitle} from '../links/social-links.js';
import {entryImages, imageMarker, imageTokens} from '../items/entry-images.js';
import {gitBlobId, prepareFiles} from './library-archive.js';
import {playlistRows} from '../links/playlist-requests.js';
import {sameEntryContent} from '../items/entry-identity.js';
import {entryMetadataExtras} from '../github/github-codec.js';
import {isYouTubePlaceholder, youtubeVideoId} from '../links/link-metadata.js';
import {
  LocalError, address, assertHierarchy, attachmentData, category, collectionTrashRecords,
  dictionary, fallbackTitle, field, forbiddenSettingsKeys, has, imageData, knownSettingsKeys,
  libraryId, load, name, names, normalizeLibrary, normalizeRecord, object, save,
  section, unique, uuid, validatedAppearance, validatedIcon, withSection,
} from './library-schema.js';

export function display(record, imagePaths = null) {
  const body = globalThis.inntakeEntryText.canonicalBody(record);
  const item = {
    category: record.category, collection: record.collection, collections: record.collections, body, notes: record.note,
    strengths: section(body, 'Strengths'), limitations: section(body, 'Limitations'), archived: record.archived, trashed: record.trashed,
    core: record.core, impact: record.impact, titleSource: record.titleSource, revision: record.revision,
  };
  const title = record.url && record.titleSource !== 'manual' && (record.titleSource || record.captureHash)
    && genericSocialTitle(record.url, record.title)
    ? fallbackTitle(record.url) : record.title;
  const source = {
    id: record.id, title, summary: section(body, 'Summary') || record.youtubeAuthor || '', category: record.category, collection: record.collection,
    collections: record.collections, tags: [], addedAt: record.createdAt, updatedAt: record.updatedAt, url: record.url, urls: record.url ? [record.url] : [],
    path: `entries/${record.id}.md`, sourceType: 'note', images: [], attachments: [], fullText: body, relatedIds: [],
  };
  if (record.canonical) {
    source.tags = record.tags;
    source.relatedIds = record.relatedIds;
    source.urls = record.urls;
    const files = record.sourcePaths.map(path => ({path, title: path.split('/').at(-1)}));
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
      prefix + record.image.slice(11, record.image.indexOf(';')).replace(/^jpeg$/, 'jpg');
    imagePaths?.set(path, record.image);
    source.images = [{path, title: record.title}];
    source.sourceType = 'image';
    source.urls = [];
  } else if (!record.url && !source.urls.length && source.images.some(file => file.path.startsWith('sources/' + record.id + '/image.'))) {
    source.sourceType = 'image';
  }
  source.images = entryImages(source, body);
  return {item, source, warning: null};
}

const addressSettingKeys = ['addressCaptureMode', 'addressCaptureCollectionId'];
function addressSettings(settings) {
  return {
    addressCaptureMode: settings.addressCaptureMode === 'instant' ? 'instant' : 'ask',
    addressCaptureCollectionId: settings.addressCaptureCollectionId || '',
  };
}

export function catalog(data, playlistJobs = [], imagePaths = null) {
  imagePaths?.clear();
  const records = data.items.map(record => display(record, imagePaths));
  return {
    sources: records.map(record => record.source),
    items: Object.fromEntries(records.map(record => [record.source.id, record.item])),
    errors: [],
    version: data.revision,
    libraryId,
    ...addressSettings(data.settings),
    capabilities: {collectionRename: true},
    publicationStates: Object.fromEntries(Object.entries(data.settings.publications?.shares || {}).map(([id, row]) => [id, row.state])),
    sharedRepositories: data.settings.sharedRepositories,
    collectionIds: data.settings.collectionIds || {},
    deletedCollections: collectionTrashRecords(data.settings).map(value => ({
      name: value.name, recoveryId: value.recoveryId, deletedAt: value.deletedAt || null, collectionId: value.collectionIds || null,
      icon: value.icons || null, parent: value.parent, parentId: value.parentId || null, childIds: value.childIds, count: value.items.length,
    })),
    collectionIcons: data.settings.icons,
    collectionIconsRevision: data.settingsRevision,
    collectionParents: data.settings.parents,
    pinnedCollections: data.settings.pinned,
    playlistCollections: data.settings.playlistCollections,
    collectionAppearance: data.settings.appearance,
    collectionOrder: data.settings.order,
    youtubePlaylists: playlistRows(data.settings, playlistJobs),
  };
}

export function saveAddressSettings(storage, input) {
  if (['mode', 'collection', 'ensureCollection'].filter(key => has(input, key)).length !== 1) {
    throw new LocalError('Choose a setting to change.');
  }
  const data = load(storage);
  if (input.revision !== data.settingsRevision) throw new LocalError('Library settings changed elsewhere. Try again.', 409);
  const {settings} = data;
  let changed = false;
  if (has(input, 'mode')) {
    if (!['ask', 'instant'].includes(input.mode)) throw new LocalError('Choose how to save links.');
    // Keep an explicit "ask" when switching back so sync sees the change.
    if ((settings.addressCaptureMode ?? 'ask') !== input.mode) {
      settings.addressCaptureMode = input.mode;
      changed = true;
    }
  } else {
    // A legacy collection may not have an ID yet. Assign only the identity
    // for a device override. Its selection must stay out of the synced file.
    const collection = has(input, 'collection') ? input.collection : input.ensureCollection;
    if (collection !== '' && !data.collections.includes(collection)) throw new LocalError('Choose an existing collection.');
    if (collection && !has(settings.collectionIds, collection)) {
      settings.collectionIds[collection] = crypto.randomUUID();
      changed = true;
    }
    const id = collection ? settings.collectionIds[collection] : '';
    if (has(input, 'collection') && (settings.addressCaptureCollectionId ?? '') !== id) {
      settings.addressCaptureCollectionId = id;
      changed = true;
    }
  }
  if (changed) save(storage, data, true);
  return {...addressSettings(settings), revision: data.settingsRevision, collectionIds: settings.collectionIds};
}

export async function capture(storage, input, imagePaths = null) {
  if (typeof input.id !== 'string' || !uuid.test(input.id)) throw new LocalError('A valid capture ID is required.');
  const image = imageData(input.image);
  const attachment = attachmentData(input.attachment);
  const note = inntakeLinkCleanup.cleanText(field(input.note ?? '', 90000, 'Use a shorter note.').trim());
  const noteOnly = Boolean((note || attachment) && (input.url === undefined || input.url === ''));
  const url = image || noteOnly ? '' : address(input.url, true);
  const enteredTitle = field(input.title ?? '', 200, 'Use a shorter title.').trim();
  const firstLine = note.split(/\r?\n/, 1)[0].trim().replace(/\s+/g, ' ');
  const title = enteredTitle || (image ? 'Saved image' : attachment ? attachment.name : url ? fallbackTitle(url) : Array.from(firstLine).slice(0, 100).join(''));
  const collection = field(input.collection ?? '', 100, 'Choose an existing collection.').trim();
  const kind = category(input.category ?? '');
  const hashSeed = attachment ? `${attachment.name}:${attachment.bytes.length}` : (image || url);
  const bytes = new TextEncoder().encode(JSON.stringify([hashSeed, enteredTitle || (url ? new URL(url).hostname : title), note, collection, kind]));
  const captureHash = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)), byte => byte.toString(16).padStart(2, '0')).join('');
  const data = load(storage);
  const previous = data.items.find(item => item.id === input.id);
  if (previous) {
    if (previous.captureHash !== captureHash) throw new LocalError('That capture ID is already in use.', 409);
    return {created: false, ...display(previous, imagePaths)};
  }
  // A second tab may have saved this URL since the review screen opened.
  // Check again under the same library write lock as the insert.
  if (input.fromAddress === true && url && !note && !enteredTitle && !kind) {
    const duplicate = inntakeLinkCleanup.savedLink(data.items, url);
    if (duplicate) return {created: false, duplicate: true, ...display(duplicate, imagePaths)};
  }
  // Another tab may have disabled instant saving or changed the destination.
  if (has(input, 'instantRevision') && input.instantRevision !== data.settingsRevision) {
    throw new LocalError('Library settings changed. Review the destination before saving.', 409);
  }
  if (collection && !data.collections.includes(collection)) throw new LocalError('Choose an existing collection or leave it blank.');
  const createdAt = new Date().toISOString();
  const extra = {};
  let storedImage = image;
  if (image && typeof storage.stageArchive === 'function') {
    const match = /^data:image\/(png|jpeg|gif|webp);base64,([A-Za-z0-9+/]+=*)$/.exec(image);
    if (match) {
      const ext = match[1] === 'jpeg' ? 'jpg' : match[1];
      const path = `sources/${input.id}/image.${ext}`;
      const imageBytes = base64Bytes(match[2]);
      await prepareFiles(storage, new Map([[path, imageBytes]]), [{sourcePaths: [path]}], false);
      extra.canonical = true;
      extra.sourcePaths = [path];
      extra.tags = [];
      extra.relatedIds = [];
      extra.urls = [];
      storedImage = '';
    }
  }
  if (attachment) {
    const path = `sources/${input.id}/${attachment.name}`;
    await prepareFiles(storage, new Map([[path, attachment.bytes]]), [{sourcePaths: [path]}], false);
    extra.canonical = true;
    extra.sourcePaths = [...(extra.sourcePaths || []), path];
    extra.tags = ['document', 'pdf'];
    extra.relatedIds = [];
    extra.urls = [];
  }
  const record = normalizeRecord({
    id: input.id, image: storedImage, url, title, titleSource: enteredTitle ? 'manual' : 'automatic',
    note, collection, category: kind, createdAt, revision: crypto.randomUUID(), captureHash, ...extra,
  });
  data.items.push(record);
  save(storage, data);
  return {created: true, ...display(record, imagePaths)};
}

// Explicit confirmed repair; do not infer ownership of a non-placeholder title.
export function refreshVideoTitle(storage, id, input, imagePaths = null) {
  if (Object.keys(input).some(key => !['revision', 'url', 'previousTitle', 'title'].includes(key))) throw new LocalError('Unexpected field in video title update.');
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
  if (title === record.title && body === record.body) return {changed: false, ...display(record, imagePaths)};
  record.body = body;
  record.title = title;
  record.titleSource = 'metadata';
  record.updatedAt = new Date().toISOString();
  record.revision = crypto.randomUUID();
  save(storage, data);
  return {changed: true, ...display(record, imagePaths)};
}

// Promote only a preview that still belongs to this video. The editor's image
// marker is authoritative, including when someone deliberately removed it.
export async function saveVideoPreview(storage, id, url, {mime, bytes}) {
  const ext = {'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp'}[mime];
  if (!ext || !(bytes instanceof Uint8Array) || !bytes.length || bytes.length > 512 * 1024) return null;
  const data = load(storage), item = data.items.find(row => row.id === id);
  const video = youtubeVideoId(item?.url);
  if (!video || item.trashed || item.body.includes(imageMarker) || item.image ||
      url !== `https://i.ytimg.com/vi/${video}/hqdefault.jpg`) return null;
  const paths = item.sourcePaths || [];
  const previous = paths.find(path => path.startsWith(`sources/${id}/youtube-thumb.`));
  if (previous) return {path: previous, changed: false};
  if (paths.length >= 256 || paths.some(path => /\.(png|jpe?g|gif|webp)$/i.test(path))) return null;
  const path = `sources/${id}/youtube-thumb.${ext}`;
  await prepareFiles(storage, new Map([[path, bytes]]), [{sourcePaths: [path]}], false);
  item.canonical = true;
  item.sourcePaths = [path, ...paths];
  item.urls ||= [item.url];
  item.tags ||= [];
  item.relatedIds ||= [];
  // A background thumbnail must not invalidate an open text draft or reorder cards.
  save(storage, data);
  return {path, changed: true};
}

export async function addEntryImage(storage, id, input, imagePaths = null) {
  if (Object.keys(input).some(key => !['image', 'revision'].includes(key))) throw new LocalError('Expected an image and the current entry revision.');
  const data = load(storage), record = data.items.find(item => item.id === id);
  if (!record || record.trashed) throw new LocalError('Restore or reopen this entry before adding an image.', 409);
  if (input.revision !== record.revision) throw new LocalError('This entry changed elsewhere. Your image was not added.', 409);
  const value = imageData(input.image);
  if (!value) throw new LocalError('Choose an image.');
  const [header, encoded] = value.split(','), mime = header.slice(5, header.indexOf(';'));
  const bytes = base64Bytes(encoded);
  const png = bytes[0] === 137 && bytes[1] === 80 && bytes[2] === 78 && bytes[3] === 71;
  const jpeg = bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255;
  const gif = bytes[0] === 71 && bytes[1] === 73 && bytes[2] === 70;
  const webp = String.fromCharCode(...bytes.slice(0, 4)) === 'RIFF' && String.fromCharCode(...bytes.slice(8, 12)) === 'WEBP';
  if (!bytes.length || bytes.length > 12 * 1024 * 1024 || !({'image/png': png, 'image/jpeg': jpeg, 'image/gif': gif, 'image/webp': webp})[mime]) {
    throw new LocalError('Choose a valid image up to 12 MiB.');
  }
  const ext = mime.split('/')[1].replace('jpeg', 'jpg'), path = `sources/${id}/image-${crypto.randomUUID()}.${ext}`;
  const archiveIndex = await storage.archiveIndex?.();
  if ((record.sourcePaths || []).length >= 256 || Object.keys(archiveIndex?.paths || {}).filter(path => path.startsWith(`sources/${id}/`)).length >= 256) {
    throw new LocalError('This entry has reached its attachment history limit.');
  }
  const files = new Map([[path, bytes]]);
  if (record.image) {
    const prefix = `sources/${id}/image.`;
    const old = (record.sourcePaths || []).find(path => path.startsWith(prefix)) || prefix + record.image.slice(11, record.image.indexOf(';')).replace('jpeg', 'jpg');
    if (!archiveIndex?.paths?.[old]) files.set(old, base64Bytes(record.image.split(',')[1]));
  }
  if (Object.keys(archiveIndex?.paths || {}).filter(path => path.startsWith(`sources/${id}/`)).length + files.size > 256) {
    throw new LocalError('This entry has reached its attachment history limit.');
  }
  await prepareFiles(storage, files, [{sourcePaths: [...files.keys()]}], false);
  return {...display(record, imagePaths), path};
}

export async function edit(storage, id, input, imagePaths = null) {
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
    const existingPaths = record.sourcePaths || [];
    const activePaths = [...new Set(imageTokens(body).map(image => image.path))];
    const managed = body.includes('<!-- inntake:images -->');
    const addedPaths = activePaths.filter(path => !existingPaths.includes(path));
    const inline = /^data:image\/(png|jpeg|gif|webp);base64,([A-Za-z0-9+/]+=*)$/.exec(record.image || '');
    const primary = inline ? `sources/${id}/image.${inline[1] === 'jpeg' ? 'jpg' : inline[1]}` : null;
    const nextPaths = managed
      ? [...existingPaths.filter(path => !/\.(?:png|jpe?g|gif|webp)$/i.test(path)), ...activePaths]
      : [...new Set([...existingPaths, ...addedPaths])];
    if (new Set(nextPaths).size > 256) throw new LocalError('This entry has reached its attachment limit.');
    const index = await storage.archiveIndex?.();
    if (addedPaths.some(path => !path.startsWith(`sources/${id}/`) || !index?.paths?.[path] && path !== primary)) {
      throw new LocalError('An image is not saved on this device. Add it again before saving.');
    }
    // History stays in the global asset index, not public entry metadata. Stage
    // the real inline original before clearing its inactive pointer.
    if (primary && !index?.paths?.[primary] && (managed || addedPaths.includes(primary))) {
      const bytes = base64Bytes(inline[2]);
      await prepareFiles(storage, new Map([[primary, bytes]]), [{sourcePaths: [primary]}], false);
    }
    if (managed || addedPaths.length) {
      record.canonical = true;
      record.tags ||= [];
      record.relatedIds ||= [];
      record.urls ||= record.url ? [record.url] : [];
      record.sourcePaths = [...new Set(nextPaths)];
    }
    if (managed) {
      if (primary && !activePaths.includes(primary)) delete record.image;
      if (record.linkPreview?.image && !activePaths.includes(record.linkPreview.image)) {
        record.linkPreview = {...record.linkPreview};
        delete record.linkPreview.image;
      }
    }
    record.body = body;
  } else {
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
  return display(edited, imagePaths);
}

export function changeCollectionLifecycle(storage, input) {
  const data = load(storage), settings = data.settings;
  if (input.revision !== data.settingsRevision) throw new LocalError('Collections changed elsewhere. Refresh and try again.', 409);
  const collection = name(input.name), restoring = input.action === 'restore';
  if (!['delete', 'restore'].includes(input.action)) throw new LocalError('Unknown collection action.');
  const pending = settings.collectionRecovery;
  if (pending?.pending && (!restoring || (input.recoveryId || settings.collectionTrash.findLast(row => row.name === collection)?.recoveryId) !== (pending.recoveryId || 'legacy'))) {
    throw new LocalError('Restore the interrupted collection change first.', 409);
  }
  if (restoring) {
    const recovery = settings.collectionTrash.findLast(value => value.name === collection && (!input.recoveryId || value.recoveryId === input.recoveryId));
    if (data.collections.includes(collection)) throw new LocalError(`A collection named “${collection}” already exists. Nothing changed.`, 409);
    if (!object(recovery) || recovery.name !== collection || !Array.isArray(recovery.items) || !Array.isArray(recovery.children) ||
        !Array.isArray(recovery.playlists) || !Number.isInteger(recovery.index) || recovery.index < 0 || data.collections.includes(collection)) {
      throw new LocalError('This collection cannot be restored. Refresh and try again.', 409);
    }
    const originalParent = recovery.parentId ? Object.keys(settings.collectionIds).find(key => settings.collectionIds[key] === recovery.parentId) : recovery.parent;
    const parent = originalParent && data.collections.includes(originalParent) ? originalParent : null;
    data.collections.push(collection);
    settings.parents[collection] = parent;
    for (const key of ['icons', 'appearance', 'collectionIds']) {
      if (has(recovery, key)) {
        if (key === 'collectionIds' && Object.values(settings.collectionIds).includes(recovery[key])) throw new LocalError('That collection ID is already in use.', 409);
        settings[key][collection] = recovery[key];
      }
    }
    if (recovery.pinned) settings.pinned.push(collection);
    if (recovery.playlist) (settings.playlistCollections ??= []).push(collection);
    settings.order.splice(Math.min(recovery.index, settings.order.length), 0, collection);
    for (const previous of recovery.children) {
      const id = recovery.childIds[previous];
      const child = id ? Object.keys(settings.collectionIds).find(key => settings.collectionIds[key] === id) : previous;
      if (child && has(settings.parents, child) && settings.parents[child] === parent && (settings.collectionIds[child] || null) === (id || null)) {
        settings.parents[child] = collection;
      }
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
    const recovery = {
      recoveryId: crypto.randomUUID(), deletedAt: new Date().toISOString(), name: collection, parent, parentId: settings.collectionIds[parent] || null,
      index: Math.max(0, settings.order.indexOf(collection)), pinned: settings.pinned.includes(collection),
      ...(settings.playlistCollections?.includes(collection) ? {playlist:true} : {}),
      children: Object.keys(settings.parents).filter(child => settings.parents[child] === collection),
      items: data.items.filter(item => item.collections.includes(collection)).map(item => item.id),
      playlists: settings.youtubePlaylists.filter(link => link.collection === collection),
    };
    recovery.childIds = Object.fromEntries(recovery.children.map(child => [child, settings.collectionIds[child] || null]));
    for (const key of ['icons', 'appearance', 'collectionIds']) { if (has(settings[key], collection)) recovery[key] = settings[key][collection]; delete settings[key][collection]; }
    for (const child of recovery.children) settings.parents[child] = parent;
    delete settings.parents[collection];
    settings.pinned = settings.pinned.filter(value => value !== collection);
    settings.playlistCollections = (settings.playlistCollections || []).filter(value => value !== collection);
    settings.order = settings.order.filter(value => value !== collection);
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
    settings[key] = dictionary(Object.fromEntries(Object.entries(values).map(([colName, value]) => [replace(colName), key === 'parents' ? replace(value) : value])));
  }
  for (const key of ['pinned', 'playlistCollections', 'order']) settings[key] = (settings[key] || []).map(replace);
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

export function mergeCollections(storage, input) {
  const data = load(storage), settings = data.settings;
  if (input.revision !== data.settingsRevision) throw new LocalError('Collections changed elsewhere. Refresh and try again.', 409);
  const source = name(input.source), target = name(input.target);
  if (source === target) throw new LocalError('Choose two different collections to combine.');
  if (!data.collections.includes(source) || !data.collections.includes(target)) throw new LocalError('Choose existing collections to combine.');
  for (let cur = target; cur !== null; cur = settings.parents[cur] || null) {
    if (cur === source) throw new LocalError('Move subcollections out before combining a collection into one of its subcollections.');
  }
  const now = new Date().toISOString();
  for (const item of data.items) {
    if (!item.collections.includes(source)) continue;
    item.collections = unique(item.collections.map(c => c === source ? target : c));
    item.collection = item.collections[0] || '';
    item.updatedAt = now;
    item.revision = crypto.randomUUID();
  }
  for (const child of Object.keys(settings.parents)) {
    if (settings.parents[child] === source) settings.parents[child] = target;
  }
  for (const pl of settings.youtubePlaylists) {
    if (pl.collection === source) pl.collection = target;
  }
  const seenPl = new Set();
  settings.youtubePlaylists = settings.youtubePlaylists.filter(pl => {
    const key = `${pl.collection}:${pl.id}`;
    if (seenPl.has(key)) return false;
    seenPl.add(key);
    return true;
  });
  for (const req of settings.youtubeRequests) {
    if (req.collection === source) req.collection = target;
  }
  for (const key of ['pinned', 'playlistCollections']) {
    const values = settings[key] || [];
    if (values.includes(source) && !values.includes(target)) values.push(target);
    settings[key] = values.filter(c => c !== source);
  }
  settings.order = settings.order.filter(c => c !== source);
  delete settings.parents[source];
  delete settings.icons[source];
  delete settings.appearance[source];
  delete settings.collectionIds[source];
  delete settings.sharedRepositories[source];
  data.collections = data.collections.filter(c => c !== source);
  const checked = normalizeLibrary(data);
  save(storage, checked, true);
  return {settings: checked.settings, revision: checked.settingsRevision, merged: {source, target}};
}

export function revokeSharedRepository(storage, input) {
  const data = load(storage), settings = data.settings;
  if (input.revision !== data.settingsRevision) throw new LocalError('Collections changed elsewhere. Refresh and try again.', 409);
  const collection = name(input.name);
  if (!has(settings.sharedRepositories, collection)) throw new LocalError('That shared repository link is already removed.', 404);
  delete settings.sharedRepositories[collection];
  const checked = normalizeLibrary(data);
  save(storage, checked, true);
  return {settings: checked.settings, revision: checked.settingsRevision};
}

export function saveCollection(storage, input, iconOnly) {
  if (!iconOnly && input.action === 'merge') return mergeCollections(storage, input);
  if (!iconOnly && input.action === 'revokeSharedRepo') return revokeSharedRepository(storage, input);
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
    if (has(input, 'playlist') && typeof input.playlist !== 'boolean') throw new LocalError('Choose a valid playlist setting.');
    if (input.create === exists) throw new LocalError(exists ? 'A collection with that name already exists.' : 'Unknown collection.');
    const parent = input.parent === null ? null : name(input.parent);
    if (parent !== null && !has(settings.parents, parent)) throw new LocalError('Unknown parent collection.');
    if (!exists) data.collections.push(collection);
    settings.parents[collection] = parent;
    assertHierarchy(settings.parents);
    if (!input.pinned) settings.pinned = settings.pinned.filter(value => value !== collection);
    else if (!settings.pinned.includes(collection)) settings.pinned.push(collection);
    if (has(input, 'playlist')) {
      const playlists = settings.playlistCollections ??= [];
      if (!input.playlist) settings.playlistCollections = playlists.filter(value => value !== collection);
      else if (!playlists.includes(collection)) playlists.push(collection);
    }
    if (has(input, 'appearance')) {
      if (input.appearance === null) delete settings.appearance[collection];
      else settings.appearance[collection] = validatedAppearance(input.appearance);
    }
    if (has(input, 'order')) {
      const order = names(input.order);
      if (order.length !== data.collections.length || order.length !== input.order.length || order.some(value => !has(settings.parents, value))) {
        throw new LocalError('Collection order must include each collection once.');
      }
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

export async function restore(storage, {backup, files}) {
  const data = load(storage);
  // Preflight every incoming ID before filtering additions or staging bytes.
  // An exported backup remains intact when it conflicts with a current entry.
  const currentItems = new Map(data.items.map(item => [item.id, item]));
  const index = await storage.archiveIndex?.() || {};
  for (const incoming of backup.items) {
    const current = currentItems.get(incoming.id);
    // The Markdown decoder also supplies an inline copy for legacy readers.
    // Keep v2 records file-backed. The attachment hashes are checked below.
    if (incoming.image && !current?.image && incoming.sourcePaths?.some(path =>
      path.startsWith('sources/' + incoming.id + '/image.') && files.has(path))) {
      delete incoming.image;
    }
    if (!current) continue;
    if (!sameEntryContent(current, incoming)) {
      throw new LocalError('This backup contains a different version of “' + incoming.title + '” (' + incoming.id + '). Nothing was imported; both your library and backup are unchanged.', 409);
    }
    const path = 'entries/' + incoming.id + '.md';
    if (files.has(path)) {
      const original = index.files?.[path] ? await storage.getBlob?.(index.files[path]) : null;
      const stable = value => JSON.stringify(Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b))));
      if (stable(entryMetadataExtras(original)) !== stable(entryMetadataExtras(files.get(path)))) {
        throw new LocalError('This backup has different extra metadata for “' + incoming.title + '”. Nothing was imported.', 409);
      }
    }
  }
  for (const [path, bytes] of files) {
    if (path.startsWith('sources/') && index.paths?.[path] && index.paths[path] !== await gitBlobId(bytes)) {
      throw new LocalError('This backup has different attachment bytes at ' + path + '. Nothing was imported.', 409);
    }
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
    if (mergedTrash.has(row.recoveryId) && JSON.stringify(mergedTrash.get(row.recoveryId)) !== JSON.stringify(row)) {
      throw new LocalError('Deleted collection recovery conflicts with this backup.', 409);
    }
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
    if (backup.settings.playlistCollections?.includes(collection)) (data.settings.playlistCollections ??= []).push(collection);
  }
  data.settings.order.push(...backup.settings.order.filter(collection => newCollections.includes(collection)));
  assertHierarchy(data.settings.parents);
  const linkCount = data.settings.youtubePlaylists.length;
  let settingsUpdated = trashChanged;
  data.settings.collectionTrash = [...mergedTrash.values()];
  if (empty) {
    // A ZIP can come from someone else. Only Settings or the user's own
    // library sync may opt this browser into saving a link without review.
    const previous = data.settings;
    data.settings = {...backup.settings, collectionTrash: [...mergedTrash.values()], youtubeRequests: []};
    for (const key of addressSettingKeys) {
      if (has(previous, key)) data.settings[key] = previous[key];
      else delete data.settings[key];
    }
  } else {
    const existing = new Set(data.settings.youtubePlaylists.map(row => JSON.stringify([row.collection, row.id])));
    data.settings.youtubePlaylists.push(...backup.settings.youtubePlaylists.filter(row => !existing.has(JSON.stringify([row.collection, row.id]))));
    for (const colName of newCollections) {
      if (Object.hasOwn(backup.settings.sharedRepositories, colName)) data.settings.sharedRepositories[colName] = backup.settings.sharedRepositories[colName];
    }
    data.settings.collectionIds ??= dictionary();
    for (const [col, cid] of Object.entries(incomingIds)) {
      if (data.collections.includes(col) && !has(data.settings.collectionIds, col)) {
        data.settings.collectionIds[col] = cid;
        settingsUpdated = true;
      }
    }
    for (const [k, v] of Object.entries(backup.settings)) {
      if (!addressSettingKeys.includes(k) && !knownSettingsKeys.has(k) && !forbiddenSettingsKeys.has(k) && !has(data.settings, k)) {
        data.settings[k] = v;
        settingsUpdated = true;
      }
    }
  }
  const fileCount = await prepareFiles(storage, files, added, empty);
  if (added.length || newCollections.length || fileCount || data.settings.youtubePlaylists.length !== linkCount || settingsUpdated) {
    storage.markRestored?.();
    data.items.push(...added);
    save(storage, data, newCollections.length > 0 || settingsUpdated);
  }
  return {added: added.length, skipped: backup.items.length - added.length};
}
