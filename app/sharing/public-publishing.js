import {projectShare, sealShare, generateShareKey, generateShareId, encodeShareKey, decodeShareKey, makeShareUrl} from './share-bundle.js';
import {createPublicationClient, validPublicationBinding, publicationBlobSha} from './publication-direct.js';
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const idPattern = /^[A-Za-z0-9_-]{22}$/;
const keyPattern = /^[A-Za-z0-9_-]{43}$/;
const clone = value => JSON.parse(JSON.stringify(value));
// Bind semantic identity to the exact public blob revision. Older clients may
// preserve unknown settings while replacing a snapshot; that stale marker must
// never suppress a real update. No marker means one conservative refresh.
function contentDigestFor(marker, sha) {
  return marker?.version === 1 && /^[0-9a-f]{64}$/.test(marker.digest) &&
    typeof sha === 'string' && /^[0-9a-f]{40}$/.test(sha) && marker.sha === sha ? marker.digest : undefined;
}
function controls(library) {
  const value = library.settings?.publications;
  if (value === undefined) return {version: 1, binding: null, shares: {}};
  if (!value || value.version !== 1 || typeof value.shares !== 'object' || Array.isArray(value.shares)) throw Error('Sharing settings need attention. Sync before making changes.');
  for (const [root, row] of Object.entries(value.shares)) {
    if (!uuid.test(root) || !row || !idPattern.test(row.id) || !['pending', 'published', 'stopping', 'stopped'].includes(row.state) ||
        row.state !== 'stopped' && !keyPattern.test(row.key) || row.previousId && !idPattern.test(row.previousId)) throw Error('Sharing settings need attention. Sync before making changes.');
  }
  return clone(value);
}
function rootName(library, rootId) { return Object.keys(library.settings?.collectionIds || {}).find(name => library.settings.collectionIds[name] === rootId && library.collections.includes(name)); }
async function snapshotDigest(snapshot) {
  const sha = async bytes => [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))].map(n => n.toString(16).padStart(2, '0')).join('');
  const assets = await Promise.all(snapshot.assets.map(async asset => ({id: asset.id, mime: asset.mime, sha256: await sha(asset.bytes)})));
  return sha(new TextEncoder().encode(JSON.stringify({...snapshot, assets})));
}
// All control records, including fragment keys, are normal private library settings.
// Mutation intents reach the private repo before their public Git commit.
export function createPublicationManager({broker, readLibrary, updateLibrary, readAsset, readPreview, createPreviewSession, presentation = false, syncPrivate, baseUrl, onProgress = () => {},
  transportFactory = createPublicationClient, clock = () => new Date().toISOString()} = {}) {
  let queue = Promise.resolve(), transportCache;
  const progress=(phase,label,rootId,extra={})=>{try{onProgress({phase,label,rootId,...extra});}catch{}};
  const projectionOptions={presentation,readPreview};
  async function project(library,rootId,options) {
    let contentDigest;
    const snapshot=await projectShare(library,rootId,readAsset,{...options,onContentSnapshot:async content=>{contentDigest=await snapshotDigest(content);}});
    return {snapshot,contentDigest,digest:await snapshotDigest(snapshot)};
  }
  function transportFor(binding) {
    if (transportCache?.bindingId !== binding.bindingId) {
      transportCache?.client.dispose?.();
      transportCache = {bindingId: binding.bindingId, client: transportFactory({broker, binding})};
    }
    return transportCache.client;
  }
  const inFlight = new Map();
  let activeLease=null;
  function captureWorkspaceLease() {
    try {
      if(broker.requiresWorkspaceLease && typeof broker.workspaceLease!=='function')throw Error('Reconnect this workspace before sharing.');
      return Promise.resolve(broker.workspaceLease?.() || (()=>{}));
    } catch(error) { return Promise.reject(error); }
  }
  const checkWorkspaceLease=async()=>{if(activeLease)await activeLease();};
  const serial = work => {
    // Capture at invocation, not when this action eventually reaches the queue.
    const lease=captureWorkspaceLease();lease.catch(()=>{});
    const result=queue.then(async()=>{const check=await lease;await check();activeLease=check;try{return await work();}finally{activeLease=null;}});
    queue=result.catch(()=>{});return result;
  };
  function oneAction(action, rootId, work) {
    const key = action + ':' + rootId;
    if (inFlight.has(key)) return inFlight.get(key);
    progress('queued', 'Waiting for access to this workspace…', rootId);
    const result = serial(work).finally(() => inFlight.delete(key));
    inFlight.set(key, result);
    return result;
  }
  async function change(work) {
    return updateLibrary(async library => {
      await checkWorkspaceLease();
      const config = controls(library);
      work(config, library);
      library.settings.publications = clone(config);
      return config;
    });
  }
  async function connection(config, lookup = broker.getPublicationStatus()) {
    const status = await lookup;
    const binding = status?.binding;
    if (!validPublicationBinding(binding)) throw Error('Set up a public publishing repository first.');
    if (config.binding && (binding.bindingId !== config.binding.bindingId || binding.repoId !== config.binding.repoId || binding.ownerId !== config.binding.ownerId)) throw Error('The publishing repository differs from your private sharing settings. Connect the original repository.');
    return binding;
  }
  function link(config, row) {
    if (!row?.key || !validPublicationBinding(config.binding)) return '';
    const [owner, repo] = config.binding.repoFullName.split('/');
    return makeShareUrl(baseUrl, {owner, repo, shareId: row.id, branch: config.binding.branch}, decodeShareKey(row.key));
  }
  async function state(rootId) {
    const library = await readLibrary(), config = controls(library), row = config.shares[rootId];
    return {name: rootName(library, rootId), binding: config.binding, publication: row || null, url: link(config, row)};
  }
  async function assertIntent(rootId, id, desiredState) {
    const library = await readLibrary(), config = controls(library), row = config.shares[rootId];
    if (!row || row.id !== id || row.state !== desiredState) throw Error('Sharing changed on another device. Review the current settings.');
    return {library, config, row};
  }
  async function publishWork(rootId, {rotate = false, automatic = false} = {}) {
    // Freeze both bytes and misses across every merge/reprojection in this
    // action. A retry gets a fresh bounded session, preserving its saved intent.
    const session=createPreviewSession?.({assertCurrent:checkWorkspaceLease});
    try {return await publishPrepared(rootId,{rotate,automatic},session?{presentation,readPreview:session.readPreview}:projectionOptions);}
    finally {session?.dispose();}
  }
  async function publishPrepared(rootId, {rotate = false, automatic = false} = {}, options=projectionOptions) {
    if (!uuid.test(rootId)) throw Error('Choose a saved collection to share.');
    progress('private-sync','Checking your private library…',rootId);
    // Both checks require the initiating workspace lease. The status request
    // only reads the binding. Compare it to the merged private settings below.
    let access;
    if (!automatic) {
      access = Promise.resolve().then(() => broker.getPublicationStatus());
      access.catch(() => {}); // private sync can fail before the lookup settles
      await syncPrivate();
      await checkWorkspaceLease();
    }
    let library = await readLibrary(), config = controls(library), row = config.shares[rootId];
    if (!rootName(library, rootId)) return row && row.state !== 'stopped' ? stopWork(rootId, true) : undefined;
    if (automatic && row?.state === 'stopped') return;
    if (automatic && row?.state === 'stopping') return stopWork(rootId, true);
    if (automatic && !row) return;
    // On unchanged automatic checks, do not inspect/download optional thumbnails.
    // Real attachment bytes, metadata, membership and presentation still count.
    if (automatic && row?.state === 'published') {
      const previousContent=contentDigestFor(row.content,row.sha);
      if (previousContent && previousContent === await snapshotDigest(await projectShare(library,rootId,readAsset,{presentation}))) { await checkWorkspaceLease();return state(rootId); }
    }
    progress('access','Checking publishing access…',rootId);
    const binding = await connection(config, access);
    await checkWorkspaceLease();
    progress('preparing','Preparing this collection…',rootId);
    // Validate required content before saving a new intent. Optional previews
    // can take several seconds on a cold device. Only an existing publication
    // or an interrupted upload needs the complete digest at this point.
    const needsDigest = (!rotate && row?.state === 'published') || (row?.state === 'pending' && row.pendingSha);
    const initialProjection = needsDigest || !options.readPreview ? await project(library,rootId,options) : null;
    if (!initialProjection) await projectShare(library,rootId,readAsset,{presentation});
    const {digest,contentDigest} = initialProjection || {};
    const initialRevision = library.revision;
    if (!rotate && row?.state === 'published' && row.digest === digest && contentDigestFor(row.content,row.sha) === contentDigest) return state(rootId);
    if (row?.state === 'pending' && row.pendingSha) {
      progress('recovering','Checking the previous publish result…',rootId);
      await checkWorkspaceLease();
      const uploaded = await transportFor(binding).inspect(row.id, row.previousId);
      if (uploaded.revoked) throw Object.assign(Error('This share was stopped. Sync before publishing a new link.'), {code: 'publication_conflict'});
      if (uploaded.sha === row.pendingSha && !uploaded.previousExists) {
        await change(next => {
          const current = next.shares[rootId];
          if (current?.id !== row.id || current.state !== 'pending') throw Error('Sharing changed while recovering. Sync again.');
          next.shares[rootId] = {...current, state: 'published', action: undefined, previousId: undefined, sha: row.pendingSha, digest: row.pendingDigest, content: contentDigestFor(row.pendingContent,row.pendingSha) ? row.pendingContent : undefined, pendingSha: undefined, pendingDigest: undefined, pendingContent: undefined, publishedAt: clock()};
        });
        progress('finalizing','Finishing your private sharing settings…',rootId);
        await syncPrivate();
        return row.pendingDigest === digest ? state(rootId) : publishPrepared(rootId, {automatic: true},options);
      }
    }
    const fresh = !row || row.state === 'stopped';
    if (fresh || rotate) {
      row = {id: generateShareId(), key: encodeShareKey(generateShareKey()), state: 'pending', action: rotate && !fresh ? 'rotate' : 'create', autoUpdate: row?.autoUpdate !== false,
        ...(rotate && !fresh ? {previousId: row.previousId || row.id} : {})};
    } else row = {...row, state: 'pending', action: row.action || 'update'};
    const intent = row;
    progress('saving-intent','Saving the sharing step to your private library…',rootId);
    const savedConfig = await change((next,live) => {
      const current = next.shares[rootId], previous = config.shares[rootId];
      if (!rootName(live, rootId) || current?.id !== previous?.id || current?.state !== previous?.state ||
          current?.key !== previous?.key || current?.sha !== previous?.sha || current?.pendingSha !== previous?.pendingSha ||
          next.binding?.bindingId !== config.binding?.bindingId) {
        throw Error('Sharing changed while preparing. Sync and try again.');
      }
      if (current) intent.autoUpdate = current.autoUpdate !== false;
      next.binding = binding;
      next.shares[rootId] = intent;
    });
    const earlyUrl = link(savedConfig, intent);
    if (earlyUrl && !automatic) progress('link-ready','Link created. Keep Inntake open until publishing finishes.',rootId,{url:earlyUrl});
    await syncPrivate();
    ({library, config, row} = await assertIntent(rootId, intent.id, 'pending'));
    if (!rootName(library, rootId)) return stopWork(rootId, true);
    // A private merge can change membership while persisting the upload intent.
    // Seal again until the projection matches the final private sync, before any public write.
    const transport = transportFor(binding);
    let bytes, currentDigest, currentContentDigest, stable = false;
    let cachedProjection = library.revision && library.revision === initialRevision ? initialProjection : null;
    for (let attempt = 0; attempt < 4; attempt++) {
      const current = await assertIntent(rootId, row.id, 'pending');
      if (!rootName(current.library, rootId)) return stopWork(rootId, true);
      if (current.library.revision !== initialRevision) cachedProjection = null;
      if (!cachedProjection) progress('previews','Preparing the collection and its images…',rootId);
      const projected = cachedProjection || await project(current.library,rootId,options), snapshot=projected.snapshot;
      cachedProjection = null;
      currentDigest = projected.digest;currentContentDigest=projected.contentDigest;
      progress('encrypting','Encrypting the selected collection…',rootId);
      bytes = await sealShare(snapshot, row.key, row.id);
      const pendingSha = await publicationBlobSha(bytes);
      let preparedLibrary;
      await change((next, live) => {
        const active = next.shares[rootId];
        if (active?.id !== row.id || active.state !== 'pending') throw Error('Sharing changed while preparing. Sync again.');
        if (live.revision && live.revision === current.library.revision) preparedLibrary = live;
        next.shares[rootId] = {...active, pendingSha, pendingDigest: currentDigest, pendingContent:{version:1,digest:currentContentDigest,sha:pendingSha}};
      });
      // save() assigns a revision to the exact object inside the write lock.
      // A later read could already include another tab's removal.
      const preparedRevision = preparedLibrary?.revision;
      progress('syncing-prepared','Saving the prepared share to your private library…',rootId);
      await syncPrivate();
      progress('rechecking','Rechecking the collection after private sync…',rootId);
      const latest = await assertIntent(rootId, row.id, 'pending');
      if (latest.row.pendingSha !== pendingSha) throw Error('Sharing changed while syncing. Review the current settings.');
      if (!rootName(latest.library, rootId)) return stopWork(rootId, true);
      if (preparedRevision && latest.library.revision === preparedRevision) { stable = true; break; }
      const latestDigest = await snapshotDigest(await projectShare(latest.library, rootId, readAsset, options));
      if (latestDigest === currentDigest) { stable = true; break; }
    }
    if (!stable) throw Error('This collection is still changing. Wait for private sync, then retry publishing.');
    progress('publishing','Saving the encrypted share to GitHub…',rootId);
    await checkWorkspaceLease();
    const result = row.previousId ? await transport.rotate(row.previousId, row.id, bytes) :
      await transport.put(row.id, bytes, {create: row.action === 'create', expectedSha: row.sha});
    await change(next => {
      const current = next.shares[rootId];
      if (current?.id !== row.id || current.state !== 'pending') throw Error('Sharing changed while publishing. Sync before trying again.');
      next.shares[rootId] = {...current, state: 'published', action: undefined, previousId: undefined, sha: result.sha, digest: currentDigest, content:{version:1,digest:currentContentDigest,sha:result.sha}, pendingSha: undefined, pendingDigest: undefined, pendingContent: undefined, publishedAt: clock()};
    });
    progress('finalizing','Finishing your private sharing settings…',rootId);
    await syncPrivate();
    return state(rootId);
  }
  async function stopWork(rootId, alreadySynced = false) {
    progress('private-sync','Checking your private library…',rootId);
    if (!alreadySynced) await syncPrivate();
    const library = await readLibrary(), config = controls(library), row = config.shares[rootId];
    if (!row || row.state === 'stopped') return state(rootId);
    progress('access','Checking publishing access…',rootId);
    const binding = await connection(config);
    await change(next => { next.shares[rootId] = {...row, state: 'stopping', autoUpdate: false}; });
    await syncPrivate();
    await assertIntent(rootId, row.id, 'stopping');
    const transport = transportFor(binding);
    progress('stopping','Stopping the public link on GitHub…',rootId);
    await checkWorkspaceLease();
    await transport.remove(row.id, {previousId: row.previousId});
    await change(next => {
      if (next.shares[rootId]?.id !== row.id || next.shares[rootId]?.state !== 'stopping') throw Error('Sharing changed while stopping. Sync before trying again.');
      next.shares[rootId] = {id: row.id, state: 'stopped', autoUpdate: false, stoppedAt: clock()};
    });
    progress('finalizing','Finishing stopped sharing settings…',rootId);
    await syncPrivate();
    return state(rootId);
  }
  return {
    state,
    adoptBinding: binding => serial(async () => {
      if (!validPublicationBinding(binding)) throw Error('Invalid publishing repository.');
      await change(config => { if (config.binding && config.binding.bindingId !== binding.bindingId) throw Error('Sync your sharing settings first.'); config.binding = binding; });
      await syncPrivate();
    }),
    ensureRoot: async name => {
      const started = broker.workspaceGeneration?.();
      const assertCurrent = () => {
        if (broker.workspaceGeneration?.() !== started) throw Object.assign(Error('The GitHub connection changed. Open Settings and try again.'), {code:'workspace_owner'});
      };
      // Opening existing sharing settings is a local read, not a GitHub write.
      // Only a missing collection ID needs the guarded migration below.
      const current = await readLibrary();
      assertCurrent();
      if (!current.collections.includes(name)) throw Error('This collection no longer exists.');
      if (current.collections.every(collection => uuid.test(current.settings.collectionIds?.[collection] || ''))) return current.settings.collectionIds[name];
      return serial(async () => {
      assertCurrent();
      let rootId;
      const existing = await readLibrary();
      assertCurrent();
      if (!existing.collections.includes(name)) throw Error('This collection no longer exists.');
      if (existing.collections.every(collection => uuid.test(existing.settings.collectionIds?.[collection] || ''))) return existing.settings.collectionIds[name];
      await updateLibrary(async library => {
        await checkWorkspaceLease();
        assertCurrent();
        if (!library.collections.includes(name)) throw Error('This collection no longer exists.');
        library.settings.collectionIds ??= {};
        for (const collection of library.collections) library.settings.collectionIds[collection] ??= crypto.randomUUID();
        rootId = library.settings.collectionIds[name];
      });
      return rootId;
      });
    },
    async status() { const library = await readLibrary(); return {config: controls(library), service: await broker.getPublicationStatus()}; },
    setup: (mode, repoName) => serial(async () => {
      const name = String(repoName || '').trim();
      const response = mode === 'existing' ? await broker.bindPublicationRepository({repoFullName: name}) : await broker.createPublicationRepository({repoName: name});
      const binding = response.binding;
      if (!validPublicationBinding(binding)) throw Error('Could not verify the public publishing repository.');
      await change(config => {
        if (config.binding && config.binding.repoId !== binding.repoId && Object.values(config.shares).some(row => row.state !== 'stopped')) throw Error('Stop existing shares before changing publishing repositories.');
        config.binding = binding;
      });
      await syncPrivate();
      return binding;
    }),
    publish: rootId => oneAction('publish', rootId, () => publishWork(rootId)),
    rotate: rootId => oneAction('rotate', rootId, () => publishWork(rootId, {rotate: true})),
    stop: rootId => oneAction('stop', rootId, () => stopWork(rootId)),
    setAutomatic: (rootId, value) => serial(async () => {
      await change(config => { if (config.shares[rootId]) config.shares[rootId].autoUpdate = value === true; });
      await syncPrivate();
    }),
    afterSync: () => serial(async () => {
      if (globalThis.navigator?.onLine === false || globalThis.document?.hidden === true) return;
      const library = await readLibrary(), config = controls(library), errors = [];
      for (const [rootId, row] of Object.entries(config.shares)) {
        try {
          if (row.state === 'stopping' || row.state !== 'stopped' && !rootName(library, rootId)) await stopWork(rootId, true);
          else if (row.state === 'pending' || row.state === 'published' && row.autoUpdate !== false) await publishWork(rootId, {automatic: true});
        } catch (error) { errors.push({rootId, message: error.message, code: error.code}); }
      }
      return {errors};
    }),
  };
}
