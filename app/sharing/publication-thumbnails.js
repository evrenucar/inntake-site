// Owner-only optional derivatives. No catalog, credentials or reader imports.
import {youtubeVideoId} from '../links/link-metadata.js';
import {thumbnailCacheKey} from '../items/remote-thumbnails.js';
import {compactCaptureImage} from '../items/image-tools.js';
import {rasterMime} from './share-bundle.js';

// Allow a normal playlist to publish on a cold device. Keep the aggregate
// download ceiling of the old eight 2 MiB requests, even for large responses.
export const PUBLICATION_PREVIEW_LIMITS=Object.freeze({
  videos:256, downloads:32, concurrency:4, deadlineMs:8000,
  downloadBytes:2*1024*1024, networkBytes:16*1024*1024,
  previewBytes:512*1024, totalBytes:4*1024*1024, imageDimension:2048, imagePixels:4*1024*1024,
});
const types=new Set(['image/jpeg','image/png','image/webp']);
export function youtubePreviewUrl(id) {
  return /^[A-Za-z0-9_-]{11}$/.test(id||'')?`https://i.ytimg.com/vi/${id}/hqdefault.jpg`:null;
}
function validPreview(row,limit=PUBLICATION_PREVIEW_LIMITS.previewBytes) {
  try {return row?.bytes instanceof Uint8Array && row.bytes.length>0 && row.bytes.length<=limit && types.has(row.mime) && rasterMime(row.bytes,PUBLICATION_PREVIEW_LIMITS)===row.mime;}
  catch {return false;}
}
function abortError(){return new DOMException('Publishing was cancelled.','AbortError');}
async function decodePreview(row,signal) {
  const blob=new Blob([row.bytes],{type:row.mime});
  if(typeof globalThis.createImageBitmap==='function') {
    const bitmap=await createImageBitmap(blob);
    try {return bitmap.width>0&&bitmap.height>0&&bitmap.width<=PUBLICATION_PREVIEW_LIMITS.imageDimension&&bitmap.height<=PUBLICATION_PREVIEW_LIMITS.imageDimension&&bitmap.width*bitmap.height<=PUBLICATION_PREVIEW_LIMITS.imagePixels;}
    finally {bitmap.close();}
  }
  if(typeof globalThis.Image!=='function')return false;
  const url=URL.createObjectURL(blob),image=new Image();
  let cancel;
  try {await new Promise((ok,no)=>{cancel=()=>no(abortError());signal?.addEventListener('abort',cancel,{once:true});if(signal?.aborted)return cancel();image.onload=ok;image.onerror=no;image.src=url;});return image.naturalWidth>0&&image.naturalHeight>0&&image.naturalWidth<=PUBLICATION_PREVIEW_LIMITS.imageDimension&&image.naturalHeight<=PUBLICATION_PREVIEW_LIMITS.imageDimension&&image.naturalWidth*image.naturalHeight<=PUBLICATION_PREVIEW_LIMITS.imagePixels;}
  finally {signal?.removeEventListener('abort',cancel);image.src='';URL.revokeObjectURL(url);}
}
// Even a non-cooperative decoder/network must not extend the optional deadline.
function bounded(work,signal) {
  if(signal.aborted)return Promise.resolve(null);
  return new Promise((resolve,reject)=>{
    const done=value=>{signal.removeEventListener('abort',cancel);resolve(value);};
    const cancel=()=>done(null);
    signal.addEventListener('abort',cancel,{once:true});
    Promise.resolve().then(work).then(done,error=>{signal.removeEventListener('abort',cancel);reject(error);});
  });
}
export function createPublicationPreviewSession({readCached,writeCached,network=globalThis.fetch?.bind(globalThis),
  compact=compactCaptureImage,verify=decodePreview,online=()=>globalThis.navigator?.onLine!==false,assertCurrent=async()=>{},signal,
  now=Date.now,deadlineMs=PUBLICATION_PREVIEW_LIMITS.deadlineMs}={}) {
  const limits=PUBLICATION_PREVIEW_LIMITS,memo=new Map(),controller=new AbortController();
  let bytesUsed=0,downloads=0,received=0,timer,disposed=false;
  const cancel=()=>controller.abort();signal?.addEventListener('abort',cancel,{once:true});
  async function check(){if(disposed||signal?.aborted)throw abortError();await assertCurrent();}
  async function optional(work){
    try{return await bounded(work,controller.signal);}
    catch(error){
      if(error?.code==='workspace_owner'||error?.name==='AbortError'&&!controller.signal.aborted)throw error;
      return null;
    }
  }
  async function cached(id){
    const key=await thumbnailCacheKey(youtubePreviewUrl(id));await check();
    const row=await optional(()=>readCached?.(key));await check();
    // Use the canonical key only. Device-specific MQ/SD variants must not make
    // otherwise unchanged automatic shares alternate between devices.
    if(row?.kind==='remote-thumbnail'&&validPreview(row)&&await optional(()=>verify(row,controller.signal))===true){await check();return {bytes:new Uint8Array(row.bytes),mime:row.mime};}
    return null;
  }
  async function download(id) {
    if(!online()||controller.signal.aborted||downloads>=limits.downloads||received>=limits.networkBytes)return null;
    downloads++;const url=youtubePreviewUrl(id);
    const preview=await optional(async()=>{
      const response=await network(url,{mode:'cors',credentials:'omit',redirect:'error',referrerPolicy:'no-referrer',signal:controller.signal});
      const mime=response.headers.get('content-type')?.split(';')[0].trim().toLowerCase();
      if(!response.ok||['opaque','opaqueredirect'].includes(response.type)||!types.has(mime)||Number(response.headers.get('content-length'))>limits.downloadBytes){await response.body?.cancel();return null;}
      const reader=response.body?.getReader();if(!reader)return null;
      const chunks=[];let size=0;
      try {
        while(true){
          const row=await reader.read();
          if(row.done)break;
          size+=row.value.byteLength;
          received+=row.value.byteLength;
          if(controller.signal.aborted||size>limits.downloadBytes||received>limits.networkBytes){
            await reader.cancel();
            return null;
          }
          chunks.push(row.value);
        }
      }
      finally {reader.releaseLock();}
      const original=new Blob(chunks,{type:mime}),bytes=new Uint8Array(await original.arrayBuffer());
      if(!validPreview({bytes,mime},limits.downloadBytes))return null;
      // Preserve bounded canonical bytes; avoid platform-specific re-encodes.
      const output=bytes.length<=limits.previewBytes?original:await compact(original,{minBytes:0,maxEdge:480,quality:.8});
      const result={bytes:new Uint8Array(await output.arrayBuffer()),mime:output.type};
      return validPreview(result)&&await verify(result,controller.signal)===true?result:null;
    });
    await check();
    if(!preview||controller.signal.aborted)return null;
    if(writeCached){
      const key=await thumbnailCacheKey(url);await check();
      if(controller.signal.aborted)return null;
      await optional(()=>writeCached(key,{kind:'remote-thumbnail',...preview,expiresAt:now()+7*24*60*60*1000}));await check();
    }
    return controller.signal.aborted?null:preview;
  }
  function remember(id,row) {
    if(row&&bytesUsed+row.bytes.length<=limits.totalBytes){bytesUsed+=row.bytes.length;memo.set(id,row);}
    else memo.set(id,null);
  }
  const readPreview=async item=>{await check();return memo.get(youtubeVideoId(item.url))||null;};
  readPreview.prepare=async(items,{maxAssets=limits.videos,maxBytes=limits.totalBytes}={})=>{
    await check();
    if(!timer)timer=setTimeout(cancel,Math.min(limits.deadlineMs,Math.max(1,deadlineMs)));
    const ids=[];
    for(const item of items){const id=youtubeVideoId(item.url);if(!id||memo.has(id)||ids.includes(id))continue;if(memo.size+ids.length>=limits.videos)break;ids.push(id);}
    // Cache hits across the selected candidates take priority over new fetches.
    const missing=[];let slots=Math.max(0,maxAssets),remaining=Math.max(0,Math.min(maxBytes,limits.totalBytes-bytesUsed));
    for(const id of ids){
      const row=slots&&remaining&&!controller.signal.aborted?await cached(id):null;
      if(row&&row.bytes.length<=remaining){remember(id,row);remaining-=row.bytes.length;slots--;}
      else {memo.set(id,null);if(!row&&slots&&remaining)missing.push(id);}
    }
    let cursor=0;
    await Promise.all(Array.from({length:limits.concurrency},async()=>{
      while(cursor<missing.length&&slots>0&&remaining>0&&downloads<limits.downloads&&received<limits.networkBytes&&!controller.signal.aborted){
        const id=missing[cursor++];await check();const row=await download(id);await check();
        if(row&&slots>0&&row.bytes.length<=remaining){remember(id,row);remaining-=row.bytes.length;slots--;}
      }
    }));
    await check();
  };
  return {readPreview,dispose(){disposed=true;clearTimeout(timer);cancel();signal?.removeEventListener('abort',cancel);memo.clear();}};
}
