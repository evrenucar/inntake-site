import {base64Bytes} from './base64.js';
import {makeArchive} from './library-archive.js';
import {checkPath, maxBytes, writeZip} from './backup-zip.js';
import {imageMarker, imageTokens, safeImagePath} from '../items/entry-images.js';
import {rasterMime, safeShareUrl} from '../sharing/share-bundle.js';

const encoder = new TextEncoder();
const imageFile = /\.(png|jpe?g|gif|webp)$/i;

// Start with an empty archive. Reusing the full archive's file map would
// include the original collections.json, old entries and unused attachments.
export function collectionSnapshot(library, index, selection, expectedIds, allActive = false) {
  const {collections, settings} = library;
  if (!Array.isArray(selection) || (!selection.length && !allActive)) throw Error('Choose a collection to export.');
  const known = new Set(collections), selected = new Set();
  for (const entry of selection) {
    if (!known.has(entry?.name) || selected.has(entry.name) ||
        (settings.collectionIds?.[entry.name] || null) !== entry.id) {
      throw Error('A collection changed. Reopen Export and choose it again.');
    }
    selected.add(entry.name);
  }
  if (allActive && selected.size !== known.size) throw Error('Your collections changed. Reopen Export to check them.');
  const names = [...selected];
  const pick = map => Object.fromEntries(names.filter(name => Object.hasOwn(map || {}, name)).map(name => [name, map[name]]));
  const inside = name => selected.has(name);
  const subset = {
    version: 1, collections: names,
    settings: {
      parents: Object.fromEntries(names.map(name => [name, inside(settings.parents[name]) ? settings.parents[name] : null])),
      collectionIds: pick(settings.collectionIds),
      icons: pick(settings.icons), appearance: pick(settings.appearance),
      order: (settings.order || []).filter(inside), pinned: [],
      playlistCollections: (settings.playlistCollections || []).filter(inside),
    },
    items: [],
  };
  const paths = Object.create(null), inlineFiles = new Map();
  for (const record of library.items) {
    if (record.trashed || record.archived) continue;
    const memberships = record.collections.filter(inside);
    if (!memberships.length && !allActive) continue;
    const {id, title, createdAt, updatedAt, url, category, core, impact, tags, urls, relatedIds} = record;
    const body = globalThis.inntakeEntryText?.canonicalBody(record) ?? record.body;
    const tokens = imageTokens(body);
    const managed = body.includes(imageMarker);
    const active = new Set(tokens.map(token => token.path));
    const visible = path => !managed || active.has(path);
    const sourcePaths = new Set();
    const inline = record.image?.match(/^data:image\/(\w+);/);
    const primary = inline && 'sources/' + id + '/image.' + (inline[1] === 'jpeg' ? 'jpg' : inline[1]);
    if (primary && visible(primary)) {
      sourcePaths.add(primary);
      inlineFiles.set(primary, record.image);
    }
    const candidates = new Set([...(record.sourcePaths || []), ...active]);
    for (const path of candidates) {
      if (imageFile.test(path) && !visible(path)) continue;
      if (!path.startsWith('sources/' + id + '/') ||
          !(safeImagePath(path) === path || /^sources\/[a-f0-9-]{36}\/[^/\\\x00-\x1f]+\.pdf$/i.test(path))) {
        throw Error('An attachment in “' + title + '” cannot be exported separately. Use a full backup to keep all files.');
      }
      if (path === primary) continue;
      checkPath(path);
      const blobId = index?.pending?.[path] || index?.paths?.[path];
      if (!blobId) throw Error('Missing file in “' + title + '”. Finish syncing the attachment and try again.');
      sourcePaths.add(path);
      paths[path] = blobId;
    }
    const item = {
      id, title, createdAt, updatedAt, body, url, category, core, impact, tags, urls, relatedIds,
      collection: memberships[0] || '', collections: memberships, sourcePaths: [...sourcePaths],
    };
    // A manually chosen title must stay protected from metadata refresh after restore.
    if (record.titleSource) item.titleSource = record.titleSource;
    if (record.youtubeAuthor) item.youtubeAuthor = record.youtubeAuthor;
    if (primary && sourcePaths.has(primary)) item.image = record.image;
    if (record.linkPreview) {
      item.linkPreview = {...record.linkPreview};
      if (!sourcePaths.has(item.linkPreview.image)) delete item.linkPreview.image;
    }
    subset.items.push(item);
  }
  const ids = new Set(subset.items.map(item => item.id));
  if (!Array.isArray(expectedIds) || ids.size !== expectedIds.length || new Set(expectedIds).size !== ids.size ||
      expectedIds.some(id => !ids.has(id))) {
    throw Error('The items in this selection changed. Reopen Export to check them.');
  }
  for (const item of subset.items) item.relatedIds = (item.relatedIds || []).filter(id => ids.has(id));
  return {data: subset, index: {paths}, inlineFiles};
}

