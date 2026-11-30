// Parse public provider data on this device. Never execute provider scripts,
// create a document from its HTML, or search recommendation/sidebar inventories.
const MAX_BYTES = 3 * 1024 * 1024;
const MAX_ROWS = 1000;
const MAX_NODES = 50000;
const videoId = /^[A-Za-z0-9_-]{11}$/;
const cursor = /^[A-Za-z0-9_+./=~%-]{1,4096}$/;
const version = /^\d[\d.]{1,62}\d$/;
const encoder = new TextEncoder();
const fail = message => { throw Error(message || 'YouTube changed the playlist format. No partial playlist was imported.'); };
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);

function expectedId(value) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{2,150}$/.test(value) || ['WL', 'HL'].includes(value)) fail('Enter a regular YouTube playlist ID.');
  return value;
}

function checkpoint() {
  let deadline = performance.now() + 8;
  return async () => {
    if (performance.now() < deadline) return;
    await new Promise(resolve => setTimeout(resolve, 0));
    deadline = performance.now() + 8;
  };
}

function sourceText(value) {
  if (typeof value !== 'string' || value.length > MAX_BYTES || encoder.encode(value).byteLength > MAX_BYTES) fail('YouTube returned an oversized playlist page.');
  return value;
}

function label(value, max = 2000) {
  let text;
  if (typeof value === 'string') text = value;
  else if (record(value)) {
    text = value.simpleText ?? value.content;
    if (text === undefined && Array.isArray(value.runs) && value.runs.length <= 100) text = value.runs.map(row => typeof row?.text === 'string' ? row.text : '').join('');
  }
  if (text === undefined || text === null) return '';
  if (typeof text !== 'string' || text.length > max || /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(text)) fail('YouTube returned invalid playlist text.');
  return text.trim();
}

// Only parse counts in a dedicated count field. Localized suffixes are ignored;
// abbreviated values such as 2.3K are not reliable inventory counts.
function dedicatedCount(value) {
  if (record(value) && Array.isArray(value.runs)) {
    const numeric = value.runs.map(run => typeof run?.text === 'string' ? run.text.trim() : '').find(text => /^\d[\d.,\s\u00a0\u202f]*$/.test(text));
    if (numeric) return countNumber(numeric);
  }
  const text = label(value);
  const match = /^(\d[\d.,\s\u00a0\u202f]*)(?:\s+[^\d]+)?$/.exec(text);
  return match ? countNumber(match[1]) : null;
}
function countNumber(text) {
  const number = Number(text.replace(/[.,\s\u00a0\u202f]/g, ''));
  if (!Number.isSafeInteger(number) || number < 0 || number > 1000000) fail('YouTube returned an invalid playlist count.');
  return number;
}
function statCount(value) {
  const text = label(value);
  return /^\d[\d.,\s\u00a0\u202f]*\s+videos?\b/i.test(text) ? dedicatedCount(value) : null;
}

async function jsonAt(source, start, pause) {
  while (start < source.length && /\s/.test(source[start])) start++;
  if (source[start] !== '{') return null;
  let depth = 0, quoted = false, escaped = false;
  for (let index = start; index < source.length; index++) {
    const char = source[index];
    if (quoted) {
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === '"') quoted = false;
    } else if (char === '"') quoted = true;
    else if (char === '{' || char === '[') {
      if (++depth > 100) fail('YouTube returned an excessively nested playlist page.');
    } else if (char === '}' || char === ']') {
      if (--depth === 0) {
        try { return JSON.parse(source.slice(start, index + 1)); } catch { return null; }
      }
    }
    if ((index & 32767) === 0) await pause();
  }
  return null;
}

async function assignedObjects(html, expression, pause) {
  const found = [];
  let matches = 0;
  for (const script of html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script\s*>/gi)) {
    for (const match of script[1].matchAll(expression)) {
      if (++matches > 20) fail('YouTube returned too many playlist configuration blocks.');
      const parsed = await jsonAt(script[1], match.index + match[0].length, pause);
      if (record(parsed)) found.push(parsed);
      await pause();
    }
  }
  return found;
}

