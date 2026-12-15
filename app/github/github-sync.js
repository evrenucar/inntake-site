import {base64Bytes} from '../storage/base64.js';
import {createSyncCheckpoint, decodeWorkspace, decodeWorkspaceAsync, encodeWorkspaceAsync} from './github-codec.js';
import {exclusive, libraryView, mounted, namespace, pruneBlobs, readValue, readValues, sameValue, writeValues} from '../storage/browser-store.js';
import {workspaceAccount, checkTokenAccount} from '../storage/workspace-owner.js';
import {gitBlobId} from '../storage/library-archive.js';
import {createDirectArchiveClient} from './github-direct.js';
import {load, normalizeLibrary, save, collectionTrashRecords} from '../storage/library-schema.js';
import {renameCollectionData} from '../storage/library-mutations.js';
import {entryContent} from '../items/entry-identity.js';
import {mergePublicationSettings} from '../sharing/publication-merge.js';

export const repoPattern = /^[a-z\d][a-z\d-]{0,38}\/[a-z\d_.-]{1,100}$/i;
const oid = /^[a-f\d]{40}$/;
const branchPattern = /^[a-z\d][a-z\d._/-]{0,127}$/i;
const legacyOwnedFields = ['id','title','titleSource','linkPreview','url','createdAt','updatedAt','body','category','impact','core','archived','trashed','collections','image'];
const ownedFields = [...legacyOwnedFields,'sourcePaths','tags','relatedIds','urls','youtubeAuthor'];
const knownSettingsKeys = new Set([
  'version', 'youtubePlaylists', 'youtubeRequests', 'sharedRepositories',
  'parents', 'icons', 'appearance', 'pinned', 'playlistCollections', 'order', 'collectionIds', 'collectionTrash', 'collectionRecovery',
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
const defaultStore = {readValue, readValues, writeValues, pruneBlobs, libraryView, exclusive};
const directClients = new WeakMap();

async function sha256Hex(bytes) {
  const hash = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, '0')).join('');
}

function snapshot(library) {
  const rows = new Map();
  const playlists = new Set(library.settings.playlistCollections || []);
  for (const item of library.items) rows.set('item:' + item.id, item);
  for (const name of library.collections) {
    const {parents, icons, appearance, pinned} = library.settings;
    // Omit false so existing collections retain their pre-playlist fingerprints.
    rows.set('collection:' + name, {name, parent:parents[name] ?? null, icon:icons[name], appearance:appearance[name],
      pinned:pinned.includes(name), ...(playlists.has(name) ? {playlist:true} : {})});
    const cid = library.settings.collectionIds?.[name];
    if (cid) rows.set('collectionId:' + name, {name, id:cid});
  }
  for (const link of library.settings.youtubePlaylists || []) rows.set('youtubeLink:' + JSON.stringify([link.collection, link.id]), link);
  for (const job of library.settings.youtubeRequests || []) rows.set('youtubeRequest:' + job.key, job);
  if (library.settings.collectionRecovery?.pending) throw new Error('Restore the interrupted collection change on its original device before syncing.');
  for (const row of collectionTrashRecords(library.settings)) rows.set('collectionTrash:' + row.recoveryId, row);
  if (library.settings.order.length) rows.set('order', library.settings.order);
  for (const [key, value] of Object.entries(library.settings || {})) {
    if (!knownSettingsKeys.has(key) && !forbiddenSettingsKeys.has(key) && value !== undefined) {
      rows.set('setting:' + key, value);
    }
  }
  return rows;
}
async function fingerprints(rows, checkpoint = createSyncCheckpoint(), legacy = false) {
  const output = Object.create(null);
  for (const [key, value] of rows) {
    const raw = key.startsWith('item:') ? Object.fromEntries((legacy ? legacyOwnedFields : ownedFields).map(field => [field, value[field]])) : value;
    const payload = key.startsWith('item:') && !legacy ? entryContent(raw) : stringify(raw);
    const hash = await crypto.subtle.digest('SHA-256', text.encode(payload));
    output[key] = Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, '0')).join('');
    await checkpoint();
  }
  return output;
}

async function mergeConcurrentEntry(key, left, right) {
  if (!key.startsWith('item:') || !left || !right || left.id !== right.id || key !== 'item:' + left.id) return null;
  const content = value => JSON.parse(entryContent(Object.fromEntries(ownedFields.map(field => [field, value[field]]))));
  const a=content(left),b=content(right);for(const field of ['collections','createdAt']){delete a[field];delete b[field];}
  if(stringify(a)!==stringify(b))return null;
  const iso = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/;
  const dates = [left.createdAt, right.createdAt, left.updatedAt, right.updatedAt];
  if (dates.some(value => typeof value !== 'string' || !iso.test(value) || !Number.isFinite(Date.parse(value)))) return null;
  if(left.collections?.[0]&&right.collections?.[0]&&left.collections[0]!==right.collections[0])return null;
  const primary=left.collections?.[0]||right.collections?.[0];
  const members=[...new Set([...(left.collections||[]),...(right.collections||[])])];
  return {...left, collections: [primary,...members.filter(name=>name!==primary).sort()].filter(Boolean),
    createdAt: new Date(Math.min(Date.parse(left.createdAt), Date.parse(right.createdAt))).toISOString(),
    updatedAt: new Date(Math.max(Date.parse(left.updatedAt), Date.parse(right.updatedAt))).toISOString()};
}

