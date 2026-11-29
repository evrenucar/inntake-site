import {decodeWorkspace, encodeWorkspace} from './github-codec.js';
import {exclusive, libraryView, mounted, namespace, readValue, writeValues} from './browser-store.js';
import {gitBlobId} from './library-archive.js';
import {createDirectArchiveClient} from './github-direct.js';
import {load, normalizeLibrary, save} from './viewer-storage.js';

export const repoPattern = /^[a-z\d][a-z\d-]{0,38}\/[a-z\d_.-]{1,100}$/i;
const oid = /^[a-f\d]{40}$/;
const branchPattern = /^[a-z\d][a-z\d._/-]{0,127}$/i;
const ownedFields = ['id','title','url','createdAt','updatedAt','body','category','impact','core','archived','trashed','collections','image'];
const knownSettingsKeys = new Set([
  'version', 'youtubePlaylists', 'youtubeRequests', 'sharedRepositories',
  'parents', 'icons', 'appearance', 'pinned', 'order', 'collectionIds',
]);
const forbiddenSettingsKeys = new Set([
  'grants', 'acls', 'acl', 'public_links', 'publicLinks', 'agents',
  'receipts', 'activity', 'pending_op', 'pendingOp', 'privateRegistry',
  'private_registry', 'credentials', 'credential', 'tokens', 'token',
  'token_hash', 'tokenHash', 'access', 'sidecar',
]);
const text = new TextEncoder();
const utf8Fatal = new TextDecoder('utf-8', {fatal: true});
const sorted = value => Array.isArray(value) ? value.map(sorted) : value && typeof value === 'object'
  ? Object.fromEntries(Object.keys(value).sort().map(key => [key, sorted(value[key])])) : value;
const stringify = value => JSON.stringify(sorted(value));
const defaultStore = {readValue, writeValues, libraryView, exclusive};
const directClients = new WeakMap();

async function sha256Hex(bytes) {
  const hash = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, '0')).join('');
}

