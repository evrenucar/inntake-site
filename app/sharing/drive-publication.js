import {namespace, readValue, writeValues} from '../storage/browser-store.js';
import {generateShareId, generateShareKey, encodeShareKey, projectShare} from './share-bundle.js';
import {makeDriveShareUrl} from './drive-share.js';
import {createPublicationPreviewSession} from './publication-thumbnails.js';

// Keep owner controls in this browser, outside the private workspace, ZIP and guest data.
// Publishing is explicit. Connecting or syncing Drive can never create a public file.
export function createDrivePublishing({provider, baseUrl, readLibrary, updateLibrary, readAsset,
  createPreviewSession = createPublicationPreviewSession}) {
  const storageKey = 'drivePublications';
  const records = async () => await readValue('state', storageKey) || {};
  const save = rows => writeValues('state', [[storageKey, rows]]);
  const serial = work => navigator.locks.request('inntake-drive-publishing:' + namespace, work);
  const canPublish = () => {
    const state = provider.getState();
    return state.sharingEnabled && state.connected;
  };
  async function list(library) {
    const names = new Map(Object.entries(library.settings.collectionIds || {}).map(([name, id]) => [id, name]));
    return Object.entries(await records()).map(([rootId, row]) => ({
      provider: 'gdrive', repoFullName: 'Google Drive', rootId, name: names.get(rootId) || '(Deleted collection)',
      publishedAt: row.publishedAt, state: row.state, autoUpdate: false,
      url: row.state === 'published' ? makeDriveShareUrl(baseUrl, row, row.key) : '',
    }));
  }
  async function publish(name, expectedId) {
    if (!canPublish()) throw Error('Reconnect Google Drive in Settings → Sync to publish.');
    const adapter = provider.shareAdapter();
    const assertCurrent = () => {
      if (!canPublish() || provider.shareAdapter() !== adapter) throw Error('Your Drive connection changed. Open Share again.');
    };
    return serial(async () => {
      assertCurrent();
      let library = await readLibrary();
      if (library.collections.some(col => !library.settings.collectionIds[col])) {
        await updateLibrary(current => {
          for (const col of current.collections) current.settings.collectionIds[col] ??= crypto.randomUUID();
        });
        library = await readLibrary();
      }
      const rootId = library.settings.collectionIds[name];
      if (!rootId || (expectedId && rootId !== expectedId)) throw Error('This collection changed. Open Share again.');
      const rows = await records(), previous = rows[rootId];
      const row = previous || {shareId: generateShareId(), key: encodeShareKey(generateShareKey()), state: 'pending'};
      // Other tabs can remove an entry while optional previews are downloading.
      // Rebuild from the latest revision using the same download budget and cache.
      const session = createPreviewSession({assertCurrent});
      const changed = () => Error('The library changed while preparing this share. Try again.');
      let snapshot;
      try {
        for (let attempt = 0; attempt < 4; attempt++) {
          assertCurrent();
          if (library.settings.collectionIds[name] !== rootId) throw changed();
          const projected = await projectShare(library, rootId, readAsset, {presentation:true, readPreview:session.readPreview});
          const latest = await readLibrary();
          if (latest.revision === library.revision) {
            snapshot = projected;
            break;
          }
          library = latest;
        }
      } finally { session.dispose(); }
      if (!snapshot) throw changed();
      assertCurrent();
      const result = await adapter.publishPublicShare({
        snapshot, shareId: row.shareId, key: row.key, existingFileId: row.fileId,
        beforeWrite: async () => {
          if ((await readLibrary()).revision !== library.revision) throw changed();
          assertCurrent();
        },
        beforeSharing: fileId => save({...rows, [rootId]: {...row, fileId}}),
      });
      rows[rootId] = {...row, state: 'published', fileId: result.fileId, resourceKey: result.resourceKey, publishedAt: new Date().toISOString()};
      await save(rows);
    });
  }
  async function stop(rootId) {
    return serial(async () => {
      const rows = await records(), row = rows[rootId];
      if (!row) return;
      await provider.shareAdapter().revokePublicShare({fileId: row.fileId, shareId: row.shareId});
      delete rows[rootId];
      await save(rows);
    });
  }
  return {list, canPublish, publish, stop};
}
