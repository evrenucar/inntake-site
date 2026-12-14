import {fetchPublicDriveShare, googleConfig, parseDriveShareLocation} from './drive-share.js';
import {boundedBytes, decodeShareKey, DEFAULT_SHARE_REPOSITORY, openShare, parseShareFragment, safeShareUrl, SHARE_LIMITS, validShareBranch, validShareId, validShareRepository} from './share-bundle.js';
export function parsePublicShareLocation(href) {
  const url = new URL(href), invalid = () => Error('This share link is incomplete. Ask its owner for the full link.');
  let owner, repo, branch, id, key;
  if (url.hash.startsWith('#g/')) {
    if (url.search || url.hash.length > 360) throw invalid();
    const parts = url.hash.slice(3).split('/');
    if (parts.length < 3) throw invalid();
    key = decodeShareKey(parts.pop());
    id = parts.pop();
    owner = parts.shift();
    repo = parts.length ? parts.shift() : DEFAULT_SHARE_REPOSITORY;
    branch = parts.length ? parts.join('/') : 'main';
  } else {
    // Original links carry public routing fields in the query and only the key in the fragment.
    const params = url.searchParams, names = [...params.keys()];
    if (new Set(names).size !== names.length || names.some(name => !['owner','repo','id','branch'].includes(name))) throw invalid();
    owner = params.get('owner');
    repo = params.get('repo');
    id = params.get('id');
    branch = params.get('branch') || 'main';
    key = parseShareFragment(url.hash);
  }
  if (!validShareRepository(owner,repo) || !validShareId(id)) throw invalid();
  if (!validShareBranch(branch)) throw Error('Invalid publishing branch.');
  return {owner, repo, id, branch, key};
}
export async function loadPublicShare(href, {network = globalThis.fetch?.bind(globalThis)} = {}) {
  const url = new URL(href);
  if (url.hash.startsWith('#d/') || url.searchParams.get('provider') === 'gdrive') {
    const reference = parseDriveShareLocation(href);
    const {apiKey} = googleConfig();
    if (!apiKey) throw Error('Google Drive sharing is unavailable on this host. Ask the owner for a new link.');
    return fetchPublicDriveShare({...reference, apiKey, network});
  }
  const {owner, repo, id, key, branch} = parsePublicShareLocation(href);
  const options = {credentials: 'omit', cache: 'no-store', redirect: 'error', referrerPolicy: 'no-referrer', ...(typeof AbortSignal?.timeout === 'function' ? {signal: AbortSignal.timeout(30000)} : {})};
  // Pin the raw request to a freshly observed public branch head. This avoids a
  // previously cached branch URL after Stop. Public GitHub API limits still apply.
  const ref = await network('https://api.github.com/repos/' + owner + '/' + repo + '/git/ref/heads/' + branch.split('/').map(encodeURIComponent).join('/'), options);
  if (!ref.ok) throw Error(ref.status === 403 || ref.status === 429 ? 'GitHub is temporarily limiting requests. Try this link again later.' : 'This share is unavailable or has been stopped.');
  const metadata = JSON.parse(new TextDecoder('utf-8', {fatal: true}).decode(await boundedBytes(ref, 16384)));
  const head = metadata.object?.sha;
  if (!/^[a-f\d]{40}$/.test(head || '')) throw Error('This share is unavailable.');
  const response = await network('https://raw.githubusercontent.com/' + owner + '/' + repo + '/' + head + '/shares/' + id + '.bin', options);
  if (!response.ok) throw Error('This share is unavailable or has been stopped.');
  const bytes = await boundedBytes(response, SHARE_LIMITS.bundleBytes);
  try { return await openShare(bytes, key, id); }
  catch { throw Error('This link could not be opened. It may have changed; ask its owner for the latest full link.'); }
}
export function snapshotToAgentJson(snapshot) {
  const colNames = new Map(snapshot.collections.map(c => [c.id, c.name]));
  const rootCol = snapshot.collections.find(c => c.id === snapshot.rootId);
  return {
    format: 'inntake-share-agent-v1',
    rootId: snapshot.rootId,
    title: rootCol?.name || 'Shared collection',
    collections: snapshot.collections.map(c => ({id: c.id, name: c.name, parentId: c.parentId || null})),
    entries: snapshot.entries.map(item => ({
      id: item.id,
      title: item.title,
      url: safeShareUrl(item.url) || '',
      collections: item.collections.map(id => colNames.get(id) || id),
      body: item.body || '',
      imageCount: (item.images || []).length,
    })),
  };
}
export function snapshotToMarkdown(snapshot) {
  const data = snapshotToAgentJson(snapshot);
  const lines = [`# ${data.title}`, ''];
  if (data.collections.length > 1) {
    lines.push('## Collections', ...data.collections.map(c => `- ${c.name}`), '');
  }
  lines.push(`## Entries (${data.entries.length})`, '');
  for (const entry of data.entries) {
    lines.push(`### ${entry.title}`);
    if (entry.url) lines.push(`- URL: <${entry.url}>`);
    if (entry.collections.length) lines.push(`- Collections: ${entry.collections.join(', ')}`);
    if (entry.body) {
      lines.push('', entry.body.replace(/share-asset:a\d+/g, '[attached image]').trim());
    }
    lines.push('');
  }
  return lines.join('\n').trim() + '\n';
}
export function renderPublicShare(snapshot, {document: doc = globalThis.document, root = doc.querySelector('#share-content'), createObjectURL = URL.createObjectURL, revokeObjectURL = URL.revokeObjectURL} = {}) {
  const node = (tag, text, className) => { const el = doc.createElement(tag); if (text !== undefined) el.textContent = text; if (className) el.className = className; return el; };
  root.replaceChildren();
  const urls = [], assets = new Map(snapshot.assets.map(asset => {
    const url = createObjectURL(new Blob([asset.bytes], {type: asset.mime})); urls.push(url); return [asset.id, url];
  }));
  const title = snapshot.collections.find(collection => collection.id === snapshot.rootId)?.name || 'Shared collection';
  doc.title = title + ' · Inntake';
  root.append(node('h1', title));
  // Structured agent-readable export & DOM JSON snapshot on the regular guest share URL.
  const agentPayload = snapshotToAgentJson(snapshot);
  if (typeof globalThis !== 'undefined') globalThis.__inntakeShareSnapshot = agentPayload;
  const jsonTag = doc.createElement('script');
  jsonTag.type = 'application/json';
  jsonTag.id = 'inntake-agent-snapshot';
  jsonTag.textContent = JSON.stringify(agentPayload).replace(/</g, '\\u003c');
  root.append(jsonTag);
  const exportBar = node('div', undefined, 'share-export-bar');
  const copyMd = node('button', 'Copy Markdown (for AI / Notes)', 'secondary-action');
  copyMd.type = 'button';
  copyMd.addEventListener('click', () => {
    const md = snapshotToMarkdown(snapshot);
    try { navigator.clipboard?.writeText(md).then(() => { copyMd.textContent = 'Copied Markdown ✓'; setTimeout(() => { copyMd.textContent = 'Copy Markdown (for AI / Notes)'; }, 1800); }); } catch {}
  });
  const dlJson = node('button', 'Download JSON', 'secondary-action');
  dlJson.type = 'button';
  dlJson.addEventListener('click', () => {
    const blobUrl = createObjectURL(new Blob([JSON.stringify(agentPayload, null, 2)], {type: 'application/json'}));
    const a = doc.createElement('a'); a.href = blobUrl; a.download = (title.toLowerCase().replace(/[^a-z0-9]+/g, '-') || 'inntake-share') + '.json';
    doc.body?.append?.(a); a.click?.(); a.remove?.(); setTimeout(() => revokeObjectURL(blobUrl), 1000);
  });
  exportBar.append(copyMd, dlJson);
  root.append(exportBar);
  const layout = node('div', undefined, 'share-layout'), nav = node('nav', undefined, 'share-navigation'), main = node('section', undefined, 'share-entries');
  nav.setAttribute('aria-label', 'Shared collections'); main.setAttribute('aria-live', 'polite');
  const search = node('input'); search.type = 'search'; search.placeholder = 'Search this share'; search.setAttribute('aria-label', 'Search this shared collection'); root.append(search, layout);
  let selected = snapshot.rootId;
  const descendants = id => new Set([id, ...snapshot.collections.filter(c => c.parentId === id).flatMap(c => [...descendants(c.id)])]);
  function entries() {
    const scope = descendants(selected), query = search.value.toLowerCase(); main.replaceChildren();
    const rows = snapshot.entries.filter(item => item.collections.some(id => scope.has(id)) && (!query || [item.title, item.body].join(' ').toLowerCase().includes(query)));
    main.append(node('p', rows.length + (rows.length === 1 ? ' item' : ' items'), 'share-count'));
    for (const item of rows) {
      const card = node('article', undefined, 'share-card'); card.append(node('h2', item.title));
      if (item.body) card.append(node('pre', item.body.replace(/share-asset:a\d+/g, '[image below]'), 'share-body'));
      for (const assetId of item.images) { const url = assets.get(assetId); if (!url) continue; const image = node('img'); image.src = url; image.alt = item.title; image.loading = 'lazy'; card.append(image); }
      const address = safeShareUrl(item.url);
      if (address) { const a = node('a', 'Open original link ↗'); a.href = address; a.target = '_blank'; a.rel = 'noopener noreferrer'; a.referrerPolicy = 'no-referrer'; card.append(a); }
      main.append(card);
    }
    if (!rows.length) main.append(node('p', query ? 'No matching items.' : 'This collection has no shared items.'));
    for (const button of nav.querySelectorAll('button')) button.setAttribute('aria-current', button.dataset.id === selected ? 'page' : 'false');
  }
  function branch(id, depth = 0) {
    const collection = snapshot.collections.find(c => c.id === id), button = node('button', collection.name);
    button.dataset.id = id; button.type = 'button'; button.style.paddingInlineStart = (12 + Math.min(depth, 12) * 14) + 'px';
    button.addEventListener('click', () => { selected = id; entries(); }); nav.append(button);
    for (const child of snapshot.collections.filter(c => c.parentId === id)) branch(child.id, depth + 1);
  }
  branch(snapshot.rootId); search.addEventListener('input', entries); layout.append(nav, main); entries();
  return () => { for (const url of urls) revokeObjectURL(url); root.replaceChildren(); };
}
if (typeof document !== 'undefined' && document.documentElement.hasAttribute('data-public-share')) {
  let cleanup, loadGeneration = 0;
  const status = document.querySelector('#share-status');
  async function load() {
    const generation = ++loadGeneration, href = location.href;
    cleanup?.(); document.querySelector('#share-content').replaceChildren(); status.textContent = 'Opening shared collection…';
    try {
      const snapshot = await loadPublicShare(href);
      if (generation !== loadGeneration || location.href !== href) return;
      cleanup = renderPublicShare(snapshot); status.textContent = '';
    } catch (error) { if (generation === loadGeneration && location.href === href) status.textContent = error.message || 'This share could not be opened.'; }
  }
  window.addEventListener('pagehide', () => { loadGeneration++; cleanup?.(); cleanup = null; });
  window.addEventListener('pageshow', event => { if (event.persisted) load(); });
  window.addEventListener('hashchange', load);
  load();
}