function snapshot(library) {
  const rows = new Map();
  for (const item of library.items) rows.set('item:' + item.id, item);
  for (const name of library.collections) {
    const {parents, icons, appearance, pinned} = library.settings;
    rows.set('collection:' + name, {name, parent:parents[name] ?? null, icon:icons[name], appearance:appearance[name], pinned:pinned.includes(name)});
    const cid = library.settings.collectionIds?.[name];
    if (cid) rows.set('collectionId:' + name, {name, id:cid});
  }
  for (const link of library.settings.youtubePlaylists || []) rows.set('youtubeLink:' + JSON.stringify([link.collection, link.id]), link);
  for (const job of library.settings.youtubeRequests || []) rows.set('youtubeRequest:' + job.key, job);
  if (library.settings.order.length) rows.set('order', library.settings.order);
  for (const [key, value] of Object.entries(library.settings || {})) {
    if (!knownSettingsKeys.has(key) && !forbiddenSettingsKeys.has(key) && value !== undefined) {
      rows.set('setting:' + key, value);
    }
  }
  return rows;
}
async function fingerprints(rows) {
  const output = Object.create(null);
  await Promise.all(Array.from(rows, async ([key, value]) => {
    const payload = key.startsWith('item:') ? Object.fromEntries(ownedFields.map(field => [field, value[field]])) : value;
    const hash = await crypto.subtle.digest('SHA-256', text.encode(stringify(payload)));
    output[key] = Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, '0')).join('');
  }));
  return output;
}
export async function mergeLibraries(local, remote, base = {}, resolutions = {}) {
  const left = snapshot(local), right = snapshot(remote);
  const [localHashes, remoteHashes] = await Promise.all([fingerprints(left), fingerprints(right)]);
  const rows = new Map(), conflicts = [];
  for (const key of new Set([...left.keys(), ...right.keys(), ...Object.keys(base)])) {
    const l = localHashes[key], r = remoteHashes[key], prior = base[key];
    let picked;
    if (l === r) picked = right.get(key) ?? left.get(key);
    else if (r === prior) picked = left.get(key);
    else if (l === prior) picked = right.get(key);
    else {
      const pair = (l ?? '-') + '/' + (r ?? '-');
      const decision = resolutions[key];
      if (decision?.pair === pair && ['local','remote'].includes(decision.side)) {
        picked = decision.side === 'local' ? left.get(key) : right.get(key);
      } else {
        conflicts.push({key, pair, label:left.get(key)?.title || right.get(key)?.title || key.replace(/^collection:/, '')});
      }
    }
    if (picked !== undefined) rows.set(key, picked);
  }
  if (conflicts.length) return {conflicts};
  const items = [], collections = [], youtubePlaylists = [], youtubeRequests = [];
  const parents = Object.create(null), icons = Object.create(null), appearance = Object.create(null), pinned = [], collectionIds = Object.create(null), extraSettings = Object.create(null);
  for (const [key, row] of rows) {
    if (key.startsWith('item:')) {
      const old = left.get(key), unchanged = localHashes[key] === remoteHashes[key] || row === old;
      items.push({...row, revision:unchanged && old ? old.revision : crypto.randomUUID(), captureHash:row.captureHash ?? old?.captureHash});
    } else if (key.startsWith('youtubeLink:')) youtubePlaylists.push(row);
    else if (key.startsWith('youtubeRequest:')) youtubeRequests.push(row);
    else if (key.startsWith('collection:')) {
      collections.push(row.name);
      parents[row.name] = row.parent;
      if (row.icon) icons[row.name] = row.icon;
      if (row.appearance) appearance[row.name] = row.appearance;
      if (row.pinned) pinned.push(row.name);
    } else if (key.startsWith('collectionId:')) {
      collectionIds[row.name] = row.id;
    } else if (key.startsWith('setting:')) {
      const settingKey = key.slice('setting:'.length);
      if (!knownSettingsKeys.has(settingKey) && !forbiddenSettingsKeys.has(settingKey)) extraSettings[settingKey] = row;
    }
  }
  const activeSet = new Set(collections);
  const seenUuid = new Map();
  for (const colName of Object.keys(collectionIds)) {
    if (!activeSet.has(colName)) {
      delete collectionIds[colName];
      continue;
    }
    const cid = collectionIds[colName];
    const priorName = seenUuid.get(cid);
    if (priorName && priorName !== colName) {
      const key = 'collectionId:' + colName;
      const l = localHashes[key], r = remoteHashes[key];
      conflicts.push({key, pair:(l ?? '-') + '/' + (r ?? '-'), label:'Collection ID · ' + colName});
    } else {
      seenUuid.set(cid, colName);
    }
  }
  if (conflicts.length) return {conflicts};
  const library = normalizeLibrary({version:1, collections, items, settings:{...extraSettings, youtubePlaylists, youtubeRequests, sharedRepositories:remote.settings.sharedRepositories, parents, icons, appearance, pinned, order:rows.get('order') || [], collectionIds}});
  return {library, hashes:await fingerprints(snapshot(library))};
}

export function github(repo, token, network = fetch) {
  if (!repoPattern.test(repo) || repo.split('/').some(part => ['.','..'].includes(part))) throw new Error('Enter a repository as owner/name.');
  if (!token.trim()) throw new Error('Enter a GitHub token for this repository.');
  const endpoint = 'https://api.github.com/repos/' + repo;
  const request = async (path, method = 'GET', body) => {
    const response = await network(endpoint + path, {method, signal:AbortSignal.timeout(20000), cache:'no-store', credentials:'omit', redirect:'error', referrerPolicy:'no-referrer',
      headers:{Authorization:'Bearer ' + token.trim(), Accept:'application/vnd.github+json', 'X-GitHub-Api-Version':'2022-11-28',
        ...(body ? {'Content-Type':'application/json'} : {})}, ...(body ? {body:JSON.stringify(body)} : {})});
    if (!response.ok) {
      if (response.status === 401 || response.status === 403 || response.status === 429) {
        const limited = response.status === 429 || response.headers.has('retry-after') || response.headers.get('x-ratelimit-remaining') === '0';
        const error = new Error(limited ? 'GitHub requested a pause. Sync will retry.' : 'GitHub denied access. Check your connection in Settings.');
        error.authRequired = !limited;
        error.retryAfter = Math.max(Number(response.headers.get('retry-after')) * 1000, Number(response.headers.get('x-ratelimit-reset')) * 1000 - Date.now(), 0);
        throw error;
      }
      if (response.status === 404) throw new Error('GitHub could not find this private repository or its data branch. Check the name and token access.');
      if ([409,422].includes(response.status)) throw new Error('GitHub could not update this branch. Sync again to pick up changes, or check branch protection.');
      throw new Error('GitHub request failed (' + response.status + '). Your local edits are saved.');
    }
    return response.json();
  };
  return {
    async verify() {
      const info = await request('');
      if (info.private !== true || info.visibility !== 'private' || info.full_name?.toLowerCase() !== repo.toLowerCase()) throw new Error('Choose a private repository with this exact owner and name.');
      return info;
    }, request
  };
}

