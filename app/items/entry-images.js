// Image order lives in portable Markdown. Removed/cropped originals stay as assets.
export const imageMarker = '<!-- inntake:images -->';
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
// Reuse the image's existing decode; a single preview should not crop the crop again.
export function followEntryImageAspect(image, frame) {
  frame.classList.add('entry-natural-preview');
  frame._entryPreviewOwner=image;
  let ratio;
  const update = () => {
    if(frame._entryPreviewOwner!==image)return;
    const width = image.naturalWidth, height = image.naturalHeight;
    if (!(width > 0 && height > 0 && Number.isFinite(width) && Number.isFinite(height))) return;
    const next = width / height;
    if (next === ratio) return;
    ratio = next;
    frame.style.setProperty('--entry-preview-ratio', String(next));
  };
  image.addEventListener('load', update);
  if (image.complete) update();
}
export function renderEntryGallery(source, {images = entryImages(source), onOpen, setImage, frame} = {}) {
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
    if(!ratios.every(ratio=>Number.isFinite(ratio)&&ratio>1.15)){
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
    if(visible.length===1)followEntryImageAspect(image,previewFrame);
    else {
      const loaded=()=>{const {naturalWidth:width,naturalHeight:height}=image;ratios[index]=width>0&&height>0&&Number.isFinite(width)&&Number.isFinite(height)?width/height:null;compose();};
      image.addEventListener('load',loaded);image.addEventListener('error',()=>{ratios[index]=null;compose();});
      if(image.complete)loaded();
    }
    setImage?.(image,attachment.path);button.append(image);button.addEventListener('click',()=>onOpen?.(index));
    if(index===3 && images.length>4){const count=document.createElement('span');count.className='gallery-more';count.textContent='+'+(images.length-4);button.append(count);}
    gallery.append(button);
  });
  return gallery;
}
export function normalizedCrop(rect) {
  const x = Math.max(0, Math.min(.99, Number(rect.x))), y = Math.max(0, Math.min(.99, Number(rect.y)));
  const width = Math.max(.01, Math.min(1-x, Number(rect.width))), height = Math.max(.01, Math.min(1-y, Number(rect.height)));
  if (![x,y,width,height].every(Number.isFinite)) throw Error('Choose a valid crop.');
  return {x,y,width,height};
}
// Legacy captures can be in-memory data URLs; decoding locally avoids CSP/network fetch.
export async function readEditorImageBlob(value, network=globalThis.fetch?.bind(globalThis)) {
  if(typeof value==='string' && value.startsWith('data:')){
    const match=/^data:(image\/(?:png|jpeg|webp|gif));base64,([A-Za-z0-9+/]+=*)$/.exec(value);
    if(!match || value.length>16_800_000)throw Error('Choose a valid saved image up to 12 MiB.');
    const bytes=Uint8Array.from(atob(match[2]),char=>char.charCodeAt(0));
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
    const crop=normalizedCrop(rect),sx=Math.round(crop.x*bitmap.width),sy=Math.round(crop.y*bitmap.height),sw=Math.max(1,Math.min(bitmap.width-sx,Math.round(crop.width*bitmap.width))),sh=Math.max(1,Math.min(bitmap.height-sy,Math.round(crop.height*bitmap.height)));
    target=canvas?canvas(sw,sh):Object.assign(document.createElement('canvas'),{width:sw,height:sh});
    target.getContext('2d').drawImage(bitmap.image || bitmap,sx,sy,sw,sh,0,0,sw,sh);
    const result=target.convertToBlob?await target.convertToBlob({type:'image/png'}):await new Promise(resolve=>target.toBlob(resolve,'image/png'));
    if(!result || result.size>12*1024*1024)throw Error('The cropped image is too large. Choose a smaller crop.');
    return result;
  } finally {bitmap.close?.();if(target){target.width=1;target.height=1;}}
}