async function validateObject(root, pause) {
  const pending = [[root, 0, false]], seen = new Set(), active = new Set();
  let nodes = 0, characters = 0;
  while (pending.length) {
    const [value, depth, leaving] = pending.pop();
    if (leaving) { active.delete(value); continue; }
    if (typeof value === 'string') { characters += value.length; if (characters > MAX_BYTES) fail('YouTube returned an oversized playlist structure.'); continue; }
    if (typeof value === 'number') { if (!Number.isFinite(value)) fail('YouTube returned an invalid playlist number.'); continue; }
    if (value === null || typeof value === 'boolean') continue;
    if (typeof value !== 'object' || depth > 100 || active.has(value) || ++nodes > MAX_NODES) fail('YouTube returned an invalid playlist structure.');
    if (seen.has(value)) continue;
    seen.add(value);
    active.add(value);
    pending.push([value, depth, true]);
    const proto = Object.getPrototypeOf(value);
    if (!Array.isArray(value) && proto !== Object.prototype && proto !== null) fail('YouTube returned an invalid playlist structure.');
    for (const key of Object.keys(value)) {
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (!descriptor || !Object.hasOwn(descriptor, 'value')) fail('YouTube returned an invalid playlist structure.');
      characters += key.length;
      pending.push([descriptor.value, depth + 1]);
    }
    if (characters > MAX_BYTES) fail('YouTube returned an oversized playlist structure.');
    if ((nodes & 255) === 0) await pause();
  }
}

function identity(root, id) {
  const canonical = root.microformat?.microformatDataRenderer?.urlCanonical;
  if (canonical !== undefined) {
    let url;
    try { url = new URL(canonical); } catch { fail('YouTube returned an invalid playlist identity.'); }
    if (!['http:', 'https:'].includes(url.protocol) || !['www.youtube.com', 'youtube.com', 'm.youtube.com', 'music.youtube.com'].includes(url.host) || url.searchParams.getAll('list').length !== 1 || url.searchParams.get('list') !== id) fail('YouTube returned a different playlist.');
  }
  const header = root.header?.playlistHeaderRenderer;
  if (header?.playlistId !== undefined && header.playlistId !== id) fail('YouTube returned a different playlist.');
  if (root.metadata?.playlistMetadataRenderer?.playlistId !== undefined && root.metadata.playlistMetadataRenderer.playlistId !== id) fail('YouTube returned a different playlist.');
  return Boolean(canonical || header?.playlistId === id);
}

function headerData(root) {
  const header = root.header?.playlistHeaderRenderer;
  let title = label(root.metadata?.playlistMetadataRenderer?.title) || label(header?.title);
  let total = header ? dedicatedCount(header.numVideosText) : null;
  const sidebar = root.sidebar?.playlistSidebarRenderer?.items?.find(row => row?.playlistSidebarPrimaryInfoRenderer)?.playlistSidebarPrimaryInfoRenderer;
  title ||= label(sidebar?.title);
  for (const stat of [...(header?.stats || []), ...(sidebar?.stats || [])]) total ??= statCount(stat);
  const newer = root.header?.pageHeaderRenderer?.content?.pageHeaderViewModel || root.header?.pageHeaderViewModel;
  title ||= label(newer?.title?.dynamicTextViewModel?.text || newer?.title);
  for (const row of newer?.metadata?.contentMetadataViewModel?.metadataRows || []) for (const part of row.metadataParts || []) total ??= statCount(part.text);
  return {title, total};
}