function encodedBranch(branch) {
  if (!branchPattern.test(branch) || branch.includes('..') || branch.endsWith('.') || branch.split('/').some(part => !part || part.startsWith('.') || part.endsWith('.lock'))) throw new Error('Enter a valid data branch.');
  return branch.split('/').map(encodeURIComponent).join('/');
}
function sha(value) {
  if (!oid.test(value)) throw new Error('GitHub returned an invalid revision.');
  return value;
}

function sourcePath(path) {
  return path.startsWith('sources/') && !/^sources\/migrations(?:\/|$)/i.test(path) && !/[\\\x00-\x1f]/.test(path) &&
    path.split('/').every(part => part && !part.startsWith('.'));
}
function dataPath(path) {
  return path === 'collections.json' || /^entries\/[0-9a-f-]{36}\.md$/.test(path) || sourcePath(path);
}
async function pool(inputs, work) {
  let next = 0, failure;
  await Promise.all(Array.from({length:Math.min(4, inputs.length)}, async () => {
    while (next < inputs.length && !failure) {
      const index = next++;
      try { await work(inputs[index]); } catch (err) { failure = err; }
    }
  }));
  if (failure) throw failure;
}
function toBase64(bytes) {
  let str = '';
  for (let i=0; i<bytes.length; i+=16384) str += String.fromCharCode(...bytes.subarray(i, i+16384));
  return btoa(str);
}

export async function readWorkspace(api, branch, readBlob, cacheBlob, report, ref) {
  ref ??= await api.request('/git/ref/heads/' + encodedBranch(branch));
  const head = sha(ref.object?.sha);
  const commit = await api.request('/git/commits/' + head);
  const tree = sha(commit.tree?.sha);
  const listing = await api.request('/git/trees/' + tree + '?recursive=1');
  if (listing.truncated || !Array.isArray(listing.tree)) throw new Error('GitHub returned an incomplete file list. No changes were made.');
  const paths = new Map();
  for (const entry of listing.tree) {
    if (entry.type === 'tree' && ['entries','sources'].includes(entry.path)) continue;
    if (entry.type === 'tree' && sourcePath(entry.path)) continue;
    if (entry.mode !== '100644' || entry.type !== 'blob' || !dataPath(entry.path)) throw new Error('This branch contains files outside the Inntake library. Choose its data-only branch.');
    paths.set(entry.path, sha(entry.sha));
  }
  const files = new Map(), blobs = new Map();
  const ids = Array.from(new Set(paths.values()));
  let count = 0;
  await pool(ids, async id => {
    let bytes = await readBlob(id);
    if (!bytes) {
      const blob = await api.request('/git/blobs/' + id);
      if (blob.sha !== id || blob.encoding !== 'base64') throw new Error('GitHub returned an unreadable file.');
      bytes = Uint8Array.from(atob(blob.content.replace(/\s/g, '')), ch => ch.charCodeAt(0));
      if (bytes.length !== blob.size) throw new Error('GitHub returned an incomplete file.');
      await cacheBlob(id, bytes);
    }
    blobs.set(id, bytes);
    count++;
    if (count % 20 === 0) report?.('Reading library files · ' + count + '/' + ids.length);
  });
  for (const [path, id] of paths) files.set(path, blobs.get(id));
  return {files, paths, tree, head};
}

