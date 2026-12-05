import {exclusive, libraryView, namespace, readValue, readThumbnail} from './browser-store.js';
import {load, save} from './viewer-storage.js';
import {createServiceClient} from './github-connect.js';
import {createPublicationManager} from './public-publishing.js';
import {workspaceAccount,invalidateWorkspaceConnection} from './workspace-owner.js';
import {youtubeVideoId} from './link-metadata.js';
import {validPublicationBinding} from './publication-direct.js';
const client = createServiceClient({workspaceAccount,invalidateWorkspaceConnection}), pendingKey = 'inntake-publication-setup:' + namespace;
const node = (tag, text, className) => { const el = document.createElement(tag); if (text !== undefined) el.textContent = text; if (className) el.className = className; return el; };
async function readLibrary() { return load(await libraryView()); }
async function updateLibrary(work) {
  return exclusive(async () => {
    const view = await libraryView(), library = load(view), result = await work(library);
    save(view, library, true); await view.flush();
    window.dispatchEvent(new Event('inntake-metadata-saved'));
    return result;
  });
}
// Only an existing bounded derivative is read. Publishing never downloads a
// thumbnail, and the anonymous reader never contacts a thumbnail/metadata host.
async function readCachedPreview(item) {
  const id=youtubeVideoId(item.url);if(!id)return null;
  const url=`https://i.ytimg.com/vi/${id}/hqdefault.jpg`;
  const digest=new Uint8Array(await crypto.subtle.digest('SHA-1',new TextEncoder().encode('inntake-remote-thumbnail-v1:'+url)));
  const key='thumbnail:v1:'+Array.from(digest,b=>b.toString(16).padStart(2,'0')).join('');
  const row=await readThumbnail(key);
  return row?.kind==='remote-thumbnail' && row.bytes instanceof Uint8Array && row.bytes.length && row.bytes.length<=512*1024 && ['image/png','image/jpeg','image/webp'].includes(row.mime) ? {bytes:row.bytes,mime:row.mime} : null;
}
let progressLabel='',progressStarted=0;
function publicationProgress({label,rootId}) {
  if(!busy || rootId && rootId!==activeRoot)return;
  progressLabel=label;paintProgress();
}
function paintProgress() {
  if(!busy)return;
  const seconds=Math.floor((Date.now()-progressStarted)/1000);
  const status=document.querySelector('#share-dialog-status');
  if(status)status.textContent=progressLabel+(seconds>=5?' · '+seconds+'s':'');
}
const manager = createPublicationManager({
  broker: client, readLibrary, updateLibrary, presentation:true, readPreview:readCachedPreview, onProgress:publicationProgress,
  readAsset: async path => {
    const index = await readValue('state', 'assets'), id = index?.paths?.[path];
    return id ? await readValue('blobs', id) || null : null;
  },
  syncPrivate: async () => {
    const result = await window.__inntakeSyncBoundWorkspace?.();
    if (!result || result.conflicts || result.retry || result.pause) throw Error('Sync your private library before publishing. Resolve any sync conflicts in Settings.');
    return result;
  },
  baseUrl: new URL('../share/', location.href).href,
});
let busy = false, activeRoot = null, lastPrivateStatus=null, lastPublicationStatus=null;
function remember(value) { try { sessionStorage.setItem(pendingKey, JSON.stringify(value)); } catch {} }
function forget() { try { sessionStorage.removeItem(pendingKey); } catch {} }
function pending() { try { return JSON.parse(sessionStorage.getItem(pendingKey)); } catch { return null; } }
function safeGitHub(value) { try { const url = new URL(value); return url.protocol === 'https:' && url.hostname === 'github.com' && !url.username && !url.password ? url.href : ''; } catch { return ''; } }
export async function openPublicationDialog(collectionName) {
  const dialog = document.querySelector('#share-dialog'), body = document.querySelector('#share-dialog-body'), status = document.querySelector('#share-dialog-status');
  if (!dialog || busy) return;
  let renderedPublicationState=null;
  body.replaceChildren(); status.textContent = 'Checking sharing settings…';
  document.querySelector('#share-dialog-title').textContent = 'Share ' + collectionName;
  if (!dialog.open) dialog.showModal();
  try { activeRoot = await manager.ensureRoot(collectionName); await render(); }
  catch (error) { status.textContent = error.message || 'Could not open sharing settings.'; }
  async function perform(work, message) {
    if (busy) return;
    busy = true; progressLabel=message;progressStarted=Date.now();paintProgress();
    const elapsedTimer=setInterval(paintProgress,1000);
    body.querySelectorAll('button,input,select').forEach(el => { el.disabled = true; });
    try { await work(); await render(); }
    catch (error) {
      // Inspect local durable intent, not the broker, before offering a retry.
      try { await render({localOnly:true}); } catch {}
      const network=error.code==='publication_network'||['AbortError','TimeoutError'].includes(error.name)||error instanceof TypeError&&/fetch|network|load failed/i.test(error.message);
      error.publicationPhase=progressLabel;
      const saved=['pending','stopping'].includes(renderedPublicationState);
      status.textContent = network ? saved ? 'Connection interrupted. Your progress is saved.' : 'Connection interrupted. Try again.' : error.message || 'Could not finish sharing. Your library is saved.';
      if(network && ![...body.querySelectorAll('button')].some(el=>el.textContent.startsWith('Retry')))body.append(button('Retry',work,message));
      const fallback = error.details?.fallback;
      if (fallback) {
        const box = node('div', undefined, 'publication-fallback');
        box.append(node('p', 'Add the publishing repository on GitHub and keep your private library selected. Then check access.'));
        for (const [label, address] of [['Create public repository on GitHub ↗', fallback.newRepoUrl], ['Choose repository access on GitHub ↗', fallback.installAppUrl]]) {
          const url = safeGitHub(address); if (!url) continue;
          const a = node('a', label); a.href = url; a.target = '_blank'; a.rel = 'noopener noreferrer'; box.append(a, node('br'));
        }
        box.append(button('Check access', async () => { const draft = pending(); await manager.setup('existing', draft?.fullName || draft?.name); forget(); }, 'Checking repository access…'));
        body.append(box);
      }
    } finally { clearInterval(elapsedTimer);busy = false; body.querySelectorAll('button,input,select').forEach(el => { el.disabled = false; }); }
  }
  function button(label, work, message = 'Updating sharing…') {
    const el = node('button', label, 'secondary-action'); el.type = 'button'; el.addEventListener('click', () => perform(work, message)); return el;
  }
  async function render({localOnly=false}={}) {
    body.replaceChildren(); status.textContent = 'Checking sharing settings…';
    let state = await manager.state(activeRoot);
    renderedPublicationState=state.publication?.state||null;
    body.append(node('p', 'Share this collection and all its subcollections as an unlisted link. Anyone with the full link can read it.', 'hint'));
    body.append(node('p', 'Stopping or rotating removes the current link for future access. Saved copies and Git history cannot be recalled.', 'hint'));
    let privateStatus=lastPrivateStatus;
    try { if(!localOnly)privateStatus = lastPrivateStatus = await client.getStatus(); } catch (error) { if (!error.authRequired && error.status !== 401) throw error; }
    if (!privateStatus?.binding?.bound || !privateStatus.binding.verified) {
      body.append(node('p', 'Connect GitHub to share this collection. Your private library sync keeps sharing settings available on your other devices.'));
      body.append(button('Connect GitHub', async () => {
        remember({collectionName}); dialog.close();
        const settings = document.querySelector('#settings-dialog'), panel = document.querySelector('#github-sync-panel');
        if (settings && !settings.open) settings.showModal();
        if (panel) { panel.hidden = false; panel.open = true; panel.scrollIntoView?.({block: 'nearest'}); }
      }, 'Opening GitHub connection…'));
      status.textContent = '';
      return;
    }
    let service=lastPublicationStatus;
    try { if(!localOnly)service = lastPublicationStatus = await client.getPublicationStatus(); }
    catch (error) {
      if (!error.authRequired && error.status !== 401) throw error;
      body.append(node('p', 'Connect GitHub once to create or connect a separate public publishing repository.'));
      body.append(button('Connect GitHub', async () => {
        remember({collectionName});
        const start = await client.startConnect({mode: 'use_existing', returnTo: location.pathname + '?publication=setup'}), url = safeGitHub(start.authorizeUrl);
        if (!url) throw Error('Could not start GitHub sign-in. Try again from Settings.');
        location.assign(url);
      }, 'Connecting GitHub…'));
      status.textContent = '';
      return;
    }
    if (!validPublicationBinding(service?.binding)) {
      body.append(node('p', 'One public repository holds encrypted snapshots for all your shares. Your private library stays in its current repository.'));
      const modeLabel = node('label', 'Publishing repository', 'field'), mode = node('select');
      mode.add(new Option('Create a public repository', 'create')); mode.add(new Option('Connect an existing dedicated public repository', 'existing')); modeLabel.append(mode);
      const nameLabel = node('label', 'Repository name', 'field'), name = node('input'), draft = pending();
      name.value = draft?.name || 'inntake-shares'; name.autocomplete = 'off'; name.autocapitalize = 'none'; name.spellcheck = false; nameLabel.append(name);
      mode.addEventListener('change', () => { nameLabel.firstChild.textContent = mode.value === 'existing' ? 'Repository (owner/name)' : 'Repository name'; name.value = mode.value === 'existing' ? (service.githubUser?.login || '') + '/inntake-shares' : 'inntake-shares'; });
      body.append(modeLabel, nameLabel, button('Set up publishing', async () => {
        remember({collectionName, mode: mode.value, name: name.value.trim(), fullName: mode.value === 'existing' ? name.value.trim() : service.githubUser.login + '/' + name.value.trim()});
        await manager.setup(mode.value, name.value); forget();
      }, 'Setting up your publishing repository…'));
      status.textContent = '';
      return;
    }
    if (!state.binding) { await manager.adoptBinding(service.binding); state = await manager.state(activeRoot); }
    const row = state.publication;
    body.append(node('p', 'Publishing to ' + service.binding.repoFullName, 'hint'));
    if (row?.state === 'published') {
      status.textContent = 'Published' + (row.publishedAt ? ' · ' + new Date(row.publishedAt).toLocaleString() : '');
      const actions = node('div', undefined, 'publication-actions');
      const copy = node('button', 'Copy link', 'secondary-action'); copy.type = 'button';
      copy.addEventListener('click', () => {
        const fallback = () => {
          let field = body.querySelector('.publication-copy-link');
          if (!field) { field = node('textarea', undefined, 'publication-copy-link'); field.readOnly = true; field.setAttribute('aria-label', 'Full share link'); body.append(field); }
          field.value = state.url; field.focus(); field.select(); status.textContent = 'Copy the selected link.';
        };
        try { const result = navigator.clipboard?.writeText(state.url); if (!result) fallback(); else result.then(() => { status.textContent = 'Link copied.'; }, fallback); } catch { fallback(); }
      });
      actions.append(copy, button('Update', () => manager.publish(activeRoot), 'Publishing latest snapshot…'),
      button('Rotate link', () => manager.rotate(activeRoot), 'Replacing the old link…'), button('Stop sharing', () => manager.stop(activeRoot), 'Stopping this share…'));
      body.append(actions);
    } else {
      status.textContent = row?.state === 'stopped' ? 'Sharing stopped. Publishing again creates a new link.' : row?.state === 'stopping' ? 'Stop is pending. Keep this app open and online to finish.' : row?.state === 'pending' ? 'Publication is pending. Your private changes are saved.' : '';
      body.append(row?.state === 'stopping' ? button('Finish stopping', () => manager.stop(activeRoot), 'Stopping this share…') : button(row?.state === 'pending' ? 'Retry publishing' : 'Publish', () => manager.publish(activeRoot), 'Publishing encrypted snapshot…'));
    }
    if (row && !['stopped', 'stopping'].includes(row.state)) {
      const automatic = node('label', undefined, 'check field'), checkbox = node('input'); checkbox.type = 'checkbox'; checkbox.checked = row.autoUpdate !== false;
      automatic.append(checkbox, document.createTextNode('Update automatically after private sync while this app is open'));
      checkbox.addEventListener('change', () => perform(() => manager.setAutomatic(activeRoot, checkbox.checked), 'Saving update preference…')); body.append(automatic);
    }
  }
}
window.__inntakeOpenPublication = openPublicationDialog;
window.addEventListener('inntake-own-sync-complete', () => {
  manager.afterSync().then(result => {
    if (result?.errors?.length) {
      const message = 'A share needs attention. Open its Share menu to retry.';
      const settings = document.querySelector('#settings-open');
      if (settings) { settings.dataset.syncAttention = 'true'; settings.title = message; }
      if (document.querySelector('#share-dialog')?.open) document.querySelector('#share-dialog-status').textContent = message;
      window.dispatchEvent(new CustomEvent('inntake-publication-attention', {detail: message}));
    }
  }).catch(() => {});
});
if (new URL(location.href).searchParams.get('publication') === 'setup') {
  const draft = pending(); history.replaceState(null, '', location.pathname + location.hash);
  if (draft?.collectionName) setTimeout(() => openPublicationDialog(draft.collectionName), 600);
}

// The owner badge copies an already-published ancestor link on an explicit click.
window.__inntakeCopyPublicationLink=async rootId=>{
  const state=await manager.state(rootId);
  if(state.publication?.state!=='published'||!state.url)return false;
  try {await navigator.clipboard.writeText(state.url);return true;}
  catch {await openPublicationDialog(state.name);return false;}
};
