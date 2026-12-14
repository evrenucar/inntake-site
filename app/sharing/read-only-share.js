import '../items/entry-text.js';
import {loadPublicShare} from './public-share.js';
import {validateShareSnapshot} from './share-bundle.js';
import {imageMarkdown} from '../items/entry-images.js';

// This adapter is intentionally independent of browser-store/viewer-storage.
// A public author is not trusted with any visitor-owned state or capabilities.
export function createReadOnlyAdapter(value, {createUrl = blob => URL.createObjectURL(blob), revokeUrl = url => URL.revokeObjectURL(url)} = {}) {
  const snapshot = validateShareSnapshot(value), names = new Map(snapshot.collections.map(c => [c.id,c.name]));
  const urls = new Map(), paths = new Map(), items = Object.create(null);
  for (const asset of snapshot.assets) urls.set(asset.id, createUrl(new Blob([asset.bytes],{type:asset.mime})));
  const sources = snapshot.entries.map(entry => {
    const memberships = entry.collections.map(id => names.get(id));
    const images = entry.images.map(id => {
      const path = `sources/${entry.id}/${id}.png`; paths.set(path,urls.get(id));
      return {path,title:entry.title};
    });
    const previewImage = entry.preview?.imageId ? images[entry.images.indexOf(entry.preview.imageId)]?.path : null;
    // Translate only this validated entry's packaged assets into its local view.
    // The rich reader renders figures rather than exposing wire-only Markdown.
    const ownImages = new Map(entry.images.map((id,index)=>[id,images[index].path]));
    const body = entry.body.replace(/!\[([^\]\r\n]{0,200})\]\(share-asset:(a(?:0|[1-9][0-9]{0,5}))\)/g,(_,label,id)=>
      ownImages.has(id) ? imageMarkdown(ownImages.get(id),label || entry.title) : '[image omitted]');
    const source = {id:entry.id,title:entry.title,fullText:body,summary:entry.preview?.description || globalThis.inntakeEntryText.bodyText(body).excerpt,
      category:entry.category,collection:memberships[0],collections:memberships,tags:[],url:entry.url,urls:entry.url?[entry.url]:[],
      addedAt:entry.createdAt,updatedAt:entry.createdAt,path:`entries/${entry.id}.md`,sourceType:entry.url?'note':images.length?'image':'note',
      images:images.filter(image=>image.path!==previewImage),attachments:[],relatedIds:[]};
    if (entry.preview) source.linkPreview={title:entry.preview.title,description:entry.preview.description,image:previewImage};
    items[entry.id]={body,category:entry.category,collection:memberships[0],collections:memberships,notes:'',strengths:'',limitations:'',archived:false,trashed:false,core:false,impact:null,revision:entry.id};
    return source;
  });
  const catalog = {sources,items,errors:[],version:snapshot.rootId,libraryId:'public-share:'+snapshot.rootId,
    collectionIds:Object.fromEntries(snapshot.collections.map(c=>[c.name,c.id])),collectionParents:Object.fromEntries(snapshot.collections.map(c=>[c.name,names.get(c.parentId)||null])),
    collectionAppearance:Object.fromEntries(snapshot.collections.filter(c=>c.appearance).map(c=>[c.name,c.appearance])),
    playlistCollections:snapshot.collections.filter(c=>c.playlist).map(c=>c.name),
    collectionIcons:Object.fromEntries(snapshot.collections.filter(c=>c.icon).map(c=>[c.name,c.icon])),
    collectionOrder:snapshot.collections.map(c=>c.name),pinnedCollections:[],sharedRepositories:{},deletedCollections:[],youtubePlaylists:[]};
  let disposed=false;
  return {
    rootName:names.get(snapshot.rootId),
    async fetch(input,init={}) {
      const method=String(init.method || (input instanceof Request?input.method:'GET')).toUpperCase();
      const path=new URL(typeof input==='string'?input:input.url,'https://readonly.invalid').pathname;
      if (!disposed && method==='GET' && path==='/api/catalog') return Response.json(catalog);
      return Response.json({error:'This shared collection is read only.'},{status:method==='GET'?404:405});
    },
    imageUrl:path=>disposed?null:paths.get(path)||null,
    dispose() {
      disposed=true; for(const url of urls.values())revokeUrl(url);urls.clear();paths.clear();
      sources.length=0;for(const id of Object.keys(items))delete items[id];
      for(const asset of snapshot.assets)asset.bytes.fill(0);
    }
  };
}

const ownerControls = '#collection-new,#capture-open,#capture-paste,#capture-form,#edit-form,#collection-dialog,#move-dialog,#share-dialog,#link-playlist-dialog,#reparent-confirm-dialog,#backup-download,#backup-restore,#github-sync-panel,#mac-sync,.collection-menu,.card-actions-menu,.drag-handle,.item-actions';
function limitCapabilities() {
  // Capture before the regular viewer installs handlers. Hidden controls cannot
  // acquire clipboard, file, mutation or owner-connection capabilities even if
  // an event is dispatched synthetically rather than by a normal click.
  document.addEventListener('click',event=>{
    if(event.target.closest(ownerControls) && !event.target.closest('#edit-body,#entry-rich,#entry-rich .entry-inline-image')) {event.preventDefault();event.stopImmediatePropagation();}
  },true);
  for(const type of ['submit','drop','dragstart'])document.addEventListener(type,event=>{event.preventDefault();event.stopImmediatePropagation();},true);
  for(const el of document.querySelectorAll(ownerControls)) {
    if(el.id==='edit-form')continue;
    el.hidden=true;
    if('disabled' in el)el.disabled=true;
  }
  for(const el of document.querySelectorAll('#edit-form input,#edit-form select,#edit-form button'))el.disabled=true;
  document.querySelector('#edit-body').readOnly=true;
  document.querySelector('#search').placeholder='Search this shared collection…';
  document.querySelector('#search').setAttribute('aria-label','Search this shared collection');
  const syncIndicator = document.querySelector('#sync-indicator');
  syncIndicator.hidden = false;
  syncIndicator.disabled = true;
  syncIndicator.textContent = 'Read only';
}

export async function startReadOnlyShare({network=globalThis.fetch?.bind(globalThis)}={}) {
  limitCapabilities();
  const status=document.querySelector('#action-status');
  document.querySelector('#count').textContent='Opening shared collection…';
  let adapter, closed=false;
  const dispose=()=>{closed=true;window.inntakeDisposeReadOnlyViewer?.();adapter?.dispose();adapter=null;};
  window.addEventListener('pagehide',dispose,{once:true});
  window.addEventListener('hashchange',()=>{dispose();location.reload();});
  window.addEventListener('pageshow',event=>{if(event.persisted)location.reload();});
  try {
    const href=location.href, snapshot=await loadPublicShare(href,{network});
    if(location.href!==href || closed) return;
    adapter=createReadOnlyAdapter(snapshot);
    window.inntakeReadOnlyFetch=adapter.fetch;
    window.inntakeReadOnlyRootName=adapter.rootName;
    window.inntakeImageUrl=async path=>adapter?.imageUrl(path)||null;
    window.inntakeLocalMarkdownUrl=()=>null;
    // A new cache key avoids legacy owner-renderer bytes in an HTTP cache.
    await import('../viewer/viewer.js?read-only-share-v2');
    document.title=adapter.rootName+' · Inntake';
  } catch(error) {
    dispose(); document.querySelector('#count').textContent='Shared collection unavailable';
    status.hidden=false;status.textContent=error.message||'This shared collection could not be opened.';
  }
}
if(typeof document!=='undefined' && document.documentElement.hasAttribute('data-readonly-share'))startReadOnlyShare();