export async function publish(api, branch, remote, changes, cacheBlob) {
  if (!changes.size) return remote.head;
  await api.verify();
  const tree = [];
  // GitHub recommends sequential writes to avoid secondary rate limits.
  for (const [path, bytes] of changes) {
    if (!dataPath(path) || !(bytes instanceof Uint8Array)) throw new Error('Refused an invalid library file.');
    const blob = await api.request('/git/blobs', 'POST', {encoding:'base64', content:toBase64(bytes)});
    const id = sha(blob.sha);
    await cacheBlob(id, bytes);
    remote.paths.set(path, id);
    tree.push({path, type:'blob', mode:'100644', sha:id});
  }
  const updated = await api.request('/git/trees', 'POST', {base_tree:remote.tree, tree});
  const commit = await api.request('/git/commits', 'POST', {message:'Sync Inntake library', tree:sha(updated.sha), parents:[remote.head]});
  await api.request('/git/refs/heads/' + encodedBranch(branch), 'PATCH', {sha:sha(commit.sha), force:false});
  return commit.sha;
}

export async function syncWorkspace({repo, branch, token, report, resolutions, automatic = false}) {
  repo = repo.trim().toLowerCase();
  if (mounted !== null && repo !== mounted.toLowerCase()) throw new Error('This shared library belongs to a different repository.');
  const api = github(repo, token);
  const binding = repo + '#' + branch;
  return navigator.locks.request('inntake-github:' + namespace, async () => {
    const prior = await readValue('state', 'sync');
    if (prior && prior.binding !== binding) throw new Error('This library is connected to ' + prior.binding + '. Open another library separately.');
    const dirty = await readValue('state', 'syncDirty');
    const cached = await readValue('state','assets');
    if (automatic && cached?.files && prior && dirty === false && Date.now() - (prior.checked || 0) < 12000) return {unchanged:true};
    const ref = await api.request('/git/ref/heads/' + encodedBranch(branch));
    if (cached?.files && prior && dirty === false && prior.head === sha(ref.object?.sha)) {
      await writeValues('state', [['sync', {...prior, checked:Date.now()}]]);
      return {unchanged:true};
    }
    await api.verify();
    report('Reading private library…');
    const cacheBlob = (id, bytes) => writeValues('blobs', [[id, bytes]]);
    const remote = await readWorkspace(api, branch, id => readValue('blobs', id), cacheBlob, report, ref);
    if (prior && prior.head !== remote.head) {
      const comparison = await api.request('/compare/' + sha(prior.head) + '...' + remote.head + '?per_page=1');
      if (!['ahead', 'identical'].includes(comparison.status) || comparison.merge_base_commit?.sha !== prior.head) {
        throw new Error('GitHub branch history was replaced. Your local library is intact. Restore the previous branch history before syncing.');
      }
    }
    const remoteLibrary = normalizeLibrary(decodeWorkspace(remote.files));
    const {view, imports} = await exclusive(async () => ({
      view:await libraryView(), imports:(await readValue('state','assets'))?.pending || {}
    }));
    const local = load(view);
    const merged = await mergeLibraries(local, remoteLibrary, prior?.hashes, resolutions);
    if (merged.conflicts) return merged;
    // Imported archives can contain arbitrary source attachments and native metadata.
    // Stage their validated bytes on the same atomic Git commit as the imported cards.
    const imported = new Map();
    for (const [path,id] of Object.entries(imports)) {
      if (remote.paths.has(path)) {
        if (sourcePath(path) && remote.paths.get(path) !== id) throw Error('A restored attachment conflicts with GitHub: ' + path);
      } else {
        const bytes = await readValue('blobs',id);
        if (!bytes) throw Error('A restored file is missing on this device: ' + path);
        imported.set(path,bytes);
      }
    }
    const base = imported.size ? new Map([...remote.files,...imported]) : remote.files;
    const changes = new Map([...imported,...encodeWorkspace(merged.library, base)]);
    report(changes.size ? 'Saving changes to GitHub…' : 'Updating this device…');
    const head = await publish(api, branch, remote, changes, cacheBlob);
    for (const [path, bytes] of changes) remote.files.set(path, bytes);
    return finalizeSyncCommit({
      store: defaultStore,
      remoteFiles: remote.files,
      remotePaths: remote.paths,
      mergedLibrary: merged.library,
      local,
      view,
      imports,
      stateBase: {binding, repo, branch, head},
      changedCount: changes.size,
    });
  });
}