const semanticEntry = row => JSON.parse(entryContent(Object.fromEntries(ownedFields.map(key => [key, row?.[key]]))));
function mergeBody(base, left, right) {
  const lines=value=>String(value??'').replace(/\r\n/g,'\n').split('\n'),original=lines(base);
  const edit=value=>{const next=lines(value);let start=0,end=original.length,last=next.length;while(start<end&&start<last&&original[start]===next[start])start++;while(end>start&&last>start&&original[end-1]===next[last-1]){end--;last--;}return{start,end,insert:next.slice(start,last)};};
  const a=edit(left),b=edit(right);
  if(a.start===b.start&&a.end===b.end)return stringify(a.insert)===stringify(b.insert)?left:null;
  if(!(a.end<=b.start||b.end<=a.start)||a.start===b.start)return null;
  for(const change of [a,b].sort((x,y)=>y.start-x.start))original.splice(change.start,change.end-change.start,...change.insert);
  return original.join('\n');
}
function mergeMemberships(base,left,right) {
  const all=[...new Set([...base,...left,...right])],result=all.filter(name=>left.includes(name)===right.includes(name)?left.includes(name):left.includes(name)===base.includes(name)?right.includes(name):left.includes(name));
  const l=left[0],r=right[0],prior=base[0];
  if(l!==prior&&r!==prior&&l!==r&&result.includes(l)&&result.includes(r))return null;
  const primary=l!==prior&&result.includes(l)?l:r!==prior&&result.includes(r)?r:result.includes(prior)?prior:result[0];
  return [primary,...result.filter(name=>name!==primary).sort()].filter(Boolean);
}
function mergeEntryFields(base,left,right,legacy=false) {
  const result={...left}, conflicts=[],values=[base,left,right].map(semanticEntry);
  for(const field of ownedFields.filter(field=>!['id','updatedAt'].includes(field))){
    const [b,l,r]=values.map(value=>value[field]);let value;
    if(stringify(l)===stringify(r))value=left[field]??right[field];
    else if(legacy&&!legacyOwnedFields.includes(field)){conflicts.push(field);continue;}
    else if(stringify(r)===stringify(b))value=left[field];
    else if(stringify(l)===stringify(b))value=right[field];
    else if(field==='collections')value=mergeMemberships(b||[],l||[],r||[]);
    else if(field==='body')value=mergeBody(b,l,r);
    else {conflicts.push(field);continue;}
    if(value===null&&['collections','body'].includes(field)){conflicts.push(field);continue;}
    if(value===undefined)delete result[field];else result[field]=value;
  }
  result.updatedAt=[left.updatedAt,right.updatedAt].filter(value=>Number.isFinite(Date.parse(value))).sort((a,b)=>Date.parse(b)-Date.parse(a))[0]||left.updatedAt;
  if(left.canonical||right.canonical)result.canonical=true;
  return {item:result,conflicts};
}
function canKeepBoth(item){return item&&!item.image&&!item.sourcePaths?.length&&!item.linkPreview?.image&&!/(?:!\[[^\]]*\]\(|(?:\.\.\/|\/files\/)?sources\/)/.test(item.body||'');}
function conflictDetails(key,left,right,fields){const summary=item=>item?{title:item.title||'',text:String(item.body||''),updatedAt:item.updatedAt||''}:null;return{key,kind:key.startsWith('item:')?'entry':'setting',fields,mine:summary(left),github:summary(right),canKeepBoth:key.startsWith('item:')&&canKeepBoth(left)&&canKeepBoth(right)};}

// Folder and Drive keep the last acknowledged collections.json by destination.
// Decode only when concurrent collection edits need a three-way merge. The
// merge still verifies each row against its previous fingerprint.
export function cachedCollectionBase(files) {
  let rows;
  return key => {
    if (!key.startsWith('collection:') || !files?.has('collections.json')) return null;
    if (!rows) {
      try {
        const settings = new Map([['collections.json', files.get('collections.json')]]);
        rows = snapshot(normalizeLibrary(decodeWorkspace(settings)));
      } catch {
        // An unreadable baseline cannot justify choosing either side.
        rows = new Map();
      }
    }
    return rows.get(key);
  };
}

export function cachedSyncBase(cached, prior, readBlob, checkpoint=createSyncCheckpoint(), imageCache=new Map()) {
  const pending=new Map();
  async function bytes(path){
    const id=cached?.files?.[path]||cached?.paths?.[path];if(!oid.test(id||''))return null;
    const value=await readBlob(id);if(!(value instanceof Uint8Array)||await gitBlobId(value)!==id)return null;
    return value;
  }
  return key=>{
    if(!oid.test(prior?.head||'')||!cached?.files)return null;
    if(cached.syncHead&&cached.syncHead!==prior.head||cached.syncBinding&&cached.syncBinding!==prior.binding)return null;
    if(!pending.has(key))pending.set(key,(async()=>{
      const files=new Map(),settings=await bytes('collections.json');if(settings)files.set('collections.json',settings);
      if(key.startsWith('item:')){
        const path='entries/'+key.slice(5)+'.md',entry=await bytes(path);if(!entry)return null;files.set(path,entry);
        let decoded=await decodeWorkspaceAsync(files,{checkpoint,imageCache});let item=decoded.items[0];
        const primary=!item.url&&item.sourcePaths?.find(path=>path.startsWith('sources/'+item.id+'/image.')&&/\.(?:png|jpe?g|gif|webp)$/.test(path));
        if(primary){const image=await bytes(primary);if(!image)return null;files.set(primary,image);decoded=await decodeWorkspaceAsync(files,{checkpoint,imageCache});}
        return normalizeLibrary(decoded).items[0];
      }
      if(!settings)return null;
      return snapshot(normalizeLibrary(await decodeWorkspaceAsync(files,{checkpoint}))).get(key);
    })());
    return pending.get(key);
  };
}
async function alignCollectionRenames(local, remote, base, resolutions) {
  const leftIds = local.settings.collectionIds || {}, rightIds = remote.settings.collectionIds || {};
  const byId = values => new Map(Object.entries(values).map(([name, id]) => [id, name]));
  const l = byId(leftIds), r = byId(rightIds), renames = [], conflicts = [];
  const baseNames = Object.keys(base).filter(key => key.startsWith('collectionId:')).map(key => key.slice(13));
  for (const [id, leftName] of l) {
    const rightName = r.get(id);
    if (!rightName || leftName === rightName) continue;
    let previous;
    for (const name of baseNames) {
      const key = 'collectionId:' + name;
      if ((await fingerprints(new Map([[key, {name, id}]])))[key] === base[key]) { previous = name; break; }
    }
    const key = 'collectionRename:' + id;
    const hashes = await fingerprints(new Map([['left', {name: leftName, id}], ['right', {name: rightName, id}]]));
    const pair = hashes.left + '/' + hashes.right;
    const decision = resolutions[key];
    const chosen = previous === leftName ? rightName : previous === rightName ? leftName :
      decision?.pair === pair && ['local', 'remote'].includes(decision.side) ? (decision.side === 'local' ? leftName : rightName) : null;
    if (!chosen || !previous) { conflicts.push({key, pair, label: 'Collection renamed differently · ' + leftName + ' / ' + rightName}); continue; }
    renames.push({id, previous, chosen, leftName, rightName});
  }
  if (conflicts.length || !renames.length) return {local, remote, base, conflicts};
  const copy = value => JSON.parse(JSON.stringify(value));
  const aligned = [copy(local), copy(remote)];
  try {
    for (const row of renames) for (const [index, name] of [row.leftName, row.rightName].entries()) {
      if (name !== row.chosen) renameCollectionData(aligned[index], name, row.chosen);
    }
    const reverted = aligned.map(copy);
    for (const row of renames) for (const library of reverted) if (row.chosen !== row.previous) renameCollectionData(library, row.chosen, row.previous);
    const [ah, bh, ar, br] = await Promise.all([...aligned, ...reverted].map(value => fingerprints(snapshot(value))));
    const mapName = value => renames.find(row => row.previous === value)?.chosen || value;
    const mapKey = key => {
      for (const prefix of ['collection:', 'collectionId:']) if (key.startsWith(prefix)) return prefix + mapName(key.slice(prefix.length));
      if (key.startsWith('youtubeLink:')) { const parts = JSON.parse(key.slice(12)); parts[0] = mapName(parts[0]); return 'youtubeLink:' + JSON.stringify(parts); }
      return key;
    };
    const alignedBase = Object.create(null);
    for (const [key, hash] of Object.entries(base)) {
      const mapped = mapKey(key);
      alignedBase[mapped] = ar[key] === hash ? ah[mapped] : br[key] === hash ? bh[mapped] : hash;
    }
    return {local: aligned[0], remote: aligned[1], base: alignedBase, conflicts: []};
  } catch {
    return {local, remote, base, conflicts: renames.map(row => ({key: 'collectionRename:' + row.id, pair: row.leftName + '/' + row.rightName,
      label: 'Collection rename conflicts with another collection. Sync and review its name.'}))};
  }
}

