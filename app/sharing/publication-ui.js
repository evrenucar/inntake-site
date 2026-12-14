import {exclusive, libraryView, namespace, readValue, writeThumbnail} from '../storage/browser-store.js';
import {load, save} from '../storage/library-schema.js';
import {getSharedServiceClient as createServiceClient} from '../github/github-service-client.js';
import {createDrivePublishing} from './drive-publication.js';
import {createPublicationManager} from './public-publishing.js';
import {workspaceAccount,invalidateWorkspaceConnection} from '../storage/workspace-owner.js';
import {createPublicationPreviewSession} from './publication-thumbnails.js';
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
let openSequence = 0;
const copyUrls = new WeakMap();
function copyButton(url, body, status, pending = false) {
  const copy = node('button', pending ? 'Copy link now' : 'Copy link', 'secondary-action');
  const sequence = openSequence;
  copyUrls.set(copy, url);
  copy.type = 'button';
  copy.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(url);
      if (sequence !== openSequence) return;
      if (pending) copy.textContent = 'Link copied';
      else status.textContent = 'Link copied.';
    } catch {
      if (sequence !== openSequence || ![...body.querySelectorAll('button')].some(button => copyUrls.get(button) === url)) return;
      let field = body.querySelector('.publication-copy-link');
      if (!field) {
        field = node('textarea', undefined, 'publication-copy-link');
        field.readOnly = true;
        field.setAttribute('aria-label', 'Full share link');
        body.append(field);
      }
      field.value = url;
      field.focus();
      field.select();
      if (pending && body.contains(copy)) copy.textContent = 'Copy the selected link';
      else status.textContent = 'Copy the selected link.';
    }
  });
  return copy;
}
let progressLabel='',progressStarted=0;
function publicationProgress({phase,label,rootId,url}) {
  if(!busy || rootId && rootId!==activeRoot)return;
  progressLabel=label;
  if(phase==='link-ready'&&url){
    const body=document.querySelector('#share-dialog-body');
    if(body && !body.querySelector('.publication-early-link')){
      const wrap=node('div',undefined,'publication-early-link');
      const hint=node('p','You can copy now. Wait for Published before sending the link.','hint');
      wrap.append(hint,copyButton(url,body,document.querySelector('#share-dialog-status'),true));
      body.prepend(wrap);
    }
  }
  paintProgress();
}
function paintProgress() {
  if(!busy)return;
  const seconds=Math.floor((Date.now()-progressStarted)/1000);
  const status=document.querySelector('#share-dialog-status');
  if(status)status.textContent=progressLabel+(seconds>=5?' · '+seconds+'s':'');
}
const baseUrl = new URL('../share/', location.href).href;
async function readAsset(path) {
  const index = await readValue('state', 'assets');
  const id = index?.pending?.[path] || index?.paths?.[path];
  return id ? await readValue('blobs', id) || null : null;
}
const createPreviewSession = ({assertCurrent}) => createPublicationPreviewSession({
  assertCurrent, readCached:key => readValue('state',key), writeCached:writeThumbnail,
});
let drivePublishing;
export function configureDrivePublishing(provider) {
  if (provider) drivePublishing = createDrivePublishing({provider, baseUrl, readLibrary, updateLibrary, readAsset, createPreviewSession});
}
const manager = createPublicationManager({
  broker: client, readLibrary, updateLibrary, presentation:true, onProgress:publicationProgress,
  createPreviewSession,
  readAsset, baseUrl,
  syncPrivate: async () => {
    const result = await window.__inntakeSyncBoundWorkspace?.();
    if (!result || result.conflicts || result.retry || result.pause) throw Error('Sync your private library before publishing. Resolve any sync conflicts in Settings.');
    return result;
  },
});
let busy = false, activeRoot = null;
function remember(value) { try { sessionStorage.setItem(pendingKey, JSON.stringify(value)); } catch {} }
function forget() { try { sessionStorage.removeItem(pendingKey); } catch {} }
function pending() { try { return JSON.parse(sessionStorage.getItem(pendingKey)); } catch { return null; } }
function safeGitHub(value) { try { const url = new URL(value); return url.protocol === 'https:' && url.hostname === 'github.com' && !url.username && !url.password ? url.href : ''; } catch { return ''; } }
export async function openPublicationDialog(collectionName, provider, openEditors) {
  const dialog = document.querySelector('#share-dialog'), body = document.querySelector('#share-dialog-body'), status = document.querySelector('#share-dialog-status');
  if (!dialog || busy) return;
  const sequence = ++openSequence;
  const current = () => sequence === openSequence;
  dialog.dispatchEvent?.(new CustomEvent('inntake-share-collection', {detail: collectionName}));
  let renderedPublicationState=null, verifiedLibrary=false;
  body.replaceChildren(); status.textContent = 'Checking sharing settings…';
  document.querySelector('#share-dialog-title').textContent = 'Share ' + collectionName;
  if (!dialog.open) dialog.showModal();
  function renderConnectPrompt() {
    body.replaceChildren();
    body.append(node('p', 'Share this collection and all its subcollections as an unlisted link. Anyone with the full link can read it.', 'hint'));
    body.append(node('p', 'Connect GitHub Sync in Settings to share collections. Your private library sync keeps sharing settings available on your other devices.'));
    body.append(button('Connect GitHub', async () => {
      remember({collectionName}); dialog.close();
      const settings = document.querySelector('#settings-dialog'), panel = document.querySelector('#github-sync-panel');
      if (settings && !settings.open) settings.showModal();
      settings?.dispatchEvent?.(new CustomEvent('inntake-settings-section', {detail: 'sync'}));
      if (panel) { panel.hidden = false; panel.open = true; panel.scrollIntoView?.({block: 'nearest'}); }
    }, 'Opening GitHub connection…'));
    status.textContent = '';
  }
  try {
    if (drivePublishing && (provider === 'gdrive' || (!provider && drivePublishing.canPublish()))) {
      await renderDrive();
      return;
    }
    const root = await manager.ensureRoot(collectionName);
    if (!current()) return;
    activeRoot = root;
    await render();
  }
  catch (error) {
    if (!current()) return;
    if (error?.authRequired || error?.status === 401 || error?.status === 404) {
      renderConnectPrompt();
      return;
    }
    if (error?.code === 'workspace_owner' && !/another GitHub account/i.test(String(error.message || ''))) {
      let privateStatus = null;
      try { privateStatus = await client.getStatus(); }
      catch (statusError) {
        if (!current()) return;
        if (!statusError?.authRequired && statusError?.status !== 401 && statusError?.status !== 404) {
          status.textContent = 'Connection unavailable. Your sharing settings are saved.';
          return;
        }
      }
      if (!current()) return;
      if (!privateStatus?.connected || !privateStatus?.binding?.bound || !privateStatus.binding.verified) {
        renderConnectPrompt();
        return;
      }
    }
    status.textContent = error.message || 'Could not open sharing settings.';
  }
  async function renderDrive() {
    const library = await readLibrary();
    const rootId = library.settings.collectionIds[collectionName];
    const row = (await drivePublishing.list(library)).find(entry => entry.rootId === rootId);
    if (!current()) return;
    body.replaceChildren();
    body.append(node('p', 'Share an encrypted copy on Google Drive. Anyone with the full link can read the active items and images in this collection and its subcollections.', 'hint'));
    body.append(node('p', 'When you publish or update, this browser checks YouTube for missing video thumbnails.', 'hint'));
    body.append(node('p', 'Updates are manual. Manage this link in this browser or remove the shared file in Drive. Stopping cannot recall saved copies.', 'hint'));
    status.textContent = row?.publishedAt ? 'Published · ' + new Date(row.publishedAt).toLocaleString() : '';
    const actions = node('div', undefined, 'publication-actions');
    function action(label, work) {
      const el = node('button', label, 'secondary-action');
      el.type = 'button';
      el.addEventListener('click', async () => {
        if (busy) return;
        busy = true;
        status.textContent = 'Updating Google Drive…';
        body.querySelectorAll('button').forEach(button => { button.disabled = true; });
        try { await work(); await renderDrive(); }
        catch (error) {
          try { await renderDrive(); } catch {}
          status.textContent = error.authRequired ? 'Reconnect Google Drive in Settings → Sync.' : error.message || 'Could not update this share.';
        } finally {
          busy = false;
          body.querySelectorAll('button').forEach(button => { button.disabled = false; });
        }
      });
      return el;
    }
    if (row?.url) actions.append(copyLink(row));
    if (drivePublishing.canPublish()) {
      actions.append(action(row?.url ? 'Update' : row ? 'Retry publishing' : 'Publish on Google Drive',
        () => drivePublishing.publish(collectionName, rootId)));
    } else body.append(node('p', 'Reconnect Google Drive in Settings → Sync to update the link.', 'hint'));
    if (row) actions.append(action('Stop sharing', () => drivePublishing.stop(rootId)));
    const github = node('button', 'Use GitHub instead', 'secondary-action');
    github.type = 'button';
    github.addEventListener('click', () => openPublicationDialog(collectionName, 'github', openEditors));
    body.append(actions, github);
  }
  async function perform(work, message) {
    if (busy) return;
    busy = true; progressLabel=message;progressStarted=Date.now();paintProgress();
    const elapsedTimer=setInterval(paintProgress,1000);
    body.querySelectorAll('button,input,select').forEach(el => { el.disabled = true; });
    try {
      const result = await work();
      // The completed publish already verified the binding and final private
      // sync. Keep the link available without another trip to the service.
      await render({confirmed: result?.publication?.state === 'published' && result.url ? result : null});
    }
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
  function copyLink(state) {
    return copyButton(state.url, body, status);
  }
  function savedState(state,retry=true) {
    status.textContent='Connection unavailable. Your sharing settings are saved.';
    if(state.binding)body.append(node('p','Publishing to '+state.binding.repoFullName,'hint'));
    if(state.publication?.state==='published'&&state.url)body.append(copyLink(state));
    if(retry)body.append(button('Retry',async()=>{},'Checking sharing settings…'));
  }
  async function render(options = {}) {
    await renderPublication(options);
    if (!current() || !openEditors || !verifiedLibrary || options.localOnly) return;
    const editors = node('button', 'Editors & activity', 'secondary-action share-editors');
    editors.type = 'button';
    editors.addEventListener('click', async () => {
      if (busy || !current()) return;
      const root = activeRoot;
      ++openSequence;
      try { await openEditors(root); }
      catch { status.textContent = 'Could not open collaborator controls. Try again.'; }
    });
    body.append(editors);
  }
  async function renderPublication({localOnly=false,confirmed=null}={}) {
    const manualCopy = confirmed && body.querySelector('.publication-copy-link');
    body.replaceChildren(); status.textContent = 'Checking sharing settings…';
    let state = confirmed || await manager.state(activeRoot);
    if (!current()) return;
    renderedPublicationState=state.publication?.state||null;
    body.append(node('p', 'Share this collection and all its subcollections as an unlisted link. Anyone with the full link can read it.', 'hint'));
    body.append(node('p', 'Stopping or rotating removes the current link for future access. Saved copies and Git history cannot be recalled.', 'hint'));
    if(localOnly){savedState(state,false);return;}
    if (confirmed && validPublicationBinding(confirmed.binding)) {
      renderActions(state, confirmed.binding);
      if (manualCopy?.value === state.url) {
        body.append(manualCopy);
        manualCopy.focus();
        manualCopy.select();
      }
      return;
    }
    let privateStatus;
    try { privateStatus = await client.getStatus(); }
    catch (error) { if (current() && !error.authRequired && error.status !== 401) {savedState(state);return;} }
    if (!current()) return;
    verifiedLibrary = Boolean(privateStatus?.binding?.bound && privateStatus.binding.verified);
    if (!verifiedLibrary) {
      renderConnectPrompt();
      return;
    }
    let service;
    try { service = await client.getPublicationStatus(); }
    catch (error) {
      if (!current()) return;
      if (!error.authRequired && error.status !== 401) {savedState(state);return;}
      body.append(node('p', 'Sign in again to continue sharing. Your library and publishing repository are saved.'));
      body.append(button('Connect GitHub', async () => {
        remember({collectionName});
        const start = await client.startConnect({mode: 'use_existing', returnTo: location.pathname + '?publication=setup'}), url = safeGitHub(start.authorizeUrl);
        if (!url) throw Error('Could not start GitHub sign-in. Try again from Settings.');
        location.assign(url);
      }, 'Connecting GitHub…'));
      status.textContent = '';
      return;
    }
    if (!current()) return;
    if (!validPublicationBinding(service?.binding)) {
      if(validPublicationBinding(state.binding)&&state.binding.ownerId===service?.githubUser?.id){
        body.append(node('p','Reconnect your publishing repository: '+state.binding.repoFullName,'hint'));
        body.append(button('Reconnect publishing',()=>manager.setup('existing',state.binding.repoFullName),'Checking repository access…'));
        status.textContent='';return;
      }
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
    if (current()) renderActions(state, service.binding);
  }
  function renderActions(state, binding) {
    const row = state.publication;
    body.append(node('p', 'Publishing to ' + binding.repoFullName, 'hint'));
    if (row?.state === 'published') {
      status.textContent = 'Published' + (row.publishedAt ? ' · ' + new Date(row.publishedAt).toLocaleString() : '');
      const actions = node('div', undefined, 'publication-actions');
      const copy = copyLink(state);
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
  if (draft?.collectionName) setTimeout(() => openPublicationDialog(draft.collectionName, 'github'), 600);
}

// The owner badge copies an already-published ancestor link on an explicit click.
window.__inntakeCopyPublicationLink=async rootId=>{
  const state=await manager.state(rootId);
  if(state.publication?.state!=='published'||!state.url)return false;
  try {await navigator.clipboard.writeText(state.url);return true;}
  catch {await openPublicationDialog(state.name);return false;}
};
window.__inntakeListPublications=async()=>{
  const library=await readLibrary();
  const config=library.settings?.publications;
  const shares=config?.shares||{};
  const rows=[];
  for (const [rootId, row] of Object.entries(shares)) {
    const state=await manager.state(rootId);
    rows.push({
      rootId,
      provider: 'github', name: state.name || '(Deleted collection)',
      state: row.state,
      url: state.url || '',
      publishedAt: row.publishedAt || null,
      autoUpdate: row.autoUpdate !== false,
      repoFullName: state.binding?.repoFullName || '',
    });
  }
  if (drivePublishing) rows.push(...await drivePublishing.list(library));
  return rows;
};
window.__inntakeStopPublication=async (rootId, provider)=>{
  if (provider === 'gdrive') return drivePublishing.stop(rootId);
  await manager.stop(rootId);
  return manager.state(rootId);
};