async function finalizeSyncCommit({store, remoteFiles, remotePaths, mergedLibrary, local, view, imports, stateBase, changedCount}) {
  // Adopt the exact canonical representation so a retry starts from the same
  // data, including new attachment paths and normalized Markdown metadata.
  const canonical = normalizeLibrary(decodeWorkspace(remoteFiles));
  const oldItems = new Map(mergedLibrary.items.map(item => [item.id, item]));
  for (const item of canonical.items) {
    const old = oldItems.get(item.id);
    item.revision = old?.revision ?? crypto.randomUUID();
    if (old?.captureHash) item.captureHash = old.captureHash;
  }
  const hashes = await fingerprints(snapshot(canonical));
  const timestamp = new Date().toISOString();
  const state = {...stateBase, hashes, timestamp, checked: Date.now()};
  const paths = Object.fromEntries([...remotePaths].filter(([path]) => sourcePath(path)));
  // Network work leaves captures free to save. Reconcile any edits made while
  // the request was in flight before committing the new baseline.
  return store.exclusive(async () => {
    await view.refresh();
    const latest = load(view);
    let data = canonical, pending = false;
    if (latest.revision !== local.revision) {
      const rebase = await mergeLibraries(latest, canonical, await fingerprints(snapshot(local)));
      if (rebase.conflicts) return {retry: true};
      data = rebase.library;
      pending = stringify(rebase.hashes) !== stringify(hashes);
    }
    save(view, data, true);
    const current = await store.readValue('state', 'assets') || {};
    const remaining = Object.fromEntries(Object.entries(current.pending || {}).filter(([path, id]) => imports[path] !== id));
    const originals = Object.fromEntries([...remotePaths].filter(([path]) => !sourcePath(path)));
    if (current.files?.['INDEX.md']) originals['INDEX.md'] = current.files['INDEX.md'];
    for (const [path, id] of Object.entries(current.paths || {})) {
      if (!sourcePath(path) || Object.hasOwn(remaining, path)) paths[path] = id;
    }
    for (const [path, id] of Object.entries(remaining)) if (!sourcePath(path)) originals[path] = id;
    const assets = {head: crypto.randomUUID(), files: originals, paths, pending: remaining};
    await view.flush([['sync', state], ['syncDirty', pending || Object.keys(remaining).length > 0], ['assets', assets]], true);
    return {changed: changedCount, items: data.items.length, timestamp, pending};
  });
}

async function encodeServiceChanges(changes) {
  const encoded = [];
  for (const [path, bytes] of changes) {
    if (!dataPath(path) || !(bytes instanceof Uint8Array)) throw new Error('Refused an invalid library file.');
    const digest = await sha256Hex(bytes);
    let encoding = 'base64';
    let content;
    try {
      content = utf8Fatal.decode(bytes);
      encoding = 'utf-8';
    } catch {
      content = toBase64(bytes);
    }
    encoded.push({path, encoding, sha256: digest, content});
  }
  return encoded;
}

function buildKnownBlobs(cached) {
  const candidate = {...cached?.files, ...cached?.paths};
  const known = {};
  let size = 2;
  for (const [path, hash] of Object.entries(candidate)) {
    if (!dataPath(path) || typeof hash !== 'string' || !oid.test(hash)) continue;
    const delta = path.length + hash.length + 6;
    if (size + delta > 48000) break;
    known[path] = hash;
    size += delta;
  }
  return known;
}

