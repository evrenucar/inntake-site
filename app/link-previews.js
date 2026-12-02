import {compactCaptureImage} from './image-tools.js';
import {youtubeVideoId} from './link-metadata.js';
const text=(value,max)=>typeof value==='string'?value.replace(/[\u0000-\u001f\u007f]/g,' ').replace(/\s+/g,' ').trim().slice(0,max):'';
export const previewImagePath=(id,blob,mime)=>`sources/${id}/preview-${blob}.${mime==='image/jpeg'?'jpg':mime.slice(6)}`;
export function validSavedLinkPreview(value,id,url) {
  if (!value || typeof value!=='object' || value.url!==url || !Number.isFinite(Date.parse(value.retrievedAt))) return null;
  const title=text(value.title,200), description=text(value.description,500);
  if (!title && !description) return null;
  const image=typeof value.image==='string' && new RegExp('^sources/'+id+'/preview-[a-f0-9]{40}\\.(?:jpg|png|webp)$').test(value.image)?value.image:null;
  return {url,title,description,retrievedAt:value.retrievedAt,...(image?{image}:{})};
}
function candidate(item) {
  return typeof item?.id==='string' && typeof item.captureHash==='string' && typeof item.url==='string' && /^https?:/.test(item.url) && !item.trashed && !youtubeVideoId(item.url) && !validSavedLinkPreview(item.linkPreview,item.id,item.url);
}
export function createLinkPreviewQueue({fetch:network=globalThis.fetch?.bind(globalThis), applyPreview,
  readState=async()=>null,writeState=async()=>{}, base=new URL('./',import.meta.url),
  compact=compactCaptureImage, online=()=>globalThis.navigator?.onLine!==false, visible=()=>globalThis.document?.hidden!==true,
  now=Date.now,setTimer=setTimeout,clearTimer=clearTimeout,retryMs=3000,timeoutMs=10000}={}) {
  const pending=new Map(),active=new Map(),failures=new Map();
  let disposed=false,wake,saving=Promise.resolve(),csrf,opening;
  const usable=()=>!disposed&&online()&&visible();
  const ready=Promise.resolve().then(readState).then(state=>{
    for (const [url,row] of Object.entries(state?.failures||{}).slice(-200)) {
      if (/^https?:/.test(url)&&url.length<=4096&&Number.isInteger(row.attempts)&&row.attempts>=0&&row.attempts<=3&&Number.isFinite(row.nextAt)&&row.nextAt>now()&&row.nextAt<=now()+86400000) failures.set(url,row);
    }
  }).catch(()=>{});
  function persist() {
    while(failures.size>200)failures.delete(failures.keys().next().value);
    const state={version:1,failures:Object.fromEntries(failures)};
    saving=saving.then(()=>writeState(state)).catch(()=>{});return saving;
  }
  async function sessionToken(signal,refresh=false) {
    if(refresh)csrf=null;
    if(csrf)return csrf;
    if(!opening)opening=(async()=>{
      const response=await network(new URL('/api/auth/session',base),{cache:'no-store',credentials:'same-origin',signal});
      if(!response.ok)throw Error('Preview service unavailable.');
      const result=await response.json();if(typeof result.csrfToken!=='string'||!result.csrfToken)throw Error('Preview service unavailable.');
      return csrf=result.csrfToken;
    })().finally(()=>{opening=null;});
    return opening;
  }
  async function lookup(url,signal) {
    const parsed=new URL(url);
    if (/^(?:(?:www|old|new|m)\.)?reddit\.com$|^redd\.it$/.test(parsed.hostname)) {
      try {
        const endpoint=new URL('https://www.reddit.com/oembed');
        endpoint.searchParams.set('url',parsed.origin+parsed.pathname);endpoint.searchParams.set('format','json');
        const response=await network(endpoint,{mode:'cors',credentials:'omit',redirect:'error',referrerPolicy:'no-referrer',signal});
        if(!response.ok)throw Error('Reddit metadata unavailable.');
        const raw=await response.text();if(raw.length>100000)throw Error('Reddit metadata too large.');
        const data=JSON.parse(raw);let title=text(data.title,200);
        if(!title||/^reddit(?:$|\s*[-:|])/i.test(title)) {
          title=typeof DOMParser==='function'?text(new DOMParser().parseFromString(typeof data.html==='string'?data.html:'','text/html').querySelector('blockquote a')?.textContent,200):'';
        }
        if(title&&!['reddit','comment','view post'].includes(title.toLowerCase()))return {title,description:text(data.description,500)};
      } catch(error) {if(signal.aborted)throw error;} // Reuse public HTML fallback within the same bounded request.
    }

    async function request(refresh=false){
      const token=await sessionToken(signal,refresh);
      return network(new URL('/api/link-preview',base),{method:'POST',credentials:'same-origin',cache:'no-store',signal,
        headers:{'Content-Type':'application/json','X-CSRF-Token':token},body:JSON.stringify({url})});
    }
    let response=await request();
    if(response.status===403){await response.body?.cancel();response=await request(true);}
    if(!response.ok){const error=Error('Website preview unavailable.');error.retryAfter=Number(response.headers.get('Retry-After'));throw error;}
    const raw=await response.text();if(raw.length>1450000)throw Error('Preview response too large.');
    const result=JSON.parse(raw), preview={title:text(result.title,200),description:text(result.description,500)};
    if(!preview.title&&!preview.description)throw Error('Website returned no preview.');
    if(result.thumbnail&&['image/jpeg','image/png','image/webp'].includes(result.thumbnail.mime)&&typeof result.thumbnail.base64==='string'&&result.thumbnail.base64.length<=1400000&&/^[A-Za-z0-9+/]+=*$/.test(result.thumbnail.base64)){
      try {
        const bytes=Uint8Array.from(atob(result.thumbnail.base64),c=>c.charCodeAt(0));
        if(bytes.length>1024*1024)throw Error('Preview image too large.');
        const file=await compact(new Blob([bytes],{type:result.thumbnail.mime}),{minBytes:0,maxEdge:480,quality:.8});
        if(file.size<=512*1024&&['image/jpeg','image/png','image/webp'].includes(file.type))preview.thumbnail={mime:file.type,bytes:new Uint8Array(await file.arrayBuffer())};
      } catch {} // Useful text survives a failed image decode/compact.
    }
    return preview;
  }
  function schedule(){
    clearTimer(wake);wake=undefined;
    if(!usable()||!pending.size||active.size>=2)return;
    const due=[...pending.values()].filter(item=>!active.has(item.url)).map(item=>failures.get(item.url)?.nextAt||now());
    if(!due.length)return;
    wake=setTimer(pump,Math.max(1,Math.min(...due)-now()));wake?.unref?.();
  }
  async function process(url,controller){
    const timer=setTimer(()=>controller.abort(),timeoutMs);
    try {
      const preview=await lookup(url,controller.signal);
      if(!usable()||controller.signal.aborted)return;
      for(const [id,item] of pending){
        if(item.url!==url)continue;
        await applyPreview(item,preview);
        if(pending.get(id)===item)pending.delete(id);
      }
      failures.delete(url);await persist();
    } catch(error){
      if(!usable())return;
      const attempts=Math.min(3,(failures.get(url)?.attempts||0)+1);
      const delay=attempts>=3?86400000:retryMs*2**(attempts-1);
      failures.set(url,{attempts,nextAt:now()+Math.max(delay,Math.min(86400000,(error.retryAfter||0)*1000))});
      if(attempts>=3)for(const[id,item]of pending)if(item.url===url)pending.delete(id);
      await persist();
    } finally {clearTimer(timer);}
  }
  function pump(){
    clearTimer(wake);wake=undefined;if(!usable())return;
    while(active.size<2){
      const item=[...pending.values()].find(item=>!active.has(item.url)&&(failures.get(item.url)?.nextAt||0)<=now());if(!item)break;
      const controller=new AbortController();active.set(item.url,{controller});
      const work=process(item.url,controller);active.get(item.url).work=work;
      void work.finally(()=>{active.delete(item.url);pump();}).catch(()=>{});
    }
    schedule();
  }
  return {
    enqueue(items){let added=0;for(const item of items||[]){
      if(added>=6||pending.size>=24)break;
      if(!candidate(item)||item.url.length>4096||failures.get(item.url)?.attempts>=3&&failures.get(item.url).nextAt>now())continue;
      if(!pending.has(item.id))added++;pending.set(item.id,{id:item.id,url:item.url,title:item.title,titleSource:item.titleSource,revision:item.revision});
    }void ready.then(pump);},
    resume(){void ready.then(pump);},
    pause(){for(const row of active.values())row.controller.abort();},
    async flush(){await ready;pump();while(active.size){await Promise.allSettled([...active.values()].map(row=>row.work));pump();}await saving;},
    dispose(){disposed=true;clearTimer(wake);for(const row of active.values())row.controller.abort();pending.clear();},
    stats:()=>({pending:pending.size,active:active.size,failures:failures.size}),
  };
}