function exportTitle(data) {
  const roots = data.collections.filter(name => !data.settings.parents[name]);
  return roots.length <= 2 ? roots.join(' · ') : roots.length + ' collections';
}

function titleSlug(title) {
  return [...title.normalize('NFC').replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-|-$/g, '')].slice(0, 48).join('') || 'Note';
}
const ordinal = n => String(n+1).padStart(4,'0');
const label = text => String(text).replace(/[\[\]\\\r\n]/g, ' ').replaceAll('<', '&lt;').replaceAll('>', '&gt;');

async function markdownArchive(data, readFile) {
  const output = new Map();
  const links = new Map(data.collections.map(name => [name, []]));
  for (const [i,item] of data.items.entries()) {
    const base = ordinal(i) + '-' + titleSlug(item.title);
    const path = 'Notes/' + base + '.md';
    if (!item.collections.length && !links.has('')) links.set('', []);
    for (const collection of item.collections.length ? item.collections : ['']) {
      links.get(collection).push('- [' + label(item.title) + '](' + path + ')');
    }
    const attachments = new Map();
    for (const [j,name] of item.sourcePaths.entries()) {
      const file = 'Attachments/' + base + '-' + (j+1) + '.' + name.split('.').at(-1).toLowerCase();
      output.set(file, await readFile(name));
      attachments.set(name, '../' + file);
    }
    let body = item.body;
    const used = new Set();
    for (const token of imageTokens(body).reverse()) {
      const target = attachments.get(token.path);
      if (!target) continue;
      body = body.slice(0,token.start) + '![' + label(token.title) + '](' + target + ')' + body.slice(token.end);
      used.add(token.path);
    }
    const lines = [body.replaceAll(imageMarker, '').trim()];
    if (!/^#\s/.test(lines[0])) lines.unshift('# ' + label(item.title));
    if (item.url && !body.includes(item.url)) lines.push('<' + item.url + '>');
    for (const [file, target] of attachments) {
      if (!used.has(file)) lines.push((imageFile.test(file) ? '!' : '') + '[' + label(file.split('/').at(-1)) + '](' + target + ')');
    }
    output.set(path, encoder.encode(lines.join('\n\n') + '\n'));
  }
  const contents = [];
  for (const [collection, rows] of links) {
    if (!collection) {
      contents.push('# Items without a collection', '', ...rows, '');
      continue;
    }
    const path = [collection];
    while (data.settings.parents[path[0]]) {
      if (path.length >= data.collections.length) throw Error('Check the nesting of your collections.');
      path.unshift(data.settings.parents[path[0]]);
    }
    contents.push((path.length === 1 ? '# ' : '## ') + path.map(label).join(' / '), '', ...rows, '');
  }
  output.set('Index.md', encoder.encode(contents.join('\n')));
  return writeZip(output);
}

export async function exportCollection(library, storage, archive, {selection, expectedIds, format, allActive = false}) {
  if (!['zip', 'markdown', 'html', 'png'].includes(format)) throw Error('Choose an export format.');
  if (allActive !== false && (allActive !== true || format !== 'markdown')) throw Error('Choose a collection to export.');
  const {data, index, inlineFiles} = collectionSnapshot(library, archive, selection, expectedIds, allActive);
  if (format === 'zip') return makeArchive(data, storage, index);
  if (format === 'png' && (!data.items.length || data.items.length > 100)) throw Error('For a PNG, choose a collection with 1 to 100 items.');
  // Avoid building an intermediate copy of the complete archive. A contact
  // sheet needs only the first image, and HTML can stop at its size limit.
  let total = 0;
  async function readFile(path) {
    const inline = inlineFiles.get(path);
    const bytes = inline ? base64Bytes(inline.split(',')[1])
      : await storage.getBlob(index.paths[path]);
    if (!bytes) throw Error('A saved file is missing. Finish syncing and try again.');
    total += bytes.byteLength;
    if (format === 'html' && total > 32*1024*1024) throw Error('This page has over 32 MiB of attachments. Choose a ZIP instead.');
    if (format === 'markdown' && total > maxBytes) throw Error('This ZIP is too large. Export fewer collections at a time.');
    return bytes;
  }
  if (format === 'markdown') return markdownArchive(data, readFile);
  return format === 'html' ? offlinePage(data, readFile) : imageOverview(data, readFile);
}

const escape = text => String(text).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
function dataUrl(bytes, mime) {
  let binary = '';
  for (let i=0; i<bytes.length; i+=16384) binary += String.fromCharCode(...bytes.subarray(i,i+16384));
  return 'data:' + mime + ';base64,' + btoa(binary);
}

const pageStyle = [
  '*{box-sizing:border-box}body{background:#f6f5ee;color:#192f27;margin:0;font:16px/1.6 system-ui,sans-serif;overflow-wrap:anywhere}',
  'main{width:min(48rem,100%);margin:auto;padding:3rem clamp(1rem,5vw,3rem)}header{border-top:4px solid;padding:1rem 0 2rem}',
  'small{color:#536958;font-size:.81rem}h1,h2{font-family:Georgia,serif;line-height:1.15;font-weight:500;letter-spacing:-.03em}',
  'h1{font-size:clamp(2.5rem,7vw,4.2rem);margin:.4em 0}h2{font-size:1.85rem;margin:.5rem 0 1rem}',
  'article{padding:1.8rem 0;border-top:1px solid #c5ccbe}p{white-space:pre-wrap;margin:.5rem 0 1rem}a{color:#27624d;text-underline-offset:.2em}',
  'h3,h4{font-size:.87rem;font-weight:650;margin:1.25rem 0 .25rem;color:#43604e;break-after:avoid}',
  'img{max-width:100%;height:auto;max-height:70vh;display:block;margin:1.2rem auto;border-radius:.5rem}',
  '@media print{body{background:white;color:black;font-size:11pt}main{padding:0}article,img{break-inside:avoid}h2{break-after:avoid}a[download]{display:none}}',
].join('\n');

function imageType(bytes) {
  try { return rasterMime(bytes); }
  catch { throw Error('An image cannot be displayed. Choose a ZIP to keep the original.'); }
}

function htmlParagraphs(chunk) {
  return chunk.split(/(^#{1,6}[ \t]+[^\r\n]+)/gm).map(part => {
    const heading = /^(#{1,6})[ \t]+([^\r\n]+)$/.exec(part);
    if (!heading) return part.trim() ? '<p>' + escape(part.trim()) + '</p>' : '';
    const tag = heading[1].length > 2 ? 'h4' : 'h3';
    return '<' + tag + '>' + escape(heading[2]) + '</' + tag + '>';
  }).join('');
}

async function offlinePage(data, readFile) {
  const title = escape(exportTitle(data));
  // This file is self-contained and script-free. Treat all user Markdown as
  // text, resolving only the already-selected local images and PDF downloads.
  const parts = ['<!doctype html><html lang="en"><head><meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width,initial-scale=1">',
    '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; img-src data:; style-src \'unsafe-inline\'; base-uri \'none\'; form-action \'none\'">',
    '<title>', title, '</title><style>', pageStyle, '</style></head><body><main><header><small>INNTAKE &nbsp; / &nbsp; ',
    data.items.length + (data.items.length === 1 ? ' item' : ' items'), '</small><h1>', title, '</h1></header>'];
  for (const [i,item] of data.items.entries()) {
    const url = safeShareUrl(item.url);
    const used = new Set();
    async function attachment(path) {
      if (used.has(path) || !item.sourcePaths.includes(path)) return;
      used.add(path);
      const bytes = await readFile(path);
      if (imageFile.test(path)) {
        const mime = imageType(bytes);
        parts.push('<img alt="', escape(item.title), '" src="', dataUrl(bytes,mime), '">');
      } else {
        const name = escape(path.split('/').at(-1));
        parts.push('<p><a download="', name, '" href="', dataUrl(bytes,'application/pdf'), '">Download ', name, '</a></p>');
      }
    }
    parts.push('<article><small>', ordinal(i), ' &nbsp; / &nbsp; ', escape(item.collections.join(' · ')),
      '</small><h2>', escape(item.title), '</h2>');
    if (url) parts.push('<a rel="noopener noreferrer" href="', escape(url), '">', escape(url), '</a>');
    const body = item.body.replaceAll(imageMarker,'').replace(/^\s*#\s+[^\n]*(\n|$)/, heading =>
      heading.replace(/^\s*#\s+/, '').trim() === item.title ? '' : heading);
    let cursor = 0;
    for (const token of imageTokens(body)) {
      parts.push(htmlParagraphs(body.slice(cursor, token.start)));
      await attachment(token.path);
      cursor = token.end;
    }
    parts.push(htmlParagraphs(body.slice(cursor)));
    for (const path of item.sourcePaths) await attachment(path);
    parts.push('</article>');
  }
  parts.push('</main></body></html>');
  return new Blob(parts, {type:'text/html;charset=utf-8'});
}

function fittedLine(ctx, text, width) {
  if (ctx.measureText(text).width <= width) return text;
  const chars = [...text];
  while (chars.length && ctx.measureText(chars.join('') + '…').width > width) chars.pop();
  return chars.join('') + '…';
}

async function imageOverview(data, readFile) {
  const canvas = document.createElement('canvas');
  const columns = Math.min(4, Math.ceil(Math.sqrt(data.items.length)));
  const rows = Math.ceil(data.items.length / columns);
  // Stay within a 4K square even on a large contact sheet.
  const scale = Math.min(1,4096/(rows*232+164));
  canvas.width = Math.ceil((columns*356+48)*scale);
  canvas.height = Math.ceil((rows*232+164)*scale);
  const ctx = canvas.getContext('2d');
  if (!ctx) throw Error('Image export is unavailable. Try an offline page.');
  ctx.scale(scale,scale);
  ctx.fillStyle = '#f6f5ee';
  ctx.fillRect(0,0,canvas.width/scale,canvas.height/scale);
  ctx.fillStyle = '#375647';
  ctx.font = 'bold 15px system-ui';
  ctx.fillText('INNTAKE   /   ' + data.items.length + (data.items.length === 1 ? ' ITEM' : ' ITEMS'), 36, 48);
  ctx.font = '38px Georgia, serif';
  ctx.fillText(fittedLine(ctx,exportTitle(data),columns*356-24),36,101);
  for (const [i,item] of data.items.entries()) {
    const x = 36 + (i % columns)*356, y = 138 + Math.floor(i / columns)*232;
    ctx.fillStyle = '#e1e6db';
    ctx.fillRect(x,y,332,147);
    const path = item.sourcePaths.find(name => imageFile.test(name));
    if (path) {
      const bytes = await readFile(path);
      if (typeof createImageBitmap !== 'function') throw Error('Image export is unavailable. Try an offline page.');
      const bitmap = await createImageBitmap(new Blob([bytes], {type:imageType(bytes)}));
      try {
        const factor = Math.min(332/bitmap.width,147/bitmap.height);
        const w = bitmap.width*factor, h = bitmap.height*factor;
        ctx.drawImage(bitmap,x+(332-w)/2,y+(147-h)/2,w,h);
      } finally { bitmap.close(); }
    } else {
      const text = globalThis.inntakeEntryText?.bodyText(item.body);
      const description = String(text?.notes || text?.excerpt || item.url || item.title).slice(0, 240).trim();
      const type = item.sourcePaths.some(file => /\.pdf$/i.test(file)) ? 'PDF' : item.url ? 'LINK' : 'NOTE';
      ctx.fillStyle = '#506952';
      ctx.font = '600 13px system-ui';
      ctx.fillText(ordinal(i) + '   /   ' + type, x+16, y+28);
      ctx.font = '18px Georgia, serif';
      const words = description.split(/\s+/);
      for (let row=0; row<3 && words.length; row++) {
        let line = words.shift();
        while (words.length && ctx.measureText(line + ' ' + words[0]).width <= 295) line += ' ' + words.shift();
        if (row === 2 && words.length) line += '…';
        ctx.fillText(fittedLine(ctx,line,300),x+16,y+62+row*25);
      }
    }
    ctx.fillStyle = '#192f27';
    ctx.font = '600 17px system-ui';
    ctx.fillText(fittedLine(ctx,item.title,332),x,y+175);
    ctx.font = '14px system-ui';
    ctx.fillText(fittedLine(ctx,item.collection,332),x,y+197);
  }
  return new Promise((resolve,reject) => canvas.toBlob(blob => blob ? resolve(blob) : reject(Error('Could not save this image.')), 'image/png'));
}