export async function mergeLibraries(local, remote, base = {}, resolutions = {}, {baseRow, baseLibrary, includeHashes = true} = {}) {
  const aligned = await alignCollectionRenames(local, remote, base, resolutions);
  if (aligned.conflicts.length) return {conflicts: aligned.conflicts};
  ({local, remote, base} = aligned);
  const left = snapshot(local), right = snapshot(remote);
  const [localHashes, remoteHashes] = await Promise.all([fingerprints(left), fingerprints(right)]);
  const rows = new Map(), conflicts = [];
  const baselineRows=baseLibrary?snapshot(baseLibrary):null;
  const provenBase=async key=>{
    const value=baselineRows?.get(key)??await baseRow?.(key);if(!value||!base[key])return null;
    const row=new Map([[key,value]]),hash=(await fingerprints(row))[key];if(hash===base[key])return{value,legacy:false};
    if((await fingerprints(row,createSyncCheckpoint(),true))[key]===base[key])return{value,legacy:true};
    return null;
  };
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
      } else if (decision?.pair===pair&&decision.side==='both'&&key.startsWith('item:')&&canKeepBoth(left.get(key))&&canKeepBoth(right.get(key))) {
        picked=left.get(key);let id;do{id=crypto.randomUUID();}while(left.has('item:'+id)||right.has('item:'+id)||rows.has('item:'+id));
        rows.set('item:'+id,{...right.get(key),id,canonical:true,relatedIds:[...new Set([...(right.get(key).relatedIds||[]),right.get(key).id])]});
      } else {
        const lrow=left.get(key),rrow=right.get(key),baseline=await provenBase(key);let fields=[];
        if(baseline&&lrow&&rrow&&key.startsWith('item:')){const merged=mergeEntryFields(baseline.value,lrow,rrow,baseline.legacy);if(!merged.conflicts.length)picked=merged.item;else fields=merged.conflicts;}
        else if(baseline&&lrow&&rrow&&key.startsWith('collection:')){
          const value={...lrow};for(const field of new Set([...Object.keys(lrow),...Object.keys(rrow)])){if(stringify(lrow[field])===stringify(rrow[field]))continue;if(stringify(lrow[field])===stringify(baseline.value[field]))value[field]=rrow[field];else if(stringify(rrow[field])!==stringify(baseline.value[field]))fields.push(field);}if(!fields.length)picked=value;
        }
        if(!picked&&key==='setting:publications')picked=mergePublicationSettings(baseline?.value,lrow,rrow,{hasBase:!!baseline});
        if(!picked&&prior===undefined)picked=await mergeConcurrentEntry(key,lrow,rrow);
        if (!picked) conflicts.push({key, pair, label:lrow?.title || rrow?.title || key.replace(/^collection:/, ''),...conflictDetails(key,lrow,rrow,fields)});
      }
    }
    if (picked !== undefined) rows.set(key, picked);
  }
  if (conflicts.length) return {conflicts};
  // A legacy collection without a stable UUID cannot be guessed from its new
  // label. Never let a stale membership/parent silently recreate a removed name.
  for (const key of Object.keys(base).filter(key => key.startsWith('collection:') && !rows.has(key))) {
    const name = key.slice(11);
    const referenced = Object.hasOwn(remote.settings.sharedRepositories || {}, name) || [...rows.entries()].some(([kind, row]) => kind.startsWith('item:') ? row.collections?.includes(name) :
      kind.startsWith('collection:') ? row.parent === name : kind.startsWith('youtubeLink:') || kind.startsWith('youtubeRequest:') ? row.collection === name : kind.startsWith('sharedRepository:') && row.name === name);
    if (referenced) conflicts.push({key, pair: (localHashes[key] ?? '-') + '/' + (remoteHashes[key] ?? '-'), label: 'Collection renamed or removed · ' + name + '. Review its saved references.'});
  }
  if (conflicts.length) return {conflicts};
  const items = [], collections = [], playlistCollections = [], youtubePlaylists = [], youtubeRequests = [], collectionTrash = [];
  const parents = Object.create(null), icons = Object.create(null), appearance = Object.create(null), pinned = [], collectionIds = Object.create(null), extraSettings = Object.create(null);
  for (const [key, row] of rows) {
    if (key.startsWith('item:')) {
      const old = left.get(key), unchanged = localHashes[key] === remoteHashes[key] || row === old;
      items.push({...row, revision:unchanged && old ? old.revision : crypto.randomUUID(), captureHash:row.captureHash ?? old?.captureHash});
    } else if (key.startsWith('collectionTrash:')) collectionTrash.push(row);
    else if (key.startsWith('youtubeLink:')) youtubePlaylists.push(row);
    else if (key.startsWith('youtubeRequest:')) youtubeRequests.push(row);
    else if (key.startsWith('collection:')) {
      collections.push(row.name);
      parents[row.name] = row.parent;
      if (row.icon) icons[row.name] = row.icon;
      if (row.appearance) appearance[row.name] = row.appearance;
      if (row.pinned) pinned.push(row.name);
      if (row.playlist) playlistCollections.push(row.name);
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
  const library = normalizeLibrary({version:1, collections, items, settings:{...extraSettings, collectionTrash, youtubePlaylists, youtubeRequests, sharedRepositories: remote.settings.sharedRepositories, parents, icons, appearance, pinned, playlistCollections, order:rows.get('order') || [], collectionIds}});
  return includeHashes ? {library, hashes:await fingerprints(snapshot(library))} : {library};
}

export function github(repo, token, network = fetch, beforeWrite) {
  if (!repoPattern.test(repo) || repo.split('/').some(part => ['.','..'].includes(part))) throw new Error('Enter a repository as owner/name.');
  if (!token.trim()) throw new Error('Enter a GitHub token for this repository.');
  const endpoint = 'https://api.github.com/repos/' + repo;
  const request = async (path, method = 'GET', body) => {
    if (method !== 'GET') await beforeWrite?.(path);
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
      bytes = base64Bytes(blob.content.replace(/\s/g, ''));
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

export async function syncWorkspace({repo, branch, token, report, resolutions, automatic = false, forceCheck = false}) {
  repo = repo.trim().toLowerCase();
  if (mounted !== null && repo !== mounted.toLowerCase()) throw new Error('This shared library belongs to a different repository.');
  let accountCheck;
  const api = github(repo, token, fetch, path => accountCheck.beforeWrite(path.includes('/git/refs')));
  const identity = async () => {
    const response = await fetch('https://api.github.com/user', {headers: {Authorization:'Bearer ' + token.trim()},
      credentials:'omit', cache:'no-store', redirect:'error', referrerPolicy:'no-referrer', signal:AbortSignal.timeout(20000)});
    if (!response.ok) throw Error('Could not verify the GitHub account for this token.');
    const user = await response.json();
    checkTokenAccount(user.id);
    return {connected:true, githubUser:user};
  };
  const info = await api.verify();
  if (!Number.isSafeInteger(info.owner?.id)) throw Error('Could not verify the GitHub repository owner.');
  accountCheck = await workspaceAccount(identity, {ownerId: mounted === null ? info.owner.id : undefined, allowAdoption: !automatic});
  const binding = repo + '#' + branch;
  return navigator.locks.request('inntake-github:' + namespace, async () => {
    const prior = await readValue('state', 'sync');
    if (prior && prior.binding !== binding) throw new Error('This library is connected to ' + prior.binding + '. Open another library separately.');
    const dirty = await readValue('state', 'syncDirty');
    const cached = await readValue('state','assets');
    if (automatic && !forceCheck && cached?.files && prior && dirty === false && Date.now() - (prior.checked || 0) < 12000) return {unchanged:true};
    const ref = await api.request('/git/ref/heads/' + encodedBranch(branch));
    if (cached?.files && prior && dirty === false && prior.head === sha(ref.object?.sha)) {
      await writeValues('state', [['sync', {...prior, checked:Date.now()}]]);
      return {unchanged:true};
    }
    await accountCheck();
    report('Reading private library…');
    const cacheBlob = (id, bytes) => writeValues('blobs', [[id, bytes]]);
    const remote = await readWorkspace(api, branch, id => readValue('blobs', id), cacheBlob, report, ref);
    if (prior && prior.head !== remote.head) {
      const comparison = await api.request('/compare/' + sha(prior.head) + '...' + remote.head + '?per_page=1');
      if (!['ahead', 'identical'].includes(comparison.status) || comparison.merge_base_commit?.sha !== prior.head) {
        throw new Error('GitHub branch history was replaced. Your local library is intact. Restore the previous branch history before syncing.');
      }
    }
    const checkpoint = createSyncCheckpoint(), imageCache = new Map();
    const decodedRemote = await decodeWorkspaceAsync(remote.files, {checkpoint, imageCache, blobShas: remote.paths});
    const remoteLibrary = normalizeLibrary(decodedRemote);
    const {view, imports} = await exclusive(async () => ({
      view:await libraryView(), imports:(await readValue('state','assets'))?.pending || {}
    }));
    const local = load(view);
    const merged = await mergeLibraries(local, remoteLibrary, prior?.hashes, resolutions, {baseRow:cachedSyncBase(cached,prior,id=>readValue('blobs',id),checkpoint,imageCache), includeHashes: false});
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
    const original = imported.size ? await decodeWorkspaceAsync(base, {checkpoint, imageCache, blobShas: remote.paths}) : decodedRemote;
    const changes = new Map([...imported,...await encodeWorkspaceAsync(merged.library, base, {original, checkpoint})]);
    report(changes.size ? 'Saving changes to GitHub…' : 'Updating this device…');
    const head = await publish(api, branch, remote, changes, cacheBlob);
    for (const [path, bytes] of changes) remote.files.set(path, bytes);
    return finalizeSyncCommit({
      store: defaultStore, accountCheck,
      remoteFiles: remote.files,
      remotePaths: remote.paths,
      mergedLibrary: merged.library,
      local,
      view,
      imports,
      stateBase: {binding, repo, branch, repoId:info.id, head},
      changedCount: changes.size,
      decodedRemote: changes.size ? null : decodedRemote, checkpoint, imageCache,
    });
  });
}

async function finalizeSyncCommit({store, accountCheck, remoteFiles, remotePaths, mergedLibrary, local, view, imports, stateBase, changedCount,
  decodedRemote, checkpoint = createSyncCheckpoint(), imageCache = new Map()}) {
  // Adopt the exact canonical representation so a retry starts from the same
  // data, including new attachment paths and normalized Markdown metadata.
  const canonical = normalizeLibrary(decodedRemote || await decodeWorkspaceAsync(remoteFiles, {checkpoint, imageCache, blobShas: remotePaths}));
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
      const rebase = await mergeLibraries(latest, canonical, await fingerprints(snapshot(local)), {}, {baseLibrary:local});
      if (rebase.conflicts) return {retry: true};
      data = rebase.library;
      pending = stringify(rebase.hashes) !== stringify(hashes);
    }
    // Sync bookkeeping must not manufacture a new local edit. Compare the full
    // normalized representation, including canonical metadata and all settings.
    const content = ({revision, settingsRevision, ...value}) => value;
    const present = view.hasSnapshot ? view.hasSnapshot() : view.getItem() !== null;
    const libraryChanged = !present || !sameValue(content(latest), content(data));
    if (libraryChanged) save(view, data, true);
    const current = await store.readValue('state', 'assets') || {};
    const remaining = Object.fromEntries(Object.entries(current.pending || {}).filter(([path, id]) => imports[path] !== id));
    const originals = Object.fromEntries([...remotePaths].filter(([path]) => !sourcePath(path)));
    if (current.files?.['INDEX.md']) originals['INDEX.md'] = current.files['INDEX.md'];
    for (const [path, id] of Object.entries(current.paths || {})) {
      if (!sourcePath(path) || Object.hasOwn(remaining, path)) paths[path] = id;
    }
    for (const [path, id] of Object.entries(remaining)) if (!sourcePath(path)) originals[path] = id;
    const sourcePaths = index => Object.fromEntries(Object.entries({...index.paths, ...index.pending}).filter(([path]) => sourcePath(path)));
    const assetsChanged = !sameValue(sourcePaths(current), sourcePaths({paths, pending: remaining}));
    const assets = {head: assetsChanged || !current.head ? crypto.randomUUID() : current.head, syncHead:stateBase.head, syncBinding:stateBase.binding, files: originals, paths, pending: remaining};
    await accountCheck?.();
    await view.flush([['sync', state], ['syncDirty', pending || Object.keys(remaining).length > 0], ['assets', assets]], true, {assetsChanged});
    if (!pending && !Object.keys(remaining).length && typeof store.pruneBlobs === 'function') {
      const keep = new Set([...Object.values(originals), ...Object.values(paths), ...Object.values(remaining)]);
      const upload = await store.readValue('state', 'directUpload').catch(() => null);
      if (upload?.blobs) for (const id of Object.keys(upload.blobs)) keep.add(id);
      await store.pruneBlobs(keep).catch(() => {});
    }
    return {changed: changedCount, items: data.items.length, timestamp, pending, libraryChanged, assetsChanged, localChanged: libraryChanged || assetsChanged};
  });
}

