import '../items/entry-text.js';
import {createLinkPreviewQueue, validSavedLinkPreview, previewImagePath} from '../links/link-previews.js';
import {gitBlobId, prepareFiles} from './library-archive.js';
import {createDevicePlaylistQueue, mergeDevicePlaylistState, resolvePlaylistTarget} from '../links/playlist-requests.js';
import {applyPlaylistSnapshot, applyPlaylistSnapshotAsync, createPublicPlaylistClient, planLegacyPlaylistMigration, preparePlaylistItemIds} from '../links/youtube-playlist.js';
import {playlistScopeForStore} from '../items/entry-identity.js';
import {exclusive, readValue, writeValues} from './browser-store.js';
import {createYouTubeMetadataQueue, isYouTubePlaceholder} from '../links/link-metadata.js';
import {appBase, fallbackTitle, load, save, writeLibrary} from './library-schema.js';

const metadataQueues = new WeakMap();
const devicePlaylistQueues = new WeakMap();
const linkPreviewQueues = new WeakMap();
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
      await writeState(next);
      return next;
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
      const data = load(storage), result = applyPlaylistSnapshot(data, {action: 'unlink', playlist: request.id, collection: request.collection, deleteItems: Boolean(request.deleteItems)});
      if (result.settingsChanged || result.changed) save(storage, data, result.settingsChanged);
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

export function localLinkPreviewQueue(storage, nativeFetch, options = {}) {
  if (linkPreviewQueues.has(storage)) return linkPreviewQueues.get(storage);
  const queue = createLinkPreviewQueue({
    fetch: nativeFetch, base: appBase, readState: options.read, writeState: options.write,
    ...(options.compact ? {compact: options.compact} : {}),
    async applyPreview(candidate, metadata) {
      const image = metadata.thumbnail;
      const path = image ? previewImagePath(candidate.id, await gitBlobId(image.bytes), image.mime) : null;
      return writeLibrary(storage, async () => {
        const data = load(storage), current = data.items.find(item => item.id === candidate.id);
        if (!current || current.trashed || current.url !== candidate.url || validSavedLinkPreview(current.linkPreview, current.id, current.url)) return;
        const preview = {url: current.url, title: metadata.title, description: metadata.description, retrievedAt: new Date().toISOString()};
        if (path && storage.stageArchive) {
          const incoming = {...current, sourcePaths: [...new Set([...(current.sourcePaths || []), path])]};
          await prepareFiles(storage, new Map([[path, image.bytes]]), [incoming], false);
          current.sourcePaths = incoming.sourcePaths;
          preview.image = path;
        }
        const previousTitle = current.title;
        if (metadata.title && current.title === candidate.title && current.titleSource !== 'manual' &&
            (current.titleSource === 'automatic' || current.captureHash && current.title === fallbackTitle(current.url))) {
          current.title = metadata.title;
          current.titleSource = 'metadata';
        }
        current.body = globalThis.inntakeEntryText.hydrateGeneratedBody(current.body, previousTitle, current.title, current.revision === candidate.revision ? metadata.description : '');
        current.linkPreview = preview;
        current.revision = crypto.randomUUID();
        current.updatedAt = new Date().toISOString();
        save(storage, data);
        if (typeof window !== 'undefined') window.dispatchEvent(new Event('inntake-metadata-saved'));
      });
    },
  });
  linkPreviewQueues.set(storage, queue);
  return queue;
}
