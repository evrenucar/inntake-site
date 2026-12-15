import {base64Bytes} from '../storage/base64.js';
import {compactCaptureImage} from '../items/image-tools.js';
import {youtubeVideoId, preferredVideoTitleLanguage, videoTitleLanguage} from './link-metadata.js';
import {boundedBytes, decodePreviewText, directPublicPageUrl, fetchPublicPagePreview} from '../sharing/public-page-preview.js';
import {getSharedCsrfToken, setSharedCsrfToken} from '../github/github-service-client.js';
import {genericSocialTitle, socialLink} from './social-links.js';
const text=(value,max)=>typeof value==='string'?value.replace(/[\u0000-\u001f\u007f]/g,' ').replace(/\s+/g,' ').trim().slice(0,max):'';
export const previewImagePath=(id,blob,mime)=>`sources/${id}/preview-${blob}.${mime==='image/jpeg'?'jpg':mime.slice(6)}`;
export function validSavedLinkPreview(value,id,url) {
  if (!value || typeof value!=='object' || value.url!==url || !Number.isFinite(Date.parse(value.retrievedAt))) return null;
  const title=text(value.title,200), description=text(value.description,500);
  if (!title && !description) return null;
  const image=typeof value.image==='string' && new RegExp('^sources/'+id+'/preview-[a-f0-9]{40}\\.(?:jpg|png|webp)$').test(value.image)?value.image:null;
  return {url,title,description,retrievedAt:value.retrievedAt,...(image?{image}:{})};
}
export function isPublicPreviewUrl(value, ownHosts = []) {
  if (typeof value !== 'string' || value.length > 4096 || /[\s\u0000-\u001f\u007f\\]/.test(value)) return false;
  let url; try { url = new URL(value); } catch { return false; }
  const host = url.hostname.toLowerCase();
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.port || host.length > 253 ||
      !host.includes('.') || !/^[a-z\d.-]+$/.test(host) || /^[\d.]+$/.test(host) || host.startsWith('.') || host.endsWith('.') ||
      host.split('.').some(label => !/^[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?$/.test(label)) ||
      /\.(?:localhost|local|internal|lan|home|corp|onion|invalid|test)$/.test(host) ||
      host === 'inntake.app' || host.endsWith('.inntake.app') || host.endsWith('.workers.dev') ||
      ownHosts.some(own => own && (host === own || host.endsWith('.' + own)))) return false;
  return true;
}
function canonicalUrlFor(value) {
  const parsed = new URL(value);
  const social = socialLink(parsed);
  if (social) return social.previewUrl;
  parsed.hash = '';
  return parsed.href;
}
const githubReserved = new Set(['about','account','apps','codespaces','collections','contact','customer-stories','enterprise','events','explore','features','gist','issues','login','logout','marketplace','new','notifications','organizations','orgs','pricing','pulls','readme','resources','search','security','sessions','settings','signup','site','solutions','sponsors','team','topics','trending','users','watching']);
function githubRepoTarget(parsed) {
  if (parsed.protocol !== 'https:' || parsed.hostname.toLowerCase() !== 'github.com' || parsed.search) return null;
  const parts = parsed.pathname.replace(/\/+$/, '').split('/').filter(Boolean);
  if (parts.length !== 2) return null;
  const [owner, repo] = parts;
  if (githubReserved.has(owner.toLowerCase()) || !/^[a-z\d][a-z\d-]{0,38}$/i.test(owner) || !/^[a-z\d_.-]{1,100}$/i.test(repo) || ['.', '..'].includes(repo)) return null;
  return {owner, repo: repo.replace(/\.git$/i, '')};
}
function candidate(item) {
  return typeof item?.id==='string' && typeof item.captureHash==='string' && typeof item.url==='string' && /^https?:/.test(item.url) && !item.trashed && !youtubeVideoId(item.url) && !validSavedLinkPreview(item.linkPreview,item.id,item.url);
}
export function createLinkPreviewQueue({fetch:network=globalThis.fetch?.bind(globalThis), applyPreview,
  readState=async()=>null,writeState=async()=>{}, base=new URL('../',import.meta.url),
  getLanguage=preferredVideoTitleLanguage,
  compact=compactCaptureImage, online=()=>globalThis.navigator?.onLine!==false, visible=()=>globalThis.document?.hidden!==true,
  now=Date.now,setTimer=setTimeout,clearTimer=clearTimeout,retryMs=3000,timeoutMs=10000}={}) {
  const pending=new Map(),active=new Map(),failures=new Map(),cache=new Map();
  let disposed=false,wake,saving=Promise.resolve(),csrf,opening,workerDisabled=false,budgetUntil=0;
  const ownHosts = [...new Set([
    (() => { try { return new URL(base).hostname.toLowerCase(); } catch { return ''; } })(),
    typeof globalThis.location?.hostname === 'string' ? globalThis.location.hostname.toLowerCase() : '',
  ].filter(Boolean))];
  const onCapabilities = event => {
    if (event?.detail?.linkPreviews === false) workerDisabled = true;
    else if (event?.detail?.linkPreviews === true) workerDisabled = false;
  };
  globalThis.window?.addEventListener?.('inntake-service-capabilities', onCapabilities);
  const usable=()=>!disposed&&online()&&visible();
  const ready=Promise.resolve().then(readState).then(state=>{
    for (const [url,row] of Object.entries(state?.failures||{}).slice(-200)) {
      if (/^https?:/.test(url)&&url.length<=4096&&Number.isInteger(row.attempts)&&row.attempts>=0&&row.attempts<=3&&Number.isFinite(row.nextAt)&&row.nextAt>now()&&row.nextAt<=now()+86400000) {
        let key = url;
        try { key = canonicalUrlFor(url); } catch {}
        if (!key) continue;
        const prev = failures.get(key);
        if (!prev || row.nextAt > prev.nextAt) failures.set(key, row);
      }
    }
    let bytes=0;
    for (const [key,row] of Object.entries(state?.cache||{}).slice(-32)) {
      if (!/^preview:v1:(?:en|tr|es|de|fr|ja):https?:\/\//.test(key)||key.length>4200||!row||!Number.isFinite(row.expiresAt)||row.expiresAt<=now()||row.expiresAt>now()+86400000) continue;
      const title=text(row.title,200),description=text(row.description,500);
      if(!title&&!description)continue;
      const thumbnail=row.thumbnail;
      if(thumbnail&&(!['image/png','image/jpeg','image/webp'].includes(thumbnail.mime)||typeof thumbnail.base64!=='string'||thumbnail.base64.length>175000||!/^[A-Za-z0-9+/]+=*$/.test(thumbnail.base64)))continue;
      bytes+=thumbnail?.base64.length||0;if(bytes>700000)break;
      cache.set(key,{title,description,expiresAt:row.expiresAt,...(thumbnail?{thumbnail}: {})});
    }
  }).catch(()=>{});
  function persist() {
    while(failures.size>200)failures.delete(failures.keys().next().value);
    for(const[key,row]of cache)if(row.expiresAt<=now())cache.delete(key);
    const state={version:1,failures:Object.fromEntries(failures),cache:Object.fromEntries(cache)};
    saving=saving.then(()=>writeState(state)).catch(()=>{});return saving;
  }
  async function sessionToken(signal,refresh=false) {
    if(refresh){csrf=null;setSharedCsrfToken(null);}
    if(!refresh){
      const shared=csrf||getSharedCsrfToken();
      if(shared)return csrf=shared;
    }
    if(!opening)opening=(async()=>{
      const response=await network(new URL('/api/auth/session',base),{cache:'no-store',credentials:'same-origin',signal});
      if(!response.ok)throw Error('Preview service unavailable.');
      const result=await response.json();if(typeof result.csrfToken!=='string'||!result.csrfToken)throw Error('Preview service unavailable.');
      setSharedCsrfToken(result.csrfToken);
      return csrf=result.csrfToken;
    })().finally(()=>{opening=null;});
    return opening;
  }
  async function lookup(url,signal,language) {
    const parsed=new URL(url);
    try { const result=await fetchPublicPagePreview(url,{network,signal,compact,language});if(result)return {...result,localized:true}; }
    catch(error) {if(signal.aborted)throw error;} // Existing relay remains the bounded fallback.
    const ghRepo=githubRepoTarget(parsed);
    if (ghRepo) {
      try {
        const endpoint=`https://api.github.com/repos/${encodeURIComponent(ghRepo.owner)}/${encodeURIComponent(ghRepo.repo)}`;
        const response=await network(endpoint,{mode:'cors',credentials:'omit',redirect:'error',referrerPolicy:'no-referrer',signal,headers:{Accept:'application/vnd.github+json'}});
        if(response.ok){
          const raw=await response.text();
          if(raw.length<=200000){
            const data=JSON.parse(raw);
            const title=text(data.full_name||`${ghRepo.owner}/${ghRepo.repo}`,200);
            const parts=[text(data.description,420)];
            if(typeof data.language==='string'&&data.language)parts.push(text(data.language,40));
            if(Number.isInteger(data.stargazers_count)&&data.stargazers_count>0)parts.push(`${data.stargazers_count.toLocaleString('en-US')} stars`);
            const description=text(parts.filter(Boolean).join(' · '),500);
            if(title)return {title,description};
          }
        }
      } catch(error) {if(signal.aborted)throw error;} // Fall back to Worker on non-200/network errors.
    }
    if (socialLink(parsed)?.platform === 'reddit') {
      try {
        const endpoint=new URL('https://www.reddit.com/oembed');
        endpoint.searchParams.set('url',parsed.origin+parsed.pathname);endpoint.searchParams.set('format','json');
        const response=await network(endpoint,{mode:'cors',credentials:'omit',redirect:'error',referrerPolicy:'no-referrer',signal});
        if(!response.ok)throw Error('Reddit metadata unavailable.');
        const raw=new TextDecoder().decode(await boundedBytes(response,100000));
        const data=JSON.parse(raw);let title=text(data.title,200);
        if (genericSocialTitle(parsed,title) && typeof data.html === 'string') {
          // Accept just the leading plain-text link. No provider HTML enters a DOM.
          const label = /^\s*<blockquote\b[^<>]*>\s*(?:<p>\s*)?<a\b[^<>]*>([^<>]+)<\/a>/i.exec(data.html);
          title = label ? text(decodePreviewText(label[1]),200) : '';
        }
        if(!genericSocialTitle(parsed,title))return {title,description:text(data.description,500)};
      } catch(error) {if(signal.aborted)throw error;} // Reuse public HTML fallback within the same bounded request.
    }

    if (workerDisabled) {
      throw Object.assign(Error('Link previews are not enabled.'), {status: 503, code: 'link_preview_disabled', permanent: true});
    }
    if (budgetUntil > now()) {
      throw Object.assign(Error('Preview service paused.'), {status: 429, budgetPause: true});
    }

    async function request(refresh=false){
      const token=await sessionToken(signal,refresh);
      return network(new URL('/api/link-preview',base),{method:'POST',credentials:'same-origin',cache:'no-store',signal,
        headers:{'Content-Type':'application/json','X-CSRF-Token':token},body:JSON.stringify({url})});
    }
    let response=await request();
    if(response.status===403){await response.body?.cancel();response=await request(true);}
    if(!response.ok){
      let errData=null;
      try { errData=await response.json(); } catch {}
      const retryAfterHeader=Number(response.headers?.get?.('Retry-After'));
      const retryAfterSec=Number.isFinite(retryAfterHeader)&&retryAfterHeader>0
        ? retryAfterHeader
        : Number.isFinite(errData?.retryAfterSeconds)&&errData.retryAfterSeconds>0
          ? errData.retryAfterSeconds
          : 0;
      const error=Error(errData?.error||'Website preview unavailable.');
      error.status=response.status;
      error.code=errData?.code||'';
      error.retryAfter=retryAfterSec;
      if (response.status===503 && error.code==='link_preview_disabled') {
        workerDisabled=true;
        error.permanent=true;
      } else if (response.status===400 || response.status===422) {
        error.permanent=true;
      } else if (response.status===429) {
        const pauseMs=Math.max(retryMs,Math.min(86400000,(retryAfterSec||60)*1000));
        budgetUntil=Math.max(budgetUntil,now()+pauseMs);
        error.budgetPause=true;
      }
      throw error;
    }
    const raw=await response.text();if(raw.length>1450000)throw Error('Preview response too large.');
    const result=JSON.parse(raw), preview={title:text(result.title,200),description:text(result.description,500),fromWorker:true};
    if(!preview.title&&!preview.description)throw Error('Website returned no preview.');
    if(result.thumbnail&&['image/jpeg','image/png','image/webp'].includes(result.thumbnail.mime)&&typeof result.thumbnail.base64==='string'&&result.thumbnail.base64.length<=1400000&&/^[A-Za-z0-9+/]+=*$/.test(result.thumbnail.base64)){
      try {
        const bytes=base64Bytes(result.thumbnail.base64);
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
    const due=[...pending.values()].filter(item=>!active.has(item.canonicalUrl)).map(item=>Math.max(failures.get(item.canonicalUrl)?.nextAt||now(),budgetUntil));
    if(!due.length)return;
    wake=setTimer(pump,Math.max(1,Math.min(...due)-now()));wake?.unref?.();
  }
  async function process(canonicalUrl,controller){
    const timer=setTimer(()=>controller.abort(),timeoutMs);
    try {
      const language=videoTitleLanguage(getLanguage()),canonical=new URL(canonicalUrl);
      const key='preview:v1:'+language+':'+canonical.href;
      const enKey='preview:v1:en:'+canonical.href;
      const exactRow=cache.get(key);
      const fallbackRow=language!=='en'&&!directPublicPageUrl(canonicalUrl)?cache.get(enKey):null;
      const row=exactRow?.expiresAt>now()?exactRow:fallbackRow?.expiresAt>now()?fallbackRow:null;
      const cached=row;
      const fetched=cached?{title:cached.title,description:cached.description,...(cached.thumbnail?{thumbnail:{mime:cached.thumbnail.mime,bytes:base64Bytes(cached.thumbnail.base64)}}: {})}:await lookup(canonicalUrl,controller.signal,language);
      if(!usable()||controller.signal.aborted)return;
      const preview={title:fetched.title,description:fetched.description,...(fetched.thumbnail?{thumbnail:fetched.thumbnail}: {})};
      if (genericSocialTitle(canonical, preview.title)) {
        cache.delete(key);
        cache.delete(enKey);
        throw Object.assign(Error('No useful public preview.'), {permanent:true});
      }
      if(!cached&&(!preview.thumbnail||preview.thumbnail.bytes.length<=128*1024)&&
        (preview.description||preview.title&&![canonical.href,canonical.hostname].includes(preview.title))){
        let thumbnail;
        if(preview.thumbnail){let binary='';for(let at=0;at<preview.thumbnail.bytes.length;at+=32768)binary+=String.fromCharCode(...preview.thumbnail.bytes.subarray(at,at+32768));thumbnail={mime:preview.thumbnail.mime,base64:btoa(binary)};}
        const cacheKey=fetched.localized?key:enKey;
        cache.delete(cacheKey);cache.set(cacheKey,{title:preview.title,description:preview.description,expiresAt:now()+86400000,...(thumbnail?{thumbnail}: {})});
        while(cache.size>32||[...cache.values()].reduce((sum,value)=>sum+(value.thumbnail?.base64.length||0),0)>700000)cache.delete(cache.keys().next().value);
      }
      for(const [id,item] of pending){
        if(item.canonicalUrl!==canonicalUrl)continue;
        await applyPreview(item,preview);
        if(pending.get(id)===item)pending.delete(id);
      }
      failures.delete(canonicalUrl);await persist();
    } catch(error){
      if(!usable())return;
      if(error.budgetPause)return;
      const attempts=error.permanent?3:Math.min(3,(failures.get(canonicalUrl)?.attempts||0)+1);
      const delay=attempts>=3?86400000:retryMs*2**(attempts-1);
      failures.set(canonicalUrl,{attempts,nextAt:now()+Math.max(delay,Math.min(86400000,(error.retryAfter||0)*1000))});
      if(attempts>=3)for(const[id,item]of pending)if(item.canonicalUrl===canonicalUrl)pending.delete(id);
      await persist();
    } finally {clearTimer(timer);}
  }
  function pump(){
    clearTimer(wake);wake=undefined;if(!usable())return;
    while(active.size<2){
      if(budgetUntil>now())break;
      const item=[...pending.values()].find(item=>!active.has(item.canonicalUrl)&&(failures.get(item.canonicalUrl)?.nextAt||0)<=now());if(!item)break;
      const controller=new AbortController();active.set(item.canonicalUrl,{controller});
      const work=process(item.canonicalUrl,controller);active.get(item.canonicalUrl).work=work;
      void work.finally(()=>{active.delete(item.canonicalUrl);pump();}).catch(()=>{});
    }
    schedule();
  }
  return {
    enqueue(items){let added=0;for(const item of items||[]){
      if(added>=6||pending.size>=24)break;
      if(!candidate(item)||!isPublicPreviewUrl(item.url,ownHosts))continue;
      const canonicalUrl=canonicalUrlFor(item.url);
      if (!canonicalUrl) continue;
      if(failures.get(canonicalUrl)?.attempts>=3&&failures.get(canonicalUrl).nextAt>now())continue;
      if(!pending.has(item.id))added++;pending.set(item.id,{id:item.id,url:item.url,canonicalUrl,title:item.title,titleSource:item.titleSource,revision:item.revision});
    }void ready.then(pump);},
    resume(){void ready.then(pump);},
    pause(){for(const row of active.values())row.controller.abort();},
    async flush(){await ready;pump();while(active.size){await Promise.allSettled([...active.values()].map(row=>row.work));pump();}await saving;},
    dispose(){disposed=true;globalThis.window?.removeEventListener?.('inntake-service-capabilities',onCapabilities);clearTimer(wake);for(const row of active.values())row.controller.abort();pending.clear();},
    stats:()=>({pending:pending.size,active:active.size,failures:failures.size,workerDisabled,budgetUntil}),
  };
}