async function encodeServiceChanges(changes, direct = false) {
  const encoded = [];
  for (const [path, bytes] of changes) {
    if (!dataPath(path) || !(bytes instanceof Uint8Array)) throw new Error('Refused an invalid library file.');
    const digest = await sha256Hex(bytes);
    if (direct) { encoded.push({path, bytes, sha256: digest}); continue; }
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

function buildKnownBlobs(cached, limit = 48000) {
  const candidate = {...cached?.files, ...cached?.paths};
  const known = {};
  let size = 2;
  for (const [path, hash] of Object.entries(candidate)) {
    if (!dataPath(path) || typeof hash !== 'string' || !oid.test(hash)) continue;
    const delta = path.length + hash.length + 6;
    if (size + delta > limit) break;
    known[path] = hash;
    size += delta;
  }
  return known;
}

export async function syncWorkspaceViaService({client, binding, report, resolutions, automatic = false, forceCheck = false, allowAdoption = false, onMetadataPreview, store = defaultStore} = {}) {
  if ((store === defaultStore || client?.requiresWorkspaceLease) && !client?.workspaceLease)
    throw Error('Could not verify the owner of this device library.');
  const repo = String(binding?.repoFullName || '').trim().toLowerCase();
  const branch = String(binding?.branch || '').trim();
  const validBindingShape = repoPattern.test(repo) && !repo.split('/').some(part => ['.', '..'].includes(part)) &&
    branchPattern.test(branch) && !branch.includes('..') && !branch.endsWith('.') &&
    branch.split('/').every(part => part && !part.startsWith('.') && !part.endsWith('.lock')) &&
    (mounted === null || repo === mounted.toLowerCase());
  const bindingKey = repo + '#' + branch;
  const directKey = JSON.stringify([binding?.ownerId, binding?.bindingId, binding?.repoId, binding?.repoFullName, binding?.branch]);
  const withLock = store.syncLock || (fn => (globalThis.navigator?.locks ? globalThis.navigator.locks.request('inntake-github:' + namespace, fn) : fn()));

  if (automatic && validBindingShape) {
    const [prior, dirty, cached] = await Promise.all([
      store.readValue('state', 'sync'),
      store.readValue('state', 'syncDirty'),
      store.readValue('state', 'assets'),
    ]);
    const cleanPrior = Boolean(cached?.files && prior && prior.binding === bindingKey &&
      (!prior.repoId || !binding?.repoId || prior.repoId === binding.repoId) && dirty === false);
    if (!forceCheck && cleanPrior && Date.now() - (prior.checked || 0) < 12000) {
      return {unchanged: true};
    }
    if (cleanPrior && prior.head && oid.test(prior.head)) {
      const cachedDirect = client ? directClients.get(client) : null;
      const fastAdapter = cachedDirect && cachedDirect.key === directKey && cachedDirect.store === store && cachedDirect.adapter.hasValidToken?.()
        ? cachedDirect.adapter
        : typeof client?.hasValidToken === 'function' && client.hasValidToken()
          ? client
          : null;
      const canCheckLocalOwner = !client?.workspaceLease || typeof client.workspaceGeneration === 'function';
      if (fastAdapter && canCheckLocalOwner) {
        const checkLocalOwner = async () => {
          if (!client?.workspaceLease) return true;
          const [owner, restored] = await Promise.all([
            store.readValue('state', 'workspace-owner-v1'),
            store.readValue('state', 'workspace-restored-v1'),
          ]);
          return Number.isSafeInteger(owner?.ownerId) && owner.ownerId > 0 &&
            (binding?.ownerId === undefined || owner.ownerId === binding.ownerId) &&
            owner.restoreId === restored;
        };
        const startGen = client?.workspaceGeneration?.();
        const startEpoch = client?.credentialEpoch;
        if (await checkLocalOwner()) {
          const fastResult = await withLock(async () => {
            const [p, d, c] = await Promise.all([
              store.readValue('state', 'sync'),
              store.readValue('state', 'syncDirty'),
              store.readValue('state', 'assets'),
            ]);
            if (!c?.files || !p || p.binding !== bindingKey || (p.repoId && binding?.repoId && p.repoId !== binding.repoId) || d !== false || !p.head || !oid.test(p.head)) return null;
            if (!forceCheck && Date.now() - (p.checked || 0) < 12000) return {unchanged: true};
            if (client?.workspaceGeneration?.() !== startGen || client?.credentialEpoch !== startEpoch || !await checkLocalOwner()) return null;
            if (!fastAdapter.hasValidToken?.()) return null;
            fastAdapter.setReport?.(report);
            const probe = await fastAdapter.pullArchive({ifHeadNot: p.head, headOnly: true});
            if (!probe?.unchanged) return null;
            if (client?.workspaceGeneration?.() !== startGen || client?.credentialEpoch !== startEpoch || !await checkLocalOwner()) return null;
            await store.writeValues('state', [['sync', {...p, checked: Date.now()}]]);
            return {unchanged: true};
          });
          if (fastResult?.unchanged) return fastResult;
        }
      }
    }
  }

  const accountCheck = await client?.workspaceLease?.({ownerId: binding?.ownerId, allowAdoption});
  if (accountCheck && await client.getTransport() !== 'github-direct') throw Error('Verified direct GitHub sync is required for this device library.');
  const direct = await client?.getTransport?.() === 'github-direct';
  const previewCredentialClient = client;
  function requirePublicationDirect(library) {
    if (!direct && library.settings?.publications !== undefined) {
      throw Object.assign(Error('Sharing settings are saved on this device. Direct GitHub sync must be available before they can sync.'), {code: 'publication_direct_required', retryable: true});
    }
  }
  if (!direct) {
    // Never put owner share keys/control records into a legacy broker archive.
    const local = await store.exclusive(async () => load(await store.libraryView()));
    requirePublicationDirect(local);
  }
  if (direct) {
    let cached = directClients.get(client);
    if (!cached || cached.key !== directKey || cached.store !== store) {
      cached?.adapter.clearCredential();
      cached = {key: directKey, store, adapter: createDirectArchiveClient({broker: client, binding, store, report})};
      directClients.set(client, cached);
    }
    cached.adapter.setReport(report);
    client = cached.adapter;
  }
  if (!client || typeof client.pullArchive !== 'function' || typeof client.pushArchive !== 'function') {
    throw new Error('GitHub access service client is unavailable.');
  }
  if (!repoPattern.test(repo) || repo.split('/').some(part => ['.', '..'].includes(part))) {
    throw new Error('Bound repository name is invalid.');
  }
  encodedBranch(branch);
  if (mounted !== null && repo !== mounted.toLowerCase()) {
    throw new Error('This shared library belongs to a different repository.');
  }

  let previewActive = false, previewInvalidated = false, previewHead = null, previewTree = null;
  const previewGeneration = typeof previewCredentialClient.workspaceGeneration === 'function' ? previewCredentialClient.workspaceGeneration() : undefined;
  const bindingIdentity = () => JSON.stringify([binding?.ownerId, binding?.bindingId, binding?.repoId, String(binding?.repoFullName || '').toLowerCase(), binding?.branch]);
  const previewBindingIdentity = bindingIdentity();
  const previewScopeCurrent = () => {
    if (typeof globalThis.location?.href !== 'string') return true;
    const mount = new URL(globalThis.location.href).searchParams.get('library');
    return (mount === null ? 'personal' : 'mount:' + mount.toLowerCase()) === namespace;
  };
  const previewCurrent = () => !previewInvalidated && typeof previewCredentialClient.workspaceGeneration === 'function' && previewCredentialClient.workspaceGeneration() === previewGeneration && bindingIdentity() === previewBindingIdentity && previewScopeCurrent();
  const previewEvent = async event => {
    if (typeof onMetadataPreview !== 'function') return;
    try { if (event.type === 'ready' && !previewCurrent()) return; await onMetadataPreview({...event, scope: namespace, binding: bindingKey, generation: previewGeneration}); } catch {}
  };
  const forgetPreview = () => { previewActive = false; previewHead = null; previewTree = null; return previewEvent({type: 'clear'}); };
  const unsubscribePreview = typeof onMetadataPreview === 'function' ? previewCredentialClient.onCredentialsChanged?.(() => { previewInvalidated = true; return forgetPreview(); }) : null;
  try {
  const result = await withLock(async () => {
    await accountCheck?.();
    const prior = await store.readValue('state', 'sync');
    if (prior && prior.binding !== bindingKey) {
      throw new Error('This library is connected to ' + prior.binding + '. Disconnect or open another library separately.');
    }
    if (prior?.repoId && binding?.repoId && prior.repoId !== binding.repoId) {
      throw new Error('Bound repository identity changed. Disconnect before binding a different repository.');
    }
    let previewEligible = direct && !prior && typeof onMetadataPreview === 'function' && typeof previewCredentialClient.workspaceGeneration === 'function' &&
      await store.exclusive(async () => (await store.libraryView()).getItem() === null);
    if (previewEligible) await forgetPreview();
    const dirty = await store.readValue('state', 'syncDirty');
    const cached = await store.readValue('state', 'assets');
    if (automatic && !forceCheck && cached?.files && prior && dirty === false && Date.now() - (prior.checked || 0) < 12000) {
      return {unchanged: true};
    }

    report?.('Reading private library…');
    const ifHeadNot = cached?.files && prior && dirty === false && prior.head && oid.test(prior.head) ? prior.head : undefined;
    const pageLimit = direct ? 64 : 25;
    // The HTTP broker bounds its JSON body; the direct adapter is in-process
    // and can receive the complete cache index without redownloading images.
    let pulled = await client.pullArchive({ifHeadNot, knownBlobs: buildKnownBlobs(cached, direct ? Infinity : 48000), limit: pageLimit});
    if (pulled.unchanged) {
      await store.writeValues('state', [['sync', {...prior, checked: Date.now()}]]);
      return {unchanged: true};
    }
    if (pulled.head !== null && pulled.head !== undefined) sha(pulled.head);
    if (pulled.tree !== null && pulled.tree !== undefined) sha(pulled.tree);

    const checkpoint = createSyncCheckpoint(), imageCache = new Map();
    // IndexedDB clones binary buffers. Retain each attempted read for this sync,
    // including misses, instead of rereading the whole library for every page.
    const cachedBlobs = new Map();
    const readBlob = async id => {
      if (!cachedBlobs.has(id)) cachedBlobs.set(id, await store.readValue('blobs', id) || null);
      return cachedBlobs.get(id);
    };
    // Keep the staged snapshot across pages. Every returned manifest is still
    // validated on head/tree change, avoiding O(N^2) rescans on subsequent pages.
    let stagedHead = Symbol('uninitialized'), stagedTree = Symbol('uninitialized');
    let stagedPaths = new Map(), stagedFiles = new Map(), missingBySha = new Map(), previewRevision = null;
    const publishMetadataPreview = async payload => {
      if (!previewEligible || previewInvalidated) return;
      if (previewActive && previewHead === payload.head && previewTree === payload.tree) return;
      const metadataPaths = [...stagedPaths].filter(([path]) => path === 'collections.json' || path.startsWith('entries/'));
      const revision = JSON.stringify([payload.head, payload.tree, metadataPaths]);
      if (previewRevision === revision) return;
      if (previewActive) await forgetPreview();
      previewRevision = null;
      if (!metadataPaths.length || metadataPaths.some(([path]) => !stagedFiles.has(path))) return;
      // Decode only the complete, verified metadata set. No source bytes or
      // derived URLs enter this ephemeral, read-only view or the saved catalog.
      const metadata = new Map(metadataPaths.map(([path]) => [path, stagedFiles.get(path)]));
      const library = normalizeLibrary(await decodeWorkspaceAsync(metadata, {checkpoint}));
      const deleted = new Set(collectionTrashRecords(library.settings).flatMap(row => [row.name, ...row.children]));
      const notes = library.items.filter(item => !item.trashed && !item.archived).map(item => ({
        id: item.id, title: item.title, body: item.body,
        collections: item.collections.filter(name => !deleted.has(name)), attachments: item.sourcePaths.length,
      }));
      await store.exclusive(async () => {
        if ((await store.libraryView()).getItem() !== null) {
          previewEligible = false; await forgetPreview(); return;
        }
        // Keep capture/restore writes outside this final ownership boundary.
        // The lease is the last awaited read; original generation, namespace
        // and binding are checked synchronously again at the actual dispatch.
        await accountCheck?.();
        if (!previewCurrent()) return;
        previewActive = true;
        previewRevision = revision;
        previewHead = payload.head;
        previewTree = payload.tree;
        await previewEvent({type: 'ready', head: payload.head, notes,
          collections: library.collections.filter(name => !deleted.has(name)),
          completed: stagedFiles.size, total: stagedPaths.size});
      });
    };
    const hydrateRemote = async pullPayload => {
      const sameManifest = typeof pullPayload.head === 'string' && oid.test(pullPayload.head) &&
        pullPayload.head === stagedHead && pullPayload.tree === stagedTree;
      let paths;
      if (sameManifest) {
        paths = stagedPaths;
      } else {
        paths = new Map();
        for (const [path, blobSha] of Object.entries(pullPayload.blobShas || {})) {
          if (!dataPath(path)) throw new Error('This branch contains files outside the Inntake library.');
          sha(blobSha);
          paths.set(path, blobSha);
        }
        for (const path of stagedFiles.keys()) {
          if (!paths.has(path) || paths.get(path) !== stagedPaths.get(path)) stagedFiles.delete(path);
        }
        stagedPaths = paths;
        stagedHead = pullPayload.head;
        stagedTree = pullPayload.tree;
        missingBySha = new Map();
      }
      for (const rec of pullPayload.files || []) {
        if (!dataPath(rec.path)) throw new Error('This branch contains files outside the Inntake library.');
        let bytes;
        if (rec.bytes instanceof Uint8Array) bytes = rec.bytes;
        else if (rec.encoding === 'utf-8' && typeof rec.content === 'string') bytes = text.encode(rec.content);
        else if (rec.encoding === 'base64' && typeof rec.content === 'string') bytes = base64Bytes(rec.content.replace(/\s/g, ''));
        else throw new Error('Service returned an unreadable file.');
        const preverified = direct && rec.persisted === true && typeof rec.gitSha === 'string' && paths.get(rec.path) === rec.gitSha;
        let gitSha;
        if (preverified) {
          gitSha = rec.gitSha;
        } else {
          if (rec.sha256 && (await sha256Hex(bytes)) !== rec.sha256) throw new Error('File checksum verification failed for ' + rec.path);
          gitSha = await gitBlobId(bytes);
          if (paths.has(rec.path) && paths.get(rec.path) !== gitSha) throw new Error('Git blob verification failed for ' + rec.path);
        }
        if (!(direct && rec.persisted === true)) await store.writeValues('blobs', [[gitSha, bytes]]);
        cachedBlobs.set(gitSha, bytes);
        stagedFiles.set(rec.path, bytes);
        paths.set(rec.path, gitSha);
        const aliases = missingBySha.get(gitSha);
        if (aliases) {
          for (const aliasPath of aliases) stagedFiles.set(aliasPath, bytes);
          missingBySha.delete(gitSha);
        }
      }
      if (!sameManifest) {
        if (typeof store.readValues === 'function') {
          const unknownIds = [];
          for (const [path, blobSha] of paths) {
            if (!stagedFiles.has(path) && !cachedBlobs.has(blobSha)) unknownIds.push(blobSha);
          }
          if (unknownIds.length) {
            const batch = await store.readValues('blobs', unknownIds);
            for (const id of unknownIds) cachedBlobs.set(id, batch.get(id) || null);
          }
        }
        for (const [path, blobSha] of paths) {
          if (stagedFiles.has(path)) continue;
          const cachedBytes = await readBlob(blobSha);
          if (cachedBytes) stagedFiles.set(path, cachedBytes);
          else {
            let set = missingBySha.get(blobSha);
            if (!set) { set = new Set(); missingBySha.set(blobSha, set); }
            set.add(path);
          }
          await checkpoint();
        }
      }
      return stagedFiles.size === paths.size ? {files: stagedFiles, paths} : null;
    };

    let hydrated = await hydrateRemote(pulled);
    await publishMetadataPreview(pulled);
    let rounds = 0, headChanges = 0, fullRetry = false;
    while (!hydrated) {
      if (!pulled.partial && fullRetry) throw new Error('Could not read all library files from sync service.');
      if (!pulled.partial) fullRetry = true;
      const knownBlobs = Object.create(null);
      for (const path of stagedFiles.keys()) knownBlobs[path] = stagedPaths.get(path);
      if (++rounds > Object.keys(pulled.blobShas || {}).length + 3) throw new Error('Could not finish downloading this library. Try again.');
      report?.('Reading private library · ' + Object.keys(knownBlobs).length + '/' + Object.keys(pulled.blobShas || {}).length);
      const next = await client.pullArchive({knownBlobs, limit: pageLimit});
      if (next.unchanged) throw new Error('Sync service returned an incomplete library.');
      if (next.head !== null && next.head !== undefined) sha(next.head);
      if (next.tree !== null && next.tree !== undefined) sha(next.tree);
      if (next.head !== pulled.head && ++headChanges > 2) return {retry: true};
      if (next.partial && next.head === pulled.head && !(next.files || []).length) {
        throw new Error('Sync download stopped before all files arrived. Try again.');
      }
      if (next.head !== pulled.head && previewActive) await forgetPreview();
      pulled = next;
      hydrated = await hydrateRemote(pulled);
      await publishMetadataPreview(pulled);
    }

    const remoteFiles = hydrated.files;
    const remotePaths = hydrated.paths;
    const decodedRemote = remoteFiles.size ? await decodeWorkspaceAsync(remoteFiles, {checkpoint, imageCache, blobShas: remotePaths}) : null;
    const remoteLibrary = remoteFiles.size
      ? normalizeLibrary(decodedRemote)
      : normalizeLibrary({version: 1, collections: [], items: []});

    const {view, imports} = await store.exclusive(async () => ({
      view: await store.libraryView(),
      imports: (await store.readValue('state', 'assets'))?.pending || {},
    }));
    const local = load(view);
    requirePublicationDirect(local);
    requirePublicationDirect(remoteLibrary);
    const merged = await mergeLibraries(local, remoteLibrary, prior?.hashes, resolutions, {baseRow:cachedSyncBase(cached,prior,readBlob,checkpoint,imageCache), includeHashes: false});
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
    const original = imported.size ? await decodeWorkspaceAsync(base, {checkpoint, imageCache, blobShas: remotePaths}) : decodedRemote;
    const changes = new Map([...imported, ...await encodeWorkspaceAsync(merged.library, base, {original, checkpoint})]);
    const mergedItemIds = new Set(merged.library.items.map(item => item.id));
    const deletions = [];
    for (const path of remotePaths.keys()) {
      const match = /^entries\/([0-9a-f-]{36})\.md$/.exec(path);
      if (match && !mergedItemIds.has(match[1])) deletions.push(path);
    }

    let head = pulled.head || null;
    if (changes.size || deletions.length) {
      report?.('Saving changes to GitHub…');
      const encodedChanges = await encodeServiceChanges(changes, direct);
      const pushed = await client.pushArchive({
        expectedHead: head,
        ...(accountCheck ? {accountCheck} : {}),
        changes: encodedChanges,
        deletions,
        message: 'Sync Inntake library',
      });
      head = sha(pushed.head);
      const writtenBlobs = [];
      for (const [path, bytes] of changes) {
        const gitSha = await gitBlobId(bytes);
        writtenBlobs.push([gitSha, bytes]);
        remotePaths.set(path, gitSha);
        remoteFiles.set(path, bytes);
      }
      if (writtenBlobs.length) await store.writeValues('blobs', writtenBlobs);
      for (const path of deletions) {
        remotePaths.delete(path);
        remoteFiles.delete(path);
      }
    } else {
      report?.('Updating this device…');
    }

    return finalizeSyncCommit({
      store, accountCheck,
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
      decodedRemote: changes.size || deletions.length ? null : decodedRemote, checkpoint, imageCache,
    });
  });
  if (previewActive) await previewEvent({type: result?.retry || result?.conflicts ? 'clear' : 'complete'});
  return result;
  } catch (error) {
    const recoverable = error.code === 'github_network' || error.code === 'background_pause' || error.retryAfter || globalThis.navigator?.onLine === false;
    let ownerStillCurrent = false;
    if (previewActive && recoverable) {
      try { await accountCheck?.(); ownerStillCurrent = true; } catch {}
    }
    if (ownerStillCurrent) await previewEvent({type: 'paused'});
    else await forgetPreview();
    throw error;
  } finally { if (typeof unsubscribePreview === 'function') unsubscribePreview(); }
}
