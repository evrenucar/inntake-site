import {base64Bytes} from '../storage/base64.js';
import {imageMarker,imageTokens,safeImagePath} from '../items/entry-images.js';
// Public sharing is a strict projection, never a serialization of the private library.
// One authenticated binary object holds the JSON manifest and all referenced raster bytes.
const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', {fatal:true});
const MAGIC = encoder.encode('INTKSHR1');
const HEADER = 24;
export const SHARE_SCHEMA = 'inntake-share-snapshot-v1';
export const SHARE_SCHEMA_V2 = 'inntake-share-snapshot-v2';
// This default is part of the compact URL format. Keep it stable for old links.
export const DEFAULT_SHARE_REPOSITORY = 'inntake-shares';
// Envelope magic and AAD remain v1. Payload v2 is explicit and new readers
// accept both schemas; an old closed-schema reader cannot read a v2 payload.
export const SHARE_LIMITS = Object.freeze({collections:2048, entries:10000, assets:256,
  assetBytes:8*1024*1024, totalAssetBytes:24*1024*1024, manifestBytes:8*1024*1024,
  bundleBytes:32*1024*1024+HEADER+20, bodyChars:100000, imagePixels:40000000, imageDimension:16384});
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SHARE_ID = /^[A-Za-z0-9_-]{22}$/;
const ASSET_ID = /^a(?:0|[1-9][0-9]{0,5})$/;
const FORBIDDEN = new Set(['__proto__','prototype','constructor']);
const fail = () => { throw new Error('Invalid or unavailable shared collection.'); };
const has = (v,k) => Object.hasOwn(v,k);
function object(v) { return v !== null && typeof v === 'object' && !Array.isArray(v) && [Object.prototype,null].includes(Object.getPrototypeOf(v)); }
function exact(v, keys) { if (!object(v) || Object.keys(v).length!==keys.length || keys.some(k=>!has(v,k))) fail(); }
function textValue(v,max,empty=true) {
  if (typeof v!=='string' || v.length>max || (!empty&&!v.trim()) || /[\u0000\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u.test(v)) fail();
  return v;
}
function list(v,max) { if (!Array.isArray(v) || v.length>max) fail(); return v; }
function unique(v) { if (new Set(v).size!==v.length) fail(); return v; }
function bytes(v,max) {
  if (!(v instanceof Uint8Array) || !(v.buffer instanceof ArrayBuffer) || !v.length || v.byteLength>max) fail();
  return v;
}
function cryptoApi() { if (!globalThis.crypto?.subtle || !globalThis.crypto?.getRandomValues) fail(); return globalThis.crypto; }
function validId(id) { if (typeof id!=='string' || !UUID.test(id)) fail(); return id; }
export function validShareId(id) { return typeof id==='string' && SHARE_ID.test(id) && encodeBase64(decodeBase64(id))===id; }
function shareId(id) { if (!validShareId(id)) fail(); return id; }
export function safeShareUrl(value) {
  if (typeof value!=='string' || !value || value.length>4096 || /[\u0000-\u0020\u007f]/.test(value)) return '';
  try { const u=new URL(value); return ['https:','http:'].includes(u.protocol)&&!u.username&&!u.password ? u.href : ''; } catch { return ''; }
}
function encodeBase64(value) {
  let binary=''; for (let i=0;i<value.length;i+=16384) binary+=String.fromCharCode(...value.subarray(i,i+16384));
  return btoa(binary).replaceAll('+','-').replaceAll('/','_').replace(/=+$/,'');
}
function decodeBase64(value) {
  if (typeof value!=='string' || !/^[A-Za-z0-9_-]+$/.test(value) || value.length>64) fail();
  try { return base64Bytes(value.replaceAll('-','+').replaceAll('_','/')+'='.repeat((4-value.length%4)%4)); } catch { fail(); }
}
export function generateShareKey() { return cryptoApi().getRandomValues(new Uint8Array(32)); }
export function generateShareId() { return encodeBase64(cryptoApi().getRandomValues(new Uint8Array(16))); }
export function encodeShareKey(key) { if (bytes(key,32).length!==32) fail(); return encodeBase64(key); }
export function decodeShareKey(value) {
  if (typeof value!=='string' || value.length!==43) fail();
  const key=decodeBase64(value); if (key.length!==32 || encodeBase64(key)!==value) fail(); return key;
}
export function parseShareFragment(fragment) {
  if (typeof fragment!=='string' || !/^#?key=[A-Za-z0-9_-]{43}$/.test(fragment)) fail();
  return decodeShareKey(fragment.replace(/^#?key=/,''));
}
export function validShareBranch(value) {
  return typeof value==='string' && value.length<=128 && /^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(value) &&
    !value.includes('..') && !value.includes('//') && !value.includes('@{') && !value.endsWith('.') &&
    value.split('/').every(part=>part&&!part.startsWith('.')&&!part.endsWith('.lock'));
}
export function validShareRepository(owner,repo) {
  return typeof owner==='string' && /^[a-z\d][a-z\d-]{0,38}$/i.test(owner) &&
    typeof repo==='string' && /^[a-z\d_.-]{1,100}$/i.test(repo) && !['.','..'].includes(repo);
}
export function makeShareUrl(baseUrl,{owner,repo,shareId:id,branch='main'},key) {
  const safe=safeShareUrl(baseUrl); if (!safe || !validShareRepository(owner,repo)) fail();
  if(!validShareBranch(branch))fail();
  // The fragment never goes to the static host. Reading from the end leaves
  // room for nested branch names and keeps the full ID and 256-bit key.
  const parts=['g',owner];
  if(repo!==DEFAULT_SHARE_REPOSITORY || branch!=='main') parts.push(repo);
  if(branch!=='main') parts.push(branch);
  const u=new URL(safe);
  u.search='';
  u.hash=[...parts,shareId(id),encodeShareKey(key)].join('/');
  return u.href;
}

// Magic signatures are checked against the declared type. SVG/HTML and remote media
// never enter a bundle; consumers must only create image Blobs with these types.
export function rasterMime(value,{imageDimension=SHARE_LIMITS.imageDimension,imagePixels=SHARE_LIMITS.imagePixels}={}) {
  const b=bytes(value,SHARE_LIMITS.assetBytes);
  const view=new DataView(b.buffer,b.byteOffset,b.byteLength);
  const dimensions=(w,h)=>{if(!w||!h||w>Math.min(imageDimension,SHARE_LIMITS.imageDimension)||h>Math.min(imageDimension,SHARE_LIMITS.imageDimension)||w*h>Math.min(imagePixels,SHARE_LIMITS.imagePixels))fail();};
  if (b.length>=33 && b[0]===137 && b[1]===80 && b[2]===78 && b[3]===71 && b[4]===13 && b[5]===10 && b[6]===26 && b[7]===10 && view.getUint32(8,false)===13 && String.fromCharCode(...b.subarray(12,16))==='IHDR') {
    dimensions(view.getUint32(16,false),view.getUint32(20,false));return 'image/png';
  }
  if (b.length>=4 && b[0]===255 && b[1]===216 && b[2]===255 && b.at(-2)===255 && b.at(-1)===217) {
    let p=2;
    while(p<b.length-2) {
      if(b[p++]!==255)fail();while(b[p]===255)p++;const marker=b[p++];
      if(marker===1||marker>=208&&marker<=215)continue;
      if(p+2>b.length)fail();const length=view.getUint16(p,false);if(length<2||p+length>b.length)fail();
      if([192,193,194,195,197,198,199,201,202,203,205,206,207].includes(marker)) {if(length<8)fail();dimensions(view.getUint16(p+5,false),view.getUint16(p+3,false));return 'image/jpeg';}
      if(marker===218||marker===217)fail();p+=length;
    }
    fail();
  }
  if (b.length>=13 && ['GIF87a','GIF89a'].includes(String.fromCharCode(...b.subarray(0,6)))) {dimensions(view.getUint16(6,true),view.getUint16(8,true));return 'image/gif';}
  if (b.length>=25 && String.fromCharCode(...b.subarray(0,4))==='RIFF' && String.fromCharCode(...b.subarray(8,12))==='WEBP' && view.getUint32(4,true)+8===b.length) {
    const type=String.fromCharCode(...b.subarray(12,16)),chunk=view.getUint32(16,true);if(chunk>b.length-20)fail();
    const u24=p=>b[p]+b[p+1]*256+b[p+2]*65536;
    if(type==='VP8X'&&chunk===10&&b.length>=30) {dimensions(u24(24)+1,u24(27)+1);return 'image/webp';}
    if(type==='VP8L'&&b[20]===47) {dimensions(1+b[21]+((b[22]&63)<<8),1+(b[22]>>6)+(b[23]<<2)+((b[24]&15)<<10));return 'image/webp';}
    if(type==='VP8 '&&b.length>=30&&b[23]===157&&b[24]===1&&b[25]===42) {dimensions(view.getUint16(26,true)&16383,view.getUint16(28,true)&16383);return 'image/webp';}
  }
  fail();
}


function optionalExact(value, required, optional) {
  if (!object(value) || required.some(key=>!has(value,key)) || Object.keys(value).some(key=>!required.includes(key)&&!optional.includes(key))) fail();
}
function appearanceValue(value) {
  optionalExact(value,['theme','motion'],['motionOverride','colors']);
  if (!['auto','moss','ocean','ember','violet','graphite'].includes(value.theme) || typeof value.motion!=='boolean' || has(value,'motionOverride')&&typeof value.motionOverride!=='boolean') fail();
  const out={theme:value.theme,motion:value.motion,motionOverride:value.motionOverride??false};
  if(has(value,'colors')) { if(!Array.isArray(value.colors)||value.colors.length!==3||value.colors.some(color=>typeof color!=='string'||!/^#[0-9a-f]{6}$/i.test(color)))fail();out.colors=[...value.colors]; }
  return out;
}
function iconValue(value) {
  textValue(value,87,false); if(/[\u0000-\u001f\u007f<>]/.test(value))fail();
  if(/^(?:icon|lucide):/.test(value) ? !/^(?:icon|lucide):[a-z][a-z0-9-]{0,79}$/.test(value) : value.length>32)fail();
  if(FORBIDDEN.has(value.split(':').at(-1)))fail(); return value;
}

// Validate a closed schema before serializing AND after authenticating. Nothing is
// returned from openShare until every entry, reference, length and asset has passed.
export function validateShareSnapshot(value) {
  exact(value,['schema','rootId','collections','entries','assets']);
  const presentation=value.schema===SHARE_SCHEMA_V2;
  if (!presentation && value.schema!==SHARE_SCHEMA) fail(); validId(value.rootId);
  const cols=list(value.collections,SHARE_LIMITS.collections), entries=list(value.entries,SHARE_LIMITS.entries), assets=list(value.assets,SHARE_LIMITS.assets);
  if (!cols.length) fail();
  const colIds=new Set(), names=new Set(), byId=new Map();
  const collections=cols.map(c=>{
    if(presentation) optionalExact(c,['id','name','parentId'],['appearance','icon','playlist']); else exact(c,['id','name','parentId']); validId(c.id); textValue(c.name,200,false);
    if (colIds.has(c.id)||names.has(c.name)||FORBIDDEN.has(c.name)) fail(); colIds.add(c.id); names.add(c.name);
    if (c.parentId!==null) validId(c.parentId);
    const out={id:c.id,name:c.name,parentId:c.parentId};
    if(presentation&&has(c,'appearance'))out.appearance=appearanceValue(c.appearance);
    if(presentation&&has(c,'icon'))out.icon=iconValue(c.icon);
    if(presentation&&has(c,'playlist')) {
      if(c.playlist!==true) fail();
      out.playlist=true;
    }
    byId.set(c.id,out); return out;
  });
  if (!byId.has(value.rootId)||byId.get(value.rootId).parentId!==null || collections.some(c=>c.id!==value.rootId&&(c.parentId===null||!byId.has(c.parentId)))) fail();
  const visited=new Set([value.rootId]);
  for (const c of collections) { const walk=[], current=new Set(); let id=c.id; while (!visited.has(id)) { if (current.has(id)) fail(); current.add(id); walk.push(id); id=byId.get(id)?.parentId; if (!id) fail(); } for (const next of walk) visited.add(next); }
  let total=0; const assetIds=new Set();
  const cleanAssets=assets.map(a=>{
    exact(a,['id','mime','bytes']); if (typeof a.id!=='string'||!ASSET_ID.test(a.id)||assetIds.has(a.id)) fail(); assetIds.add(a.id);
    const data=bytes(a.bytes,SHARE_LIMITS.assetBytes); total+=data.length; if (total>SHARE_LIMITS.totalAssetBytes || rasterMime(data)!==a.mime) fail();
    return {id:a.id,mime:a.mime,bytes:new Uint8Array(data)};
  });
  const entryIds=new Set(), referenced=new Set();
  const cleanEntries=entries.map(e=>{
    if(presentation) optionalExact(e,['id','title','body','url','collections','images','createdAt','category'],['preview']);else exact(e,['id','title','body','url','collections','images','createdAt','category']); validId(e.id); if (entryIds.has(e.id)) fail(); entryIds.add(e.id);
    textValue(e.title,200,false); textValue(e.body,SHARE_LIMITS.bodyChars); textValue(e.createdAt,64,false); textValue(e.category,80);
    if (!Number.isFinite(Date.parse(e.createdAt)) || e.url!==''&&safeShareUrl(e.url)!==e.url) fail();
    const memberships=unique(list(e.collections,SHARE_LIMITS.collections)); if (!memberships.length||memberships.some(id=>!colIds.has(id))) fail();
    const images=unique(list(e.images,SHARE_LIMITS.assets)); if (images.some(id=>!assetIds.has(id))) fail(); for (const id of images) referenced.add(id);
    const out={id:e.id,title:e.title,body:e.body,url:e.url,collections:[...memberships],images:[...images],createdAt:e.createdAt,category:e.category};
    if(presentation&&has(e,'preview')) { exact(e.preview,['title','description','imageId']);textValue(e.preview.title,200);textValue(e.preview.description,600);if(e.preview.imageId!==null&&!images.includes(e.preview.imageId))fail();out.preview={...e.preview}; }
    return out;
  });
  if (referenced.size!==assetIds.size) fail();
  return {schema:value.schema,rootId:value.rootId,collections,entries:cleanEntries,assets:cleanAssets};
}

function canonicalAsset(path,itemId) {
  return typeof path==='string' && path.length<=512 && !/[\\%\u0000-\u0020\u007f?#]/.test(path) &&
    path.startsWith('sources/'+itemId+'/') && path.split('/').every(p=>p&&!p.startsWith('.')&&!FORBIDDEN.has(p)) && /\.(?:png|jpe?g|gif|webp)$/i.test(path);
}
function pathMime(path) { const ext=path.split('.').at(-1).toLowerCase(); return 'image/'+({jpg:'jpeg',jpeg:'jpeg',png:'png',webp:'webp',gif:'gif'}[ext]); }
function imageData(value) {
  if (typeof value!=='string' || value.length>Math.ceil(SHARE_LIMITS.assetBytes/3)*4+40) fail();
  const match=/^data:(image\/(?:png|jpeg|gif|webp));base64,([A-Za-z0-9+/]+={0,2})$/.exec(value); if (!match || match[2].length%4!==0) fail();
  let data; try { data=base64Bytes(match[2]); } catch { fail(); }
  if (rasterMime(data)!==match[1]) fail(); return {bytes:data,mime:match[1]};
}
function safeBody(body,paths) {
  // The reader displays this as text, never HTML. Rewrite source paths even in
  // reference-style Markdown/code, and discard local destinations and HTML tags.
  let result=textValue(body,SHARE_LIMITS.bodyChars);
  result=result.replace(/(?:\.\.\/|\.\/|\/files\/|\/)?sources\/[^\s<>\)\]\"'`]+/g,path=>{
    const id=paths.get(safeImagePath(path)||path.replace(/^(?:\.\.\/|\.\/|\/files\/|\/)/,''));
    return id?'share-asset:'+id:'[attachment omitted]';
  });
  result=result.replace(/<[^>]*>/g,tag=>safeShareUrl(tag.slice(1,-1))?tag:'');
  result=result.replace(/(!?)\[([^\]\n]*)\]\(([^\n]*?)\)/g,(_,image,label,dest)=>{
    const target=dest.trim().replace(/^<|>$/g,'');
    if (image) return /^share-asset:a(?:0|[1-9][0-9]*)$/.test(target)?`![${label}](${target})`:'[image omitted]';
    const url=safeShareUrl(target); return url?`[${label}](${url})`:label;
  });
  result=result.replace(/^(\s*\[[^\]\n]+\]:\s*)(\S+).*$/gm,(_,prefix,dest)=>safeShareUrl(dest)?prefix+safeShareUrl(dest):'');
  // No active schemes or machine-local URLs should remain even in plain text.
  result=result.replace(/(?:javascript|vbscript|data|file|blob):[^\s\)\]<>]*/gi,'[unsafe reference omitted]');
  return result;
}

export async function projectShare(library,rootCollectionId,readAsset,{presentation=false,readPreview,onContentSnapshot}={}) {
  validId(rootCollectionId);
  if (!object(library)||!object(library.settings)||!Array.isArray(library.collections)||!Array.isArray(library.items)) fail();
  const sourceNames=unique(list(library.collections,SHARE_LIMITS.collections).map(n=>textValue(n,200,false)));
  const parents=library.settings.parents, ids=library.settings.collectionIds;
  if (!object(parents)||!object(ids)) fail();
  const byName=new Map(), byId=new Map();
  for (const name of sourceNames) {
    if (FORBIDDEN.has(name)||!has(ids,name)||!has(parents,name)) fail();
    const id=validId(ids[name]); if (byId.has(id)) fail();
    const parent=parents[name]; if (parent!==null && (typeof parent!=='string'||!sourceNames.includes(parent))) fail();
    const c={id,name,parent}; byName.set(name,c); byId.set(id,c);
  }
  // Unknown IDs/historical aliases are rejected rather than guessing membership.
  if (Object.keys(ids).some(name=>!byName.has(name)) || Object.keys(parents).some(name=>!byName.has(name))) fail();
  const root=byId.get(rootCollectionId); if (!root) fail();
  const done=new Set();
  for (const c of byName.values()) { const walk=[], active=new Set(); let name=c.name; while(name!==null&&!done.has(name)) { if(active.has(name)) fail(); active.add(name); walk.push(name); name=byName.get(name).parent; } for(const n of walk) done.add(n); }
  const selected=new Set([root.name]);
  let changed=true; while(changed) { changed=false; for(const c of byName.values()) if(!selected.has(c.name)&&selected.has(c.parent)) { selected.add(c.name); changed=true; } }
  const collections=[...byName.values()].filter(c=>selected.has(c.name)).map(c=>({id:c.id,name:c.name,parentId:c.id===rootCollectionId?null:byName.get(c.parent).id}));
  if(presentation) for(const c of collections) {
    if(library.settings.playlistCollections?.includes(c.name)) c.playlist=true;
    if(library.settings.appearance?.[c.name])c.appearance=appearanceValue(library.settings.appearance[c.name]);
    if(c.id===rootCollectionId) {
      // Preserve the selected root's effective appearance without serializing an
      // unshared ancestor name. Resolve the regular viewer's four auto palettes.
      let ancestor=c.name,seed=c.name,appearance;
      while(ancestor!==null) {seed=ancestor;if(library.settings.appearance?.[ancestor]){appearance=appearanceValue(library.settings.appearance[ancestor]);break;}ancestor=parents[ancestor];}
      c.appearance=appearance||{theme:'auto',motion:true,motionOverride:true};
      if(c.appearance.theme==='auto') {const index=[...seed].reduce((n,ch)=>((n*31+ch.codePointAt(0))>>>0),0)%4;c.appearance={...c.appearance,theme:['moss','ocean','ember','violet'][index]};}
    }
    if(library.settings.icons?.[c.name])c.icon=iconValue(library.settings.icons[c.name]);
  }
  const entries=[],assets=[],seenEntries=new Set(),previewCandidates=[]; let total=0;
  for (const item of library.items) {
    if (!object(item)) fail(); validId(item.id); if(seenEntries.has(item.id)) fail(); seenEntries.add(item.id);
    if (item.trashed===true||item.archived===true) continue;
    const memberships=item.collections??(item.collection?[item.collection]:[]);
    if (!Array.isArray(memberships)||memberships.some(n=>typeof n!=='string'||!byName.has(n))) fail();
    const inside=[...new Set(memberships.filter(n=>selected.has(n)))]; if(!inside.length) continue;
    if(entries.length>=SHARE_LIMITS.entries) fail();
    const images=[],paths=new Map();
    const add=(value)=>{
      const data=bytes(value.bytes,SHARE_LIMITS.assetBytes); if(rasterMime(data)!==value.mime || assets.length>=SHARE_LIMITS.assets) fail();
      total+=data.length; if(total>SHARE_LIMITS.totalAssetBytes) fail();
      const id='a'+assets.length; assets.push({id,mime:value.mime,bytes:new Uint8Array(data)}); images.push(id); return id;
    };
    const body=globalThis.inntakeEntryText?.canonicalBody?globalThis.inntakeEntryText.canonicalBody(item):(item.body??item.note??'');
    const managed=String(body).includes(imageMarker);
    const sourcePaths=item.sourcePaths??[]; if(!Array.isArray(sourcePaths)) fail();
    // Managed Markdown names the visible order. sourcePaths remains a private
    // undo/history inventory and must not export removed or uncropped originals.
    const activeImage=path=>safeImagePath(path)===path && path.startsWith('sources/'+item.id+'/') && !/[\u0000-\u001f\u007f]/.test(path);
    const activePaths=managed?[...new Set(imageTokens(body).map(token=>token.path).filter(activeImage))]:sourcePaths;
    if (!managed && item.image) { const id=add(imageData(item.image)); for(const p of sourcePaths) if(canonicalAsset(p,item.id)&&/\/image\.(png|jpe?g|gif|webp)$/i.test(p)) paths.set(p,id); }
    for (const path of new Set(activePaths)) {
      if((managed?!activeImage(path):!canonicalAsset(path,item.id))||paths.has(path)) continue;
      if (managed && item.image && /^sources\/[0-9a-f-]{36}\/image\.(?:png|jpe?g|gif|webp)$/i.test(path)) {
        const inline=imageData(item.image),primary='sources/'+item.id+'/image.'+(inline.mime==='image/jpeg'?'jpg':inline.mime.split('/')[1]);
        if(path===primary){paths.set(path,add(inline));continue;}
      }
      if(typeof readAsset!=='function') continue;
      const loaded=await readAsset(path,item); if(loaded===null||loaded===undefined) continue;
      const data=loaded instanceof Uint8Array?{bytes:loaded,mime:pathMime(path)}:loaded;
      if(!object(data)||rasterMime(data.bytes)!==pathMime(path)||data.mime!==pathMime(path)) fail();
      paths.set(path,add(data));
    }
    const entry={id:item.id,title:textValue(item.title,200,false),body:safeBody(body,paths),url:safeShareUrl(item.url??''),
      collections:inside.map(n=>byName.get(n).id),images,createdAt:item.createdAt,category:item.category??''};
    if(presentation&&item.linkPreview) entry.preview={title:textValue(item.linkPreview.title||'',200),description:textValue(item.linkPreview.description||'',600),imageId:paths.get(item.linkPreview.image)||null};
    entries.push(entry);
    if(presentation && !managed && !images.length && typeof readPreview==='function')previewCandidates.push({item,entry});
  }
  // Publication identity includes real attachments but excludes optional device-cache
  // derivatives. Capture it before those raster bytes enter the wire projection.
  if(typeof onContentSnapshot==='function') await onContentSnapshot(validateShareSnapshot({schema:presentation?SHARE_SCHEMA_V2:SHARE_SCHEMA,rootId:rootCollectionId,collections,entries,assets}));
  // Required selected attachments have priority. Optional derivatives cannot
  // consume the slots/bytes needed by a later attachment or fail its share.
  if(previewCandidates.length && assets.length<SHARE_LIMITS.assets && total<SHARE_LIMITS.totalAssetBytes) {
    await readPreview.prepare?.(previewCandidates.map(row=>row.item),{maxAssets:SHARE_LIMITS.assets-assets.length,maxBytes:SHARE_LIMITS.totalAssetBytes-total});
    const reused=new Map();
    for(const {item,entry} of previewCandidates) {
      const cached=await readPreview(item); // Lease/cancellation errors propagate.
      if(!cached)continue;
      let data;
      try {
        if(!object(cached)||!(cached.bytes instanceof Uint8Array)||!cached.bytes.length||cached.bytes.length>512*1024||rasterMime(cached.bytes)!==cached.mime)continue;
        data=cached.bytes;
      } catch {continue;}
      if(reused.has(data)){entry.images.push(reused.get(data));continue;}
      if(assets.length>=SHARE_LIMITS.assets||total+data.length>SHARE_LIMITS.totalAssetBytes)continue;
      const id='a'+assets.length;assets.push({id,mime:cached.mime,bytes:new Uint8Array(data)});total+=data.length;entry.images.push(id);reused.set(data,id);
    }
  }
  return validateShareSnapshot({schema:presentation?SHARE_SCHEMA_V2:SHARE_SCHEMA,rootId:rootCollectionId,collections,entries,assets});
}

// JSON.parse alone accepts duplicate keys. This bounded preflight rejects them,
// dangerous object keys, excessive nesting and non-JSON tokens before parsing.
function strictJson(raw) {
  let i=0; const ws=()=>{ while(/[ \t\r\n]/.test(raw[i]??'!')) i++; };
  function string() {
    const start=i++; while(i<raw.length) { const c=raw[i++]; if(c==='"') { try { return JSON.parse(raw.slice(start,i)); } catch { fail(); } } if(c==='\\') i++; }
    fail();
  }
  function value(depth) {
    if(depth>12) fail(); ws(); const c=raw[i];
    if(c==='"') { string(); return; }
    if(c==='{') { i++; ws(); const seen=new Set(); if(raw[i]==='}') {i++;return;} while(i<raw.length) { ws(); if(raw[i]!=='"') fail(); const key=string(); if(seen.has(key)||FORBIDDEN.has(key)) fail(); seen.add(key); ws(); if(raw[i++]!==':') fail(); value(depth+1); ws(); const next=raw[i++]; if(next==='}') return; if(next!==',') fail(); } fail(); }
    if(c==='[') { i++; ws(); if(raw[i]===']') {i++;return;} while(i<raw.length) {value(depth+1);ws();const next=raw[i++];if(next===']')return;if(next!==',')fail();}fail(); }
    const match=/^(?:true|false|null|-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?)/.exec(raw.slice(i)); if(!match) fail(); i+=match[0].length;
  }
  value(0);ws();if(i!==raw.length)fail(); try{return JSON.parse(raw);}catch{fail();}
}
function aad(id) { return encoder.encode(JSON.stringify({schema:SHARE_SCHEMA,shareId:shareId(id),role:'snapshot'})); }
async function importKey(key) { if(typeof key==='string') key=decodeShareKey(key); if(bytes(key,32).length!==32) fail(); return cryptoApi().subtle.importKey('raw',key,{name:'AES-GCM'},false,['encrypt','decrypt']); }
export async function sealShare(snapshot,key,id) {
  const clean=validateShareSnapshot(snapshot);
  const manifest={...clean,assets:clean.assets.map(a=>({id:a.id,mime:a.mime,size:a.bytes.length}))};
  const json=encoder.encode(JSON.stringify(manifest)); if(json.length>SHARE_LIMITS.manifestBytes) fail();
  const length=4+json.length+clean.assets.reduce((n,a)=>n+a.bytes.length,0); if(length+HEADER+16>SHARE_LIMITS.bundleBytes) fail();
  const plain=new Uint8Array(length); new DataView(plain.buffer).setUint32(0,json.length,false); plain.set(json,4); let offset=4+json.length;
  for(const a of clean.assets) {plain.set(a.bytes,offset);offset+=a.bytes.length;}
  const iv=cryptoApi().getRandomValues(new Uint8Array(12));
  const cipher=new Uint8Array(await cryptoApi().subtle.encrypt({name:'AES-GCM',iv,additionalData:aad(id),tagLength:128},await importKey(key),plain));
  const wire=new Uint8Array(HEADER+cipher.length);wire.set(MAGIC);wire.set(iv,8);new DataView(wire.buffer).setUint32(20,cipher.length,false);wire.set(cipher,HEADER);return wire;
}
export async function boundedBytes(response, maximum) {
  if (Number(response.headers.get('content-length')) > maximum) throw Error('This share is too large to open.');
  const reader = response.body?.getReader();
  if (!reader) { const bytes = new Uint8Array(await response.arrayBuffer()); if (bytes.length > maximum) throw Error('This share is too large to open.'); return bytes; }
  const chunks = []; let length = 0;
  try { while (true) { const {value, done} = await reader.read(); if (done) break; length += value.length; if (length > maximum) throw Error('This share is too large to open.'); chunks.push(value); } }
  catch (error) { await reader.cancel(); throw error; }
  const bytes = new Uint8Array(length); let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length; }
  return bytes;
}

export async function openShare(wire,key,id) {
  try {
    bytes(wire,SHARE_LIMITS.bundleBytes); if(wire.length<HEADER+20||!MAGIC.every((v,i)=>wire[i]===v)) fail();
    const length=new DataView(wire.buffer,wire.byteOffset,wire.byteLength).getUint32(20,false); if(length!==wire.length-HEADER) fail();
    const plain=new Uint8Array(await cryptoApi().subtle.decrypt({name:'AES-GCM',iv:wire.slice(8,20),additionalData:aad(id),tagLength:128},await importKey(key),wire.subarray(HEADER)));
    const jsonLength=new DataView(plain.buffer).getUint32(0,false); if(!jsonLength||jsonLength>SHARE_LIMITS.manifestBytes||jsonLength>plain.length-4) fail();
    const manifest=strictJson(decoder.decode(plain.subarray(4,4+jsonLength)));
    exact(manifest,['schema','rootId','collections','entries','assets']); list(manifest.assets,SHARE_LIMITS.assets); let offset=4+jsonLength,total=0;
    const assets=manifest.assets.map(a=>{exact(a,['id','mime','size']);if(!Number.isInteger(a.size)||a.size<1||a.size>SHARE_LIMITS.assetBytes)fail();total+=a.size;if(total>SHARE_LIMITS.totalAssetBytes||a.size>plain.length-offset)fail();const data=plain.slice(offset,offset+a.size);offset+=a.size;return{id:a.id,mime:a.mime,bytes:data};});
    if(offset!==plain.length)fail();return validateShareSnapshot({...manifest,assets});
  } catch { fail(); }
}
