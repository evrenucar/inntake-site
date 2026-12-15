// GitHub Pages serves public static files with browser CORS support. Other
// websites keep using the existing bounded relay rather than a failed probe.
const clean = (value, max) => typeof value === 'string' ? value.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max) : '';
const entities = {amp:'&',lt:'<',gt:'>',quot:'"',apos:"'",nbsp:' ',copy:'©',reg:'®',hellip:'…',ndash:'–',mdash:'—',lsquo:'‘',rsquo:'’',ldquo:'“',rdquo:'”',laquo:'«',raquo:'»'};
const decode = value => value.replace(/&(#x[\da-f]+|#\d+|[a-z]+);/gi, (whole, entity) => {
  if (!entity.startsWith('#')) return entities[entity.toLowerCase()] ?? whole;
  const hex = entity[1].toLowerCase() === 'x', code = parseInt(entity.slice(hex ? 2 : 1), hex ? 16 : 10);
  return code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff) ? String.fromCodePoint(code) : '';
});
export {decode as decodePreviewText};
export function directPublicPageUrl(value) {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && /^[a-z\d][a-z\d-]*\.github\.io$/i.test(url.hostname) &&
      !url.username && !url.password && !url.port ? url : null;
  } catch { return null; }
}
export function publicPageMetadata(html, pageUrl) {
  // Tokenize only the head. No DOM is created, so embedded images, scripts,
  // styles and iframes cannot execute or start external requests while parsing.
  const lower = html.toLowerCase(), fields = new Map(); let at = 0, title = '';
  while (at < html.length) {
    const start = lower.indexOf('<', at); if (start < 0) break;
    if (lower.startsWith('<!--', start)) { const end = lower.indexOf('-->', start + 4); at = end < 0 ? html.length : end + 3; continue; }
    let end = start + 1, quote = '';
    for (; end < html.length; end++) {
      const ch = html[end];
      if (quote) { if (ch === quote) quote = ''; }
      else if (ch === '"' || ch === "'") quote = ch;
      else if (ch === '>') break;
    }
    if (end === html.length) break;
    const tag = html.slice(start + 1, end), name = /^\s*(\/?[a-z\d]+)/i.exec(tag)?.[1]?.toLowerCase(); at = end + 1;
    if (name === '/head' || name === 'body') break;
    if (['script','style','template','noscript'].includes(name)) { const close = lower.indexOf('</' + name, at); at = close < 0 ? html.length : close; continue; }
    if (name === 'title' && !title) { const close = lower.indexOf('</title', at); if (close < 0) break; title = clean(decode(html.slice(at, close)), 200); at = close; }
    if (name !== 'meta') continue;
    const attrs = new Map();
    for (const match of tag.slice(4).matchAll(/([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g)) attrs.set(match[1].toLowerCase(), decode(match[2] ?? match[3] ?? match[4] ?? ''));
    const key = (attrs.get('property') || attrs.get('name') || '').toLowerCase();
    if (!fields.has(key) && attrs.get('content')) fields.set(key, attrs.get('content'));
  }
  title = clean(fields.get('og:title') || fields.get('twitter:title') || title, 200);
  const description = clean(fields.get('og:description') || fields.get('twitter:description') || fields.get('description'), 500);
  if (/^(?:just a moment|attention required|access denied|forbidden|403 forbidden|404 not found|sign in|log in|login|verify you are human)(?:[.!…\s]*$|[.!…\s]*[|–—-]\s)/i.test(title)) return {};
  const raw = fields.get('og:image:secure_url') || fields.get('og:image') || fields.get('twitter:image');
  return {title, description, ...(raw ? {image: new URL(raw, pageUrl).href} : {})};
}
export async function boundedBytes(response, limit) {
  if (Number(response.headers.get('Content-Length')) > limit) { await response.body?.cancel(); throw Error('Public preview is too large.'); }
  const reader = response.body?.getReader(); if (!reader) throw Error('Public preview has no body.');
  const chunks = []; let size = 0;
  try {
    while (true) { const {value, done} = await reader.read(); if (done) break; size += value.length;
      if (size > limit) throw Error('Public preview is too large.'); chunks.push(value); }
  } finally { await reader.cancel().catch(() => {}); }
  const bytes = new Uint8Array(size); let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length; }
  return bytes;
}
function safeRaster(bytes,mime) {
  const view=new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength);let size;
  if(mime==='image/png'&&bytes.length>=24&&bytes[0]===137&&String.fromCharCode(...bytes.slice(1,8))==='PNG\r\n\x1a\n'&&String.fromCharCode(...bytes.slice(12,16))==='IHDR')size=[view.getUint32(16),view.getUint32(20)];
  if(mime==='image/jpeg'&&bytes[0]===255&&bytes[1]===216){
    for(let at=2;at+8<bytes.length;){
      if(bytes[at++]!==255)break;while(bytes[at]===255)at++;const marker=bytes[at++];if(marker===0xda||marker===0xd9||at+2>bytes.length)break;
      const length=view.getUint16(at);if(length<2||at+length>bytes.length)break;
      if([0xc0,0xc1,0xc2].includes(marker)&&length>=8){size=[view.getUint16(at+5),view.getUint16(at+3)];break;}at+=length;
    }
  }
  if(mime==='image/webp'&&bytes.length>=30&&String.fromCharCode(...bytes.slice(0,4))==='RIFF'&&String.fromCharCode(...bytes.slice(8,12))==='WEBP'){
    const kind=String.fromCharCode(...bytes.slice(12,16)),u24=at=>bytes[at]+(bytes[at+1]<<8)+(bytes[at+2]<<16);
    if(kind==='VP8X')size=[u24(24)+1,u24(27)+1];
    if(kind==='VP8 '&&bytes[23]===0x9d&&bytes[24]===1&&bytes[25]===0x2a)size=[view.getUint16(26,true)&0x3fff,view.getUint16(28,true)&0x3fff];
    if(kind==='VP8L'&&bytes[20]===0x2f)size=[1+((bytes[21]|bytes[22]<<8)&0x3fff),1+((bytes[22]>>6|bytes[23]<<2|bytes[24]<<10)&0x3fff)];
  }
  return !!size&&size.every(value=>value>0&&value<=8192)&&size[0]*size[1]<=16000000;
}
export async function fetchPublicPagePreview(url, {network, signal, compact, language = 'en'}) {
  const page = directPublicPageUrl(url); if (!page) return null;
  const init = {mode:'cors', credentials:'omit', redirect:'error', referrerPolicy:'no-referrer', signal, headers:{'Accept-Language':language}};
  const response = await network(page, init);
  if (!response.ok || !/^text\/html(?:;|$)|^application\/xhtml\+xml(?:;|$)/i.test(response.headers.get('Content-Type') || '')) throw Error('Public page metadata unavailable.');
  const result = publicPageMetadata(new TextDecoder().decode(await boundedBytes(response, 192 * 1024)), page);
  if (!result.title && !result.description) throw Error('Public page has no metadata.');
  if (result.image) {
    const image = directPublicPageUrl(result.image);
    // Cross-host image policies vary; preserve the relay's existing image
    // retrieval quality rather than silently returning text-only metadata.
    if (!image || image.origin !== page.origin) throw Error('Preview image requires the fallback.');
    const response = await network(image, init), mime = (response.headers.get('Content-Type') || '').split(';')[0].trim();
    if (!response.ok || !['image/png','image/jpeg','image/webp'].includes(mime)) throw Error('Public preview image unavailable.');
    const bytes=await boundedBytes(response,1024*1024);
    if(!safeRaster(bytes,mime))throw Error('Public preview image dimensions are invalid.');
    const file = await compact(new Blob([bytes], {type:mime}), {minBytes:0, maxEdge:480, quality:.8});
    if (!['image/png','image/jpeg','image/webp'].includes(file.type) || file.size > 512 * 1024) throw Error('Public preview image unavailable.');
    return {title:result.title, description:result.description, thumbnail:{mime:file.type, bytes:new Uint8Array(await file.arrayBuffer())}};
  }
  return result;
}