function checkAlerts(root) {
  if (root.error !== undefined || (root.alerts !== undefined && !Array.isArray(root.alerts))) fail('YouTube could not provide this public playlist.');
  let hidden = 0;
  for (const entry of root.alerts || []) {
    const alert = entry?.alertRenderer || entry?.alertWithButtonRenderer;
    if (alert?.type === 'ERROR') fail('YouTube could not provide this public playlist.');
    const text = label(alert?.text);
    // These are explicit provider counts, not a guess from a short inventory.
    // Unknown/localized notices cannot explain a mismatch and fail validation.
    const match = /^(\d[\d.,\s]*)\s+(?:unavailable videos? (?:are |is )?hidden|niet-beschikbare video['’]?s? (?:zijn|is) verborgen)\.?$/iu.exec(text);
    if (match) hidden += countNumber(match[1]);
  }
  return hidden;
}
const hasRow = row => Boolean(row?.playlistVideoRenderer || row?.playlistPanelVideoRenderer || row?.lockupViewModel || row?.richItemRenderer?.content?.lockupViewModel || row?.continuationItemRenderer || row?.continuationItemViewModel || row?.unavailableVideoRenderer);

function externalContinuation(value) {
  if (value === undefined || (Array.isArray(value) && value.length === 0)) return null;
  if (!Array.isArray(value) || value.length !== 1) fail('YouTube returned ambiguous playlist continuation data.');
  const token = value[0]?.nextContinuationData?.continuation || value[0]?.reloadContinuationData?.continuation;
  if (typeof token !== 'string' || !cursor.test(token)) fail('YouTube returned an invalid playlist continuation token.');
  return token;
}

async function initialRows(root, id, knownIdentity, pause) {
  const browse = root.contents?.twoColumnBrowseResultsRenderer || root.contents?.singleColumnBrowseResultsRenderer;
  if (!browse || !Array.isArray(browse.tabs)) fail('YouTube did not provide a readable playlist video list.');
  const tabs = browse.tabs.map(row => row?.tabRenderer).filter(tab => record(tab?.content));
  const selected = tabs.filter(tab => tab.selected === true);
  const candidates = selected.length ? selected : tabs;
  if (candidates.length !== 1) fail('YouTube returned an ambiguous playlist tab.');
  const pending = [[candidates[0].content, 0]], lists = [];
  let nodes = 0;
  while (pending.length) {
    const [node, depth] = pending.pop();
    if (!record(node) || depth > 50 || ++nodes > 20000) fail('YouTube returned an invalid playlist list structure.');
    const old = node.playlistVideoListRenderer;
    if (old) {
      if (old.playlistId && old.playlistId !== id) fail('YouTube returned a different playlist.');
      if (!knownIdentity && old.playlistId !== id) fail('YouTube did not identify the requested playlist.');
      lists.push({rows: old.contents, external: externalContinuation(old.continuations)});
      continue;
    }
    const section = node.itemSectionRenderer;
    if (section) {
      if (!Array.isArray(section.contents)) fail('YouTube returned an invalid playlist section.');
      const target = section.targetId;
      if (target === id || target === 'VL' + id) {
        lists.push({rows: section.contents, external: externalContinuation(section.continuations)});
        continue;
      }
      if (target && target !== 'playlist-video-list') continue;
      for (const child of section.contents) if (record(child) && !hasRow(child)) pending.push([child, depth + 1]);
    }
    const sections = node.sectionListRenderer;
    if (sections) {
      if (!Array.isArray(sections.contents)) fail('YouTube returned an invalid playlist sections list.');
      for (const child of sections.contents) if (record(child) && !child.adSlotRenderer) pending.push([child, depth + 1]);
    }
    await pause();
  }
  if (lists.length !== 1) fail('YouTube did not provide one unambiguous playlist video list.');
  return lists[0];
}

function continuationRows(root, id) {
  const lists = [];
  const legacy = root.continuationContents?.playlistVideoListContinuation;
  if (legacy) {
    if (legacy.playlistId && legacy.playlistId !== id) fail('YouTube returned a different playlist.');
    lists.push({rows: legacy.contents, external: externalContinuation(legacy.continuations)});
  }
  for (const key of ['onResponseReceivedActions', 'onResponseReceivedEndpoints', 'onResponseReceivedCommands']) {
    const actions = root[key];
    if (actions !== undefined && !Array.isArray(actions)) fail('YouTube returned an invalid playlist continuation.');
    for (const entry of actions || []) {
      const action = entry?.appendContinuationItemsAction || entry?.reloadContinuationItemsCommand;
      if (!action) continue;
      if (![id, 'VL' + id, 'playlist-video-list'].includes(action.targetId)) continue;
      lists.push({rows: action.continuationItems, external: null});
    }
  }
  if (lists.length !== 1) fail('YouTube did not provide one unambiguous playlist continuation.');
  return lists[0];
}

function unavailable(title) { return /^\[?(?:private|deleted) video\]?$/i.test(title); }
function positionOf(endpoint) {
  const value = endpoint?.index;
  if (value === undefined) return {};
  if (!Number.isSafeInteger(value) || value < 0 || value > 1000000) fail('YouTube returned an invalid playlist position.');
  return {position: value};
}
function parsedVideo(row, id) {
  const old = row?.playlistVideoRenderer || row?.playlistPanelVideoRenderer;
  if (old) {
    const title = label(old.title);
    if (unavailable(title)) return {unavailable: true};
    if (!videoId.test(old.videoId) || !title) fail('YouTube returned an invalid playlist video.');
    const endpoint = old.navigationEndpoint?.watchEndpoint;
    if (endpoint?.videoId && endpoint.videoId !== old.videoId) fail('YouTube returned an inconsistent playlist video.');
    if (endpoint?.playlistId && endpoint.playlistId !== id) fail('YouTube returned a video from another playlist.');
    return {video_id: old.videoId, title, author: label(old.shortBylineText || old.longBylineText, 500), ...positionOf(endpoint)};
  }
  const view = row?.lockupViewModel || row?.richItemRenderer?.content?.lockupViewModel;
  if (view) {
    if (view.contentType !== 'LOCKUP_CONTENT_TYPE_VIDEO') fail('YouTube returned a non-video playlist item.');
    const title = label(view.metadata?.lockupMetadataViewModel?.title);
    if (unavailable(title)) return {unavailable: true};
    const endpoint = view.rendererContext?.commandContext?.onTap?.innertubeCommand?.watchEndpoint;
    if (!videoId.test(view.contentId) || !title || (endpoint?.videoId && endpoint.videoId !== view.contentId)) fail('YouTube returned an invalid playlist video.');
    if (endpoint?.playlistId && endpoint.playlistId !== id) fail('YouTube returned a video from another playlist.');
    let author = '';
    for (const row of view.metadata?.lockupMetadataViewModel?.metadata?.contentMetadataViewModel?.metadataRows || []) {
      for (const part of row.metadataParts || []) if (part.text?.commandRuns?.some(run => run?.onTap?.innertubeCommand?.browseEndpoint?.browseId?.startsWith('UC'))) { author = label(part.text, 500); break; }
      if (author) break;
    }
    return {video_id: view.contentId, title, author, ...positionOf(endpoint)};
  }
  if (row?.unavailableVideoRenderer) return {unavailable: true};
  return null;
}

function continuationToken(row) {
  const old = row?.continuationItemRenderer;
  const modern = row?.continuationItemViewModel;
  if (!old && !modern) return undefined;
  const token = old?.continuationEndpoint?.continuationCommand?.token || old?.button?.buttonRenderer?.command?.continuationCommand?.token || modern?.continuationCommand?.innertubeCommand?.continuationCommand?.token;
  if (typeof token !== 'string' || !cursor.test(token)) fail('YouTube returned an invalid playlist continuation token.');
  return token;
}

async function parseRows(feed, id, pause) {
  const rows = feed.rows;
  if (!Array.isArray(rows) || rows.length > MAX_ROWS) fail('YouTube returned an oversized or invalid playlist video list.');
  const videos = [];
  let continuation = null, unavailableCount = 0, lastPosition = -1;
  for (const row of rows) {
    if (!record(row)) fail('YouTube returned an invalid playlist row.');
    const token = continuationToken(row);
    if (token !== undefined) {
      if (continuation) fail('YouTube returned multiple playlist continuation tokens.');
      continuation = token;
    } else {
      if (continuation) fail('YouTube returned playlist entries after its continuation token.');
      const video = parsedVideo(row, id);
      if (video?.unavailable) unavailableCount++;
      else if (video) {
        if (video.position !== undefined) {
          if (video.position <= lastPosition) fail('YouTube returned inconsistent playlist positions.');
          lastPosition = video.position;
        }
        videos.push(video);
      }
      else if (!row.adSlotRenderer && !row.messageRenderer) fail();
    }
    await pause();
  }
  if (feed.external) {
    if (continuation && continuation !== feed.external) fail('YouTube returned conflicting playlist continuation tokens.');
    continuation = feed.external;
  }
  return {videos, continuation, unavailableCount, complete: continuation === null};
}

export async function parseInitialPlaylistPage(html, playlist) {
  const id = expectedId(playlist), pause = checkpoint();
  sourceText(html);
  const data = await assignedObjects(html, /(?:\bytInitialData\s*=|window\s*\[\s*["']ytInitialData["']\s*\]\s*=)\s*/g, pause);
  if (data.length !== 1) fail('YouTube did not provide one readable public playlist page.');
  const root = data[0];
  await validateObject(root, pause);
  const hidden = checkAlerts(root);
  const identified = identity(root, id), header = headerData(root);
  if (!header.title) fail('YouTube did not provide a playlist title.');
  const rows = await initialRows(root, id, identified, pause);
  const parsed = await parseRows(rows, id, pause);
  parsed.unavailableCount += hidden;
  if (!parsed.videos.length && !parsed.unavailableCount && header.total !== 0 && !parsed.continuation) fail('YouTube did not provide a readable playlist inventory.');
  if (parsed.complete && header.total !== null && parsed.videos.length + parsed.unavailableCount !== header.total) fail('YouTube returned an incomplete playlist inventory.');
  let clientVersion = null;
  for (const config of await assignedObjects(html, /\bytcfg\.set\s*\(\s*/g, pause)) {
    const found = config.INNERTUBE_CLIENT_VERSION || config.INNERTUBE_CONTEXT?.client?.clientVersion;
    if (typeof found === 'string' && version.test(found)) {
      if (clientVersion && clientVersion !== found) fail('YouTube returned inconsistent playlist configuration.');
      clientVersion = found;
    }
  }
  if (parsed.continuation && !clientVersion) fail('YouTube did not provide its playlist continuation configuration.');
  return {id, ...header, ...parsed, clientVersion};
}

export async function parseContinuationPlaylistPage(textOrJSON, playlist) {
  const id = expectedId(playlist), pause = checkpoint();
  let root = textOrJSON;
  if (typeof root === 'string') {
    sourceText(root);
    try { root = JSON.parse(root); } catch { fail('YouTube returned an invalid playlist continuation.'); }
  }
  if (!record(root)) fail('YouTube returned an invalid playlist continuation.');
  await validateObject(root, pause);
  checkAlerts(root);
  identity(root, id);
  const parsed = await parseRows(continuationRows(root, id), id, pause);
  return {id, title: '', total: null, clientVersion: null, ...parsed};
}