export async function syncWorkspaceViaService({client, binding, report, resolutions, automatic = false, store = defaultStore} = {}) {
  if (await client?.getTransport?.() === 'github-direct') {
    const key = JSON.stringify([binding?.ownerId, binding?.bindingId, binding?.repoId, binding?.repoFullName, binding?.branch]);
    let cached = directClients.get(client);
    if (!cached || cached.key !== key || cached.store !== store) {
      cached?.adapter.clearCredential();
      cached = {key, store, adapter: createDirectArchiveClient({broker: client, binding, store, report})};
      directClients.set(client, cached);
    }
    cached.adapter.setReport(report);
    client = cached.adapter;
  }
  if (!client || typeof client.pullArchive !== 'function' || typeof client.pushArchive !== 'function') {
    throw new Error('GitHub access service client is unavailable.');
  }
  const repo = String(binding?.repoFullName || '').trim().toLowerCase();
  const branch = String(binding?.branch || '').trim();
  if (!repoPattern.test(repo) || repo.split('/').some(part => ['.', '..'].includes(part))) {
    throw new Error('Bound repository name is invalid.');
  }
  encodedBranch(branch);
  if (mounted !== null && repo !== mounted.toLowerCase()) {
    throw new Error('This shared library belongs to a different repository.');
  }
  const bindingKey = repo + '#' + branch;
  const withLock = store.syncLock || (fn => (globalThis.navigator?.locks ? globalThis.navigator.locks.request('inntake-github:' + namespace, fn) : fn()));

  return withLock(async () => {
    const prior = await store.readValue('state', 'sync');
    if (prior && prior.binding !== bindingKey) {
      throw new Error('This library is connected to ' + prior.binding + '. Disconnect or open another library separately.');
    }
    if (prior?.repoId && binding?.repoId && prior.repoId !== binding.repoId) {
      throw new Error('Bound repository identity changed. Disconnect before binding a different repository.');
    }
    const dirty = await store.readValue('state', 'syncDirty');
    const cached = await store.readValue('state', 'assets');
    if (automatic && cached?.files && prior && dirty === false && Date.now() - (prior.checked || 0) < 12000) {
      return {unchanged: true};
    }

    report?.('Reading private library…');
    const ifHeadNot = cached?.files && prior && dirty === false && prior.head && oid.test(prior.head) ? prior.head : undefined;
    let pulled = await client.pullArchive({ifHeadNot, knownBlobs: buildKnownBlobs(cached), limit: 25});
    if (pulled.unchanged) {
      await store.writeValues('state', [['sync', {...prior, checked: Date.now()}]]);
      return {unchanged: true};
    }
    if (pulled.head !== null && pulled.head !== undefined) sha(pulled.head);
    if (pulled.tree !== null && pulled.tree !== undefined) sha(pulled.tree);

    const hydrateRemote = async pullPayload => {
      const blobShas = pullPayload.blobShas || {};
      const files = new Map();
      const paths = new Map();
      for (const [path, blobSha] of Object.entries(blobShas)) {
        if (!dataPath(path)) throw new Error('This branch contains files outside the Inntake library.');
        sha(blobSha);
        paths.set(path, blobSha);
      }
      for (const rec of pullPayload.files || []) {
        if (!dataPath(rec.path)) throw new Error('This branch contains files outside the Inntake library.');
        let bytes;
        if (rec.encoding === 'utf-8' && typeof rec.content === 'string') bytes = text.encode(rec.content);
        else if (rec.encoding === 'base64' && typeof rec.content === 'string') bytes = Uint8Array.from(atob(rec.content.replace(/\s/g, '')), c => c.charCodeAt(0));
        else throw new Error('Service returned an unreadable file.');
        if (rec.sha256 && (await sha256Hex(bytes)) !== rec.sha256) throw new Error('File checksum verification failed for ' + rec.path);
        const gitSha = await gitBlobId(bytes);
        if (paths.has(rec.path) && paths.get(rec.path) !== gitSha) throw new Error('Git blob verification failed for ' + rec.path);
        await store.writeValues('blobs', [[gitSha, bytes]]);
        files.set(rec.path, bytes);
        paths.set(rec.path, gitSha);
      }
      for (const [path, blobSha] of paths) {
        if (files.has(path)) continue;
        const cachedBytes = await store.readValue('blobs', blobSha);
        if (!cachedBytes) return null;
        files.set(path, cachedBytes);
      }
      return {files, paths};
    };

    let hydrated = await hydrateRemote(pulled);
    let rounds = 0, headChanges = 0, fullRetry = false;
    while (!hydrated) {
      if (!pulled.partial && fullRetry) throw new Error('Could not read all library files from sync service.');
      if (!pulled.partial) fullRetry = true;
      const knownBlobs = Object.create(null);
      for (const [path, id] of Object.entries(pulled.blobShas || {})) {
        if (await store.readValue('blobs', id)) knownBlobs[path] = id;
      }
      if (++rounds > Object.keys(pulled.blobShas || {}).length + 3) throw new Error('Could not finish downloading this library. Try again.');
      report?.('Reading private library · ' + Object.keys(knownBlobs).length + '/' + Object.keys(pulled.blobShas || {}).length);
      const next = await client.pullArchive({knownBlobs, limit: 25});
      if (next.unchanged) throw new Error('Sync service returned an incomplete library.');
      if (next.head !== null && next.head !== undefined) sha(next.head);
      if (next.tree !== null && next.tree !== undefined) sha(next.tree);
      if (next.head !== pulled.head && ++headChanges > 2) return {retry: true};
      if (next.partial && next.head === pulled.head && !(next.files || []).length) {
        throw new Error('Sync download stopped before all files arrived. Try again.');
      }
      pulled = next;
      hydrated = await hydrateRemote(pulled);
    }

    const remoteFiles = hydrated.files;
    const remotePaths = hydrated.paths;
    const remoteLibrary = remoteFiles.size
      ? normalizeLibrary(decodeWorkspace(remoteFiles))
      : normalizeLibrary({version: 1, collections: [], items: []});

    const {view, imports} = await store.exclusive(async () => ({
      view: await store.libraryView(),
      imports: (await store.readValue('state', 'assets'))?.pending || {},
    }));
    const local = load(view);
    const merged = await mergeLibraries(local, remoteLibrary, prior?.hashes, resolutions);
    if (merged.conflicts) return merged;

    const imported = new Map();
    for (const [path, id] of Object.entries(imports)) {
      if (remotePaths.has(path)) {
        if (sourcePath(path) && remotePaths.get(path) !== id) throw Error('A restored attachment conflicts with GitHub: ' + path);
      } else {
        const bytes = await store.readValue('blobs', id);
        if (!bytes) throw Error('A restored file is missing on this device: ' + path);
        imported.set(path, bytes);
      }
    }
    const base = imported.size ? new Map([...remoteFiles, ...imported]) : remoteFiles;
    const changes = new Map([...imported, ...encodeWorkspace(merged.library, base)]);
    const mergedItemIds = new Set(merged.library.items.map(item => item.id));
    const deletions = [];
    for (const path of remotePaths.keys()) {
      const match = /^entries\/([0-9a-f-]{36})\.md$/.exec(path);
      if (match && !mergedItemIds.has(match[1])) deletions.push(path);
    }

    let head = pulled.head || null;
    if (changes.size || deletions.length) {
      report?.('Saving changes to GitHub…');
      const encodedChanges = await encodeServiceChanges(changes);
      const pushed = await client.pushArchive({
        expectedHead: head,
        changes: encodedChanges,
        deletions,
        message: 'Sync Inntake library',
      });
      head = sha(pushed.head);
      for (const [path, bytes] of changes) {
        const gitSha = await gitBlobId(bytes);
        await store.writeValues('blobs', [[gitSha, bytes]]);
        remotePaths.set(path, gitSha);
        remoteFiles.set(path, bytes);
      }
      for (const path of deletions) {
        remotePaths.delete(path);
        remoteFiles.delete(path);
      }
    } else {
      report?.('Updating this device…');
    }

    return finalizeSyncCommit({
      store,
      remoteFiles,
      remotePaths,
      mergedLibrary: merged.library,
      local,
      view,
      imports,
      stateBase: {
        mode: 'service',
        binding: bindingKey,
        repo,
        branch,
        repoId: binding?.repoId ?? prior?.repoId ?? null,
        head,
      },
      changedCount: changes.size + deletions.length,
    });
  });
}
