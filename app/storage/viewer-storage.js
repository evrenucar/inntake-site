import {makeArchive, parseArchive} from './library-archive.js';
import {exportCollection} from './collection-export.js';
import {exclusive} from './browser-store.js';
import {isYouTubePlaceholder} from '../links/link-metadata.js';
import {
  LocalError, appBase, backupFormat, catalogCache, collectionTrashRecords, entryPath,
  libraryId, libraryKey, load, normalizeLibrary, object, parseLibraryRaw, save, writeLibrary, youtubeId,
} from './library-schema.js';
import {
  addEntryImage, capture, catalog, edit, refreshVideoTitle, renameCollectionData, restore, saveAddressSettings, saveCollection,
} from './library-mutations.js';
import {localLinkPreviewQueue, localPlaylistQueue, localYouTubeQueue} from './library-queues.js';
import {initBrowserLocalAssets} from './library-local-assets.js';

export {
  load, save, normalizeLibrary, collectionTrashRecords, renameCollectionData,
  localPlaylistQueue, localYouTubeQueue, localLinkPreviewQueue,
};

const json = (value, status = 200, headers = {}) => Response.json(value, {status, headers});

export function createLocalFetch(storage, nativeFetch, base = appBase, {metadataQueue, playlistQueue, linkPreviewQueue, imagePaths} = {}) {
  const youtubeQueue = metadataQueue || localYouTubeQueue(storage, nativeFetch);
  const deviceQueue = playlistQueue || localPlaylistQueue(storage, nativeFetch, base);
  const genericQueue = linkPreviewQueue || localLinkPreviewQueue(storage, nativeFetch);
  return async (input, init = {}) => {
    const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url, base);
    if (url.origin !== base.origin) return nativeFetch(input, init);
    if (url.pathname === '/assets/lucide-icons.json' || url.pathname === '/lucide-icons.json') return nativeFetch(new URL('./assets/lucide-icons.json', base), init);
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
        const hasStructured = typeof storage.getLibrary === 'function';
        const cacheKey = hasStructured ? storage.revisionToken : storage.getItem(libraryKey);
        const jobsKey = JSON.stringify(device.jobs || []);
        let cached = catalogCache.get(storage);
        if (!cached || cached.cacheKey !== cacheKey || cached.jobsKey !== jobsKey) {
          const data = hasStructured ? load(storage) : parseLibraryRaw(cacheKey);
          const catalogImages = new Map();
          const result = catalog(data, device.jobs, catalogImages);
          result.deviceSnapshotPresent = typeof storage.hasSnapshot === 'function' ? storage.hasSnapshot() : cacheKey !== null;
          cached = {
            cacheKey,
            jobsKey,
            bodyText: JSON.stringify(result),
            imageEntries: [...catalogImages.entries()],
            youtubeCandidates: data.items.filter(item => !item.trashed && isYouTubePlaceholder(item)),
            genericCandidates: data.items,
          };
          catalogCache.set(storage, cached);
        }
        if (imagePaths) {
          imagePaths.clear();
          for (const [path, value] of cached.imageEntries) imagePaths.set(path, value);
        }
        deviceQueue.resume();
        youtubeQueue.enqueue(cached.youtubeCandidates);
        genericQueue.enqueue(cached.genericCandidates);
        return new Response(cached.bodyText, {status: 200, headers: {'Content-Type': 'application/json'}});
      }
      if ((method === 'GET' && route === '/api/backup.zip') || (method === 'POST' && route === '/api/export')) {
        try {
          // Freeze only the record and blob references. Compression runs after
          // releasing the capture lock; referenced blobs are immutable.
          const snapshot = async () => {
            if (storage.refresh) await storage.refresh();
            return {data: load(storage), index: await storage.archiveIndex?.() || {}};
          };
          const {data, index} = storage.refresh ? await exclusive(snapshot) : await snapshot();
          if (route === '/api/export') {
            const options = JSON.parse(init.body ?? await input.text());
            const blob = await exportCollection(data, storage, index, options);
            return new Response(blob, {headers:{'Cache-Control':'no-store','Content-Disposition':'attachment'}});
          }
          const blob = await makeArchive(data, storage, index);
          return new Response(blob, {headers: {'Content-Disposition': 'attachment; filename="inntake-library.zip"'}});
        } catch (err) { throw new LocalError(err.message); }
      }
      if (method === 'GET' && route === '/api/backup') {
        return json({format: backupFormat, ...load(storage)}, 200, {'Content-Disposition': 'attachment; filename="inntake-library.json"'});
      }
      if (method === 'GET' && route.startsWith('/files/')) {
        const body = markdown(storage, route.slice('/files/'.length));
        if (body !== null) return new Response(body, {headers: {'Content-Type': 'text/plain; charset=utf-8'}});
      }
      if (method !== 'POST') return json({error: 'This feature is unavailable in the browser library.'}, 404);
      const raw = init.body ?? (input instanceof Request ? await input.text() : '');
      if (route === '/api/restore') {
        try {
          const parsed = await parseArchive(raw, normalizeLibrary);
          return json(await writeLibrary(storage, () => restore(storage, parsed)));
        } catch (err) {
          if (err instanceof LocalError || err.name === 'QuotaExceededError') throw err;
          throw new LocalError(err.message);
        }
      }
      const data = JSON.parse(raw);
      if (!object(data)) throw new LocalError('Expected a JSON object.');
      if (route === '/api/settings/address-capture') {
        return json(await writeLibrary(storage, () => saveAddressSettings(storage, data)));
      }
      if (route === '/api/youtube-playlist') {
        try { return json(await deviceQueue.enqueue(data)); }
        catch (error) { throw new LocalError(error.message); }
      }
      if (route === '/api/items') {
        const result = await writeLibrary(storage, () => capture(storage, data, imagePaths));
        if (result.created && result.source.url) {
          if (youtubeId(result.source.url)) {
            if (!data.title?.trim()) youtubeQueue.enqueue([{...result.source, titleLanguage: data.titleLanguage}]);
          } else genericQueue.enqueue([load(storage).items.find(item => item.id === result.source.id)]);
        }
        return json(result, result.created ? 201 : 200);
      }
      if (route === '/api/collections' || route === '/api/collection-icon') {
        return json(await writeLibrary(storage, () => saveCollection(storage, data, route.endsWith('icon'))));
      }
      const imageRoute = /^\/api\/items\/([0-9a-f-]{36})\/images$/.exec(route);
      if (imageRoute) return json(await writeLibrary(storage, () => addEntryImage(storage, imageRoute[1], data, imagePaths)));
      const titleRoute = /^\/api\/items\/([0-9a-f-]{36})\/video-title$/.exec(route);
      if (titleRoute) return json(await writeLibrary(storage, () => refreshVideoTitle(storage, titleRoute[1], data, imagePaths)));
      const itemRoute = /^\/api\/items\/([0-9a-f-]{36})$/.exec(route);
      if (itemRoute) return json(await writeLibrary(storage, () => edit(storage, itemRoute[1], data, imagePaths), {draft: init.inntakeDraft === true}));
      return json({error: 'This feature is unavailable in the browser library.'}, 404);
    } catch (error) {
      if (error instanceof LocalError) return json({error: error.message}, error.status);
      if (error instanceof SyntaxError) return json({error: 'Could not read the JSON data.'}, 400);
      if (error.name === 'QuotaExceededError') return json({error: 'Browser storage is full. Download a ZIP backup in Settings before freeing space.'}, 507);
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
  initBrowserLocalAssets({createLocalFetch, markdown, base: appBase});
}
