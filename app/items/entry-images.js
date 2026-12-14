import {base64Bytes} from '../storage/base64.js';
// Image order lives in portable Markdown. Removed/cropped originals stay as assets.
export const imageMarker = '<!-- inntake:images -->';
export const isProviderPreview = path => /^https:\/\/i\.ytimg\.com\/vi\/[A-Za-z0-9_-]{11}\/hqdefault\.jpg$/.test(path);

// A direct preview may still display when the local thumbnail cache misses.
// Prefer a readable image for band detection and editing. Some networks only
// allow an opaque display, so preserve that as a last resort.
export function setDirectPreview(image, url, current) {
  if (!isProviderPreview(url)) return;
  image.referrerPolicy = 'no-referrer';
  image.crossOrigin = 'anonymous';
  const retry = event => {
    if (!current()) return;
    event.stopImmediatePropagation();
    image.removeAttribute('crossorigin');
    image.src = url;
  };
  image.addEventListener('error',retry,{capture:true,once:true});
  image.addEventListener('load',() => image.removeEventListener('error',retry,true),{once:true});
  image.src = url;
}

export async function previewPixels(image) {
  const {naturalWidth:width, naturalHeight:height} = image;
  if (!width || !height || width*height > 40_000_000) throw Error('This preview is unavailable.');
  const canvas = image.ownerDocument.createElement('canvas');
  try {
    canvas.width = width;
    canvas.height = height;
    canvas.getContext('2d').drawImage(image,0,0);
    const blob = await new Promise(resolve => canvas.toBlob(resolve,'image/png'));
    if (!blob || blob.size > 12*1024*1024) throw Error('This preview could not be copied.');
    return blob;
  } finally { canvas.width = canvas.height = 1; }
}
const imagePattern = /!\[([^\]\r\n]{0,200})\]\(([^\s)]{1,1000})\)/g;
export function safeImagePath(value) {
  let path = String(value || '').replace(/^\.\.\//, '').replace(/^\/files\//, '');
  try { path=decodeURIComponent(path); } catch { return null; }
  return /^sources\/[a-f0-9-]{36}\/[^/\\<>?#\u0000-\u001f]{1,180}\.(?:png|jpe?g|webp|gif)$/i.test(path) && !path.includes('..') && !path.split('/').at(-1).startsWith('.') ? path : null;
}
export function imageTokens(body) {
  return [...String(body || '').matchAll(imagePattern)].flatMap(match => {
    const path = safeImagePath(match[2]);
    return path ? [{path, title:match[1] || 'Image', start:match.index, end:match.index+match[0].length, markdown:match[0]}] : [];
  });
}
export function entryImages(source, body = source.fullText || '') {
  const images = imageTokens(body);
  if (String(body).includes(imageMarker)) return images;
  const seen = new Set(images.map(image => image.path));
  const legacy = [...(source.images || [])];
  const preview = safeImagePath(source.linkPreview?.image);
  if (!legacy.length && preview) legacy.push({path:preview,title:source.title || 'Link preview'});
  return [...images, ...legacy.filter(image => safeImagePath(image.path) && !seen.has(image.path))];
}
export function imageMarkdown(path, title = 'Image') {
  const safe = safeImagePath(path); if (!safe) throw Error('Choose a saved library image.');
  return `![${String(title).replace(/[\[\]\r\n]/g, ' ').slice(0,120)}](../${safe.split('/').map(part=>encodeURIComponent(part).replace(/[!'()*]/g,char=>'%'+char.charCodeAt(0).toString(16).toUpperCase())).join('/')})`;
}
export function editableImageBody(body, images = []) {
  if (String(body).includes(imageMarker)) return body;
  const seen = new Set(imageTokens(body).map(image => image.path));
  return String(body).trimEnd()+'\n\n'+imageMarker+images.filter(image => !seen.has(image.path)).map(image => '\n\n'+imageMarkdown(image.path,image.title)).join('')+'\n';
}
export function replaceImageToken(body, token, replacement = '') {
  if (body.slice(token.start, token.end) !== token.markdown) throw Error('This image changed while editing. Try again.');
  return body.slice(0, token.start)+replacement+body.slice(token.end);
}
// YouTube's 4:3 thumbnails can contain a 16:9 picture between two black bands.
// Check the decoded preview once, including the inside edge of both bands, so
// true 4:3 videos and custom artwork keep their shape. Never rewrite the asset.
export function fitVideoThumbnail(image) {
  const {naturalWidth: width, naturalHeight: height} = image;
  let padded = false;
  if (width >= 120 && height >= 90 && Math.abs(width / height - 4 / 3) < .01) {
    try {
      const sample = image.ownerDocument.createElement('canvas');
      sample.width = 32;
      sample.height = 24;
      const context = sample.getContext('2d');
      context.drawImage(image, 0, 0, 32, 24);
      const {data} = context.getImageData(0, 0, 32, 24);
      const dark = row => {
        let total = 0;
        for (let i = row * 128; i < (row + 1) * 128; i += 4) {
          if (data[i + 3] < 250) return false;
          total += Math.max(data[i], data[i + 1], data[i + 2]);
        }
        return total / 32 <= 12;
      };
      padded = [0, 1, 2, 21, 22, 23].every(dark) && !dark(3) && !dark(20);
    } catch { /* An opaque image is safe to show at its original ratio. */ }
  }
  image.classList.toggle('youtube-letterbox', padded);
  return padded ? 16 / 9 : width / height;
}

// Reuse the image's existing decode; a single preview should not crop the crop again.
export function followEntryImageAspect(image, frame, videoThumbnail = false) {
  frame.classList.add('entry-natural-preview');
  frame._entryPreviewOwner=image;
  let ratio;
  const update = () => {
    if(frame._entryPreviewOwner!==image)return;
    const width = image.naturalWidth, height = image.naturalHeight;
    if (!(width > 0 && height > 0 && Number.isFinite(width) && Number.isFinite(height))) return;
    const next = videoThumbnail ? fitVideoThumbnail(image) : width / height;
    if (next === ratio) return;
    ratio = next;
    frame.style.setProperty('--entry-preview-ratio', String(next));
  };
  image.addEventListener('load', update);
  if (image.complete) update();
}
// Use the same composition rule on cards and in the full-size viewer.
export function galleryLayout(ratios) {
  if (ratios.length === 1) return 'single';
  return ratios.length && ratios.every(ratio => Number.isFinite(ratio) && ratio > 1.15) ? 'stack' : 'mosaic';
}

export function renderEntryGallery(source, {images = entryImages(source), onOpen, setImage, frame, videoThumbnail} = {}) {
  const gallery = document.createElement('div'); gallery.className = 'entry-gallery';
  const visible = images.slice(0,4), previewFrame = frame || gallery;
  previewFrame._entryPreviewOwner=gallery;
  const clearNatural = () => {
    if(!previewFrame.classList.contains('entry-natural-preview'))return;
    previewFrame.classList.remove('entry-natural-preview');
    previewFrame.style.removeProperty('--entry-preview-ratio');
    previewFrame.style.removeProperty('--entry-stack-gap');
  };
  clearNatural();
  gallery.dataset.count = String(visible.length);
  gallery.dataset.layout = visible.length===1 ? 'single' : 'mosaic';
  const ratios = Array(visible.length).fill(null), buttons = [];
  let composition;
  const compose = () => {
    if(previewFrame._entryPreviewOwner!==gallery)return;
    if(galleryLayout(ratios)!=='stack'){
      if(gallery.dataset.layout==='stack')clearNatural();
      gallery.dataset.layout='mosaic';composition=null;return;
    }
    const next=ratios.join(',');if(next===composition)return;composition=next;
    const height=ratios.reduce((sum,ratio)=>sum+1/ratio,0);
    previewFrame.classList.add('entry-natural-preview');
    previewFrame.style.setProperty('--entry-preview-ratio',String(1/height));
    previewFrame.style.setProperty('--entry-stack-gap',`${(visible.length-1)*3}px`);
    buttons.forEach((button,index)=>button.style.setProperty('--entry-image-ratio',String(ratios[index])));
    gallery.dataset.layout='stack';
  };
  visible.forEach((attachment,index) => {
    const button=document.createElement('button');button.type='button';button.className='entry-gallery-item';button.setAttribute('aria-label',`View image ${index+1} of ${images.length}`);
    buttons.push(button);
    const image=document.createElement('img');image.alt=attachment.title || source.title || 'Saved image';image.loading='lazy';image.decoding='async';image.draggable=false;
    const isThumbnail = videoThumbnail?.(attachment.path);
    if(visible.length===1)followEntryImageAspect(image,previewFrame,isThumbnail);
    else {
      const loaded=()=>{
        const {naturalWidth:width,naturalHeight:height}=image;
        ratios[index]=width>0&&height>0&&Number.isFinite(width)&&Number.isFinite(height)
          ? (isThumbnail ? fitVideoThumbnail(image) : width/height) : null;
        compose();
      };
      image.addEventListener('load',loaded);image.addEventListener('error',()=>{ratios[index]=null;compose();});
      if(image.complete)loaded();
    }
    setImage?.(image,attachment.path);button.append(image);button.addEventListener('click',()=>onOpen?.(index));
    if(index===3 && images.length>4){const count=document.createElement('span');count.className='gallery-more';count.textContent='+'+(images.length-4);button.append(count);}
    gallery.append(button);
  });
  return gallery;
}
// Crop coordinates are normalized to the image; handles never cross or escape it.
export function moveCropRect(rect, handle, dx, dy) {
  const min=.02,clamp=(value,low,high)=>Math.max(low,Math.min(high,value));
  if(handle==='move')return {...rect,x:clamp(rect.x+dx,0,1-rect.width),y:clamp(rect.y+dy,0,1-rect.height)};
  let left=rect.x,top=rect.y,right=rect.x+rect.width,bottom=rect.y+rect.height;
  if(handle.includes('w'))left=clamp(left+dx,0,right-min);
  if(handle.includes('e'))right=clamp(right+dx,left+min,1);
  if(handle.includes('n'))top=clamp(top+dy,0,bottom-min);
  if(handle.includes('s'))bottom=clamp(bottom+dy,top+min,1);
  return {x:left,y:top,width:right-left,height:bottom-top};
}
export function normalizedCrop(rect) {
  const x = Math.max(0, Math.min(.99, Number(rect.x))), y = Math.max(0, Math.min(.99, Number(rect.y)));
  const width = Math.max(.01, Math.min(1-x, Number(rect.width))), height = Math.max(.01, Math.min(1-y, Number(rect.height)));
  if (![x,y,width,height].every(Number.isFinite)) throw Error('Choose a valid crop.');
  return {x,y,width,height};
}
// Use the very same pixel boundaries for the live size and saved canvas.
// Rounding an edge of a tiny image can otherwise start beyond its last pixel.
export function cropPixels(rect, width, height) {
  const crop = normalizedCrop(rect);
  const x = Math.min(width-1, Math.round(crop.x*width));
  const y = Math.min(height-1, Math.round(crop.y*height));
  return {
    x, y,
    width:Math.max(1, Math.min(width-x, Math.round(crop.width*width))),
    height:Math.max(1, Math.min(height-y, Math.round(crop.height*height))),
  };
}
// Legacy captures can be in-memory data URLs; decoding locally avoids CSP/network fetch.
export async function readEditorImageBlob(value, network=globalThis.fetch?.bind(globalThis)) {
  if(typeof value==='string' && value.startsWith('data:')){
    const match=/^data:(image\/(?:png|jpeg|webp|gif));base64,([A-Za-z0-9+/]+=*)$/.exec(value);
    if(!match || value.length>16_800_000)throw Error('Choose a valid saved image up to 12 MiB.');
    const bytes=base64Bytes(match[2]);
    if(!bytes.length || bytes.length>12*1024*1024)throw Error('Choose a valid saved image up to 12 MiB.');
    return new Blob([bytes],{type:match[1]});
  }
  if(!value)throw Error('This image is not available on this device.');
  const response=await network(value);if(!response.ok)throw Error('This image is not available on this device.');
  const length=Number(response.headers.get('Content-Length'));if(length>12*1024*1024)throw Error('Choose an image up to 12 MiB.');
  if(!response.body){const blob=await response.blob();if(blob.size>12*1024*1024)throw Error('Choose an image up to 12 MiB.');return blob;}
  const reader=response.body.getReader(),chunks=[];let total=0;
  try {while(true){const {done,value}=await reader.read();if(done)break;total+=value.byteLength;if(total>12*1024*1024){await reader.cancel();throw Error('Choose an image up to 12 MiB.');}chunks.push(value);}return new Blob(chunks,{type:response.headers.get('Content-Type')?.split(';')[0]||''});}finally{reader.releaseLock();}
}
async function decodeCropImage(blob) {
  if(typeof createImageBitmap==='function')return createImageBitmap(blob);
  const url=URL.createObjectURL(blob),image=new Image();
  try {await new Promise((resolve,reject)=>{image.onload=resolve;image.onerror=()=>reject(Error('Could not decode this image.'));image.src=url;});return {width:image.naturalWidth,height:image.naturalHeight,image,close:()=>URL.revokeObjectURL(url)};}
  catch(error){URL.revokeObjectURL(url);throw error;}
}
export async function validateEditorImageBlob(blob,{decode=decodeCropImage}={}) {
  if(!(blob instanceof Blob)||!['image/png','image/jpeg','image/webp','image/gif'].includes(blob.type)||!blob.size||blob.size>12*1024*1024)throw Error('Choose a valid saved image up to 12 MiB.');
  const bitmap=await decode(blob);
  try {if(!(bitmap.width>0&&bitmap.height>0)||bitmap.width*bitmap.height>40_000_000)throw Error('Image dimensions are too large.');return blob;}
  finally {bitmap.close?.();}
}
export async function cropImageBlob(blob, rect, {decode = decodeCropImage, canvas} = {}) {
  if (!(blob instanceof Blob) || !['image/png','image/jpeg','image/webp','image/gif'].includes(blob.type) || blob.size>12*1024*1024) throw Error('Choose a saved image up to 12 MiB.');
  const bitmap=await decode(blob);let target;
  try {
    if (!(bitmap.width>0 && bitmap.height>0) || bitmap.width*bitmap.height>40_000_000) throw Error('Image dimensions are too large to crop.');
    const {x:sx,y:sy,width:sw,height:sh}=cropPixels(rect,bitmap.width,bitmap.height);
    target=canvas?canvas(sw,sh):Object.assign(document.createElement('canvas'),{width:sw,height:sh});
    target.getContext('2d').drawImage(bitmap.image || bitmap,sx,sy,sw,sh,0,0,sw,sh);
    const result=target.convertToBlob?await target.convertToBlob({type:'image/png'}):await new Promise(resolve=>target.toBlob(resolve,'image/png'));
    if(!result || result.size>12*1024*1024)throw Error('The cropped image is too large. Choose a smaller crop.');
    return result;
  } finally {bitmap.close?.();if(target){target.width=1;target.height=1;}}
}

// A touch release is a clipboard gesture on mobile browsers. Cancel when
// scrolling or pinching, and suppress the synthetic click following a hold.
export function bindImageCopy(element, copy, {hold = true} = {}) {
  let touch = null, suppressUntil = 0;
  element.addEventListener('contextmenu', event => {
    event.preventDefault();
    event.stopPropagation();
    if (touch) return;
    if (event.pointerType === 'touch' && Date.now() < suppressUntil) return;
    copy();
  });
  if (!hold) return;
  element.addEventListener('pointerdown', event => {
    suppressUntil = 0;
    touch = !touch && event.pointerType !== 'mouse' && event.button === 0
      ? {id:event.pointerId, x:event.clientX, y:event.clientY, time:Date.now()} : null;
  });
  element.addEventListener('pointermove', event => {
    if (touch && Math.hypot(event.clientX-touch.x, event.clientY-touch.y) > 8) touch = null;
  });
  element.addEventListener('pointercancel', () => { touch = null; });
  element.addEventListener('pointerup', event => {
    const held = touch?.id === event.pointerId && Date.now() - touch.time >= 480;
    touch = null;
    if (!held) return;
    suppressUntil = Date.now() + 700;
    event.preventDefault();
    event.stopPropagation();
    copy();
  });
  element.addEventListener('click', event => {
    if (event.detail && Date.now() < suppressUntil) {
      event.preventDefault();
      event.stopImmediatePropagation();
    }
  }, true);
}
