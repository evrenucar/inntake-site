import {mounted, notifyConnectionChange, notifySyncOptions, readValue, writeValues} from '../storage/browser-store.js';
import {workspaceAccount, invalidateWorkspaceConnection} from '../storage/workspace-owner.js';
import {syncWorkspace, syncWorkspaceViaService} from './github-sync.js';
import {autoSync} from './github-schedule.js';
import {getSharedServiceClient, mountGitHubConnect} from './github-connect.js';
import {createConnectionUpgrade} from './github-upgrade.js';
import {renderSyncConflict} from './sync-conflicts.js';

const panel = document.querySelector('#github-sync-panel');
const connectRoot = panel.querySelector('.github-connect-root');
const tokenFallback = panel.querySelector('.github-token-fallback');
const repo = panel.querySelector('[name=repository]');
const branch = panel.querySelector('[name=branch]');
const token = panel.querySelector('[name=token]');
const remember = panel.querySelector('[name=remember]');
const automatic = panel.querySelector('[name=automatic]');
const forget = panel.querySelector('#github-forget');
const run = panel.querySelector('#github-sync-now');
const status = panel.querySelector('[role=status]');
const choices = panel.querySelector('.github-conflicts');
let resolutions = Object.create(null);
let connected = false, sessionToken = '', busy = false;
let bound = false, dirty = false, issue = '', transferring = false;
let serviceModeActive = false, serviceAvailable = false, upgrading = false, upgradeReady = false;
const upgradeActions = document.createElement('div');
upgradeActions.className = 'github-sync-actions';
upgradeActions.hidden = true;
const upgradeButton = document.createElement('button');
upgradeButton.type = 'button';
upgradeButton.textContent = 'Switch to GitHub sign-in';
const cancelUpgrade = document.createElement('button');
cancelUpgrade.type = 'button';
cancelUpgrade.className = 'secondary-action';
cancelUpgrade.textContent = 'Cancel switch';
const downloadUpgrade = document.createElement('button');
downloadUpgrade.type = 'button';
downloadUpgrade.className = 'secondary-action';
downloadUpgrade.textContent = 'Download backup';
const confirmUpgrade = document.createElement('button');
confirmUpgrade.type = 'button';
confirmUpgrade.textContent = 'Connect this device';
upgradeActions.append(upgradeButton, confirmUpgrade, cancelUpgrade, downloadUpgrade);
connectRoot?.before(upgradeActions);
const upgrade = createConnectionUpgrade({
  read: key => readValue('state', key),
  write: entries => writeValues('state', entries),
  backup: async () => {
    const response = await window.inntakeLocalFetch('/api/backup.zip');
    if (!response.ok) throw new Error('Could not back up this device. Nothing changed.');
    return response.blob();
  },
});
function renderUpgrade() {
  upgradeActions.hidden = !serviceAvailable || (!bound && !upgrading);
  connectRoot.hidden = !serviceModeActive;
  const hint = panel.querySelector('.github-broker-hint');
  if (hint) hint.hidden = serviceAvailable || bound || serviceModeActive;
  confirmUpgrade.hidden = !upgrading || upgradeReady || !serviceController?.getStatus()?.binding?.verified;
  upgradeButton.hidden = upgrading;
  upgradeButton.disabled = busy;
  cancelUpgrade.disabled = Boolean(serviceController?.isBusy());
  confirmUpgrade.disabled = Boolean(serviceController?.isBusy());
  cancelUpgrade.hidden = !upgrading;
  downloadUpgrade.hidden = !upgrading;
  if (tokenFallback) tokenFallback.open = !upgrading && (connected || bound);
}

function renderSyncState() {
  if (serviceModeActive && !connected) return;
  let state = '';
  if (issue) state = issue;
  else if (!bound) state = 'local';
  else if (!connected) state = 'auth';
  else if (!navigator.onLine) state = 'offline';
  else if (transferring) state = 'syncing';
  else if (!automatic.checked && dirty) state = 'paused';
  else state = dirty ? 'pending' : 'synced';
  window.dispatchEvent(new CustomEvent('inntake-sync-state', {detail:state}));
}
const report = message => { status.textContent = message; };
const settingsButton = document.querySelector('#settings-open');
function attention(message) {
  settingsButton.dataset.syncAttention = message ? 'true' : 'false';
  settingsButton.title = message;
}
const showTime = iso => new Date(iso).toLocaleString(undefined, {dateStyle:'short', timeStyle:'short'});

async function saveCredential(secret) {
  // A non-extractable, origin-local key keeps the stored record from containing
  // a reusable plaintext token. Same-origin app code can still use the token.
  const key = await crypto.subtle.generateKey({name:'AES-GCM', length:256}, false, ['encrypt','decrypt']);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = await crypto.subtle.encrypt({name:'AES-GCM', iv}, key, new TextEncoder().encode(secret));
  await writeValues('state', [['githubCredential', {key, iv, ciphertext}]]);
}
async function restoreConnection() {
  const [state, credential, options, pending] = await Promise.all(['sync','githubCredential','githubOptions','syncDirty'].map(key => readValue('state',key)));
  const upgradeState = await upgrade.pending();
  upgrading = Boolean(upgradeState);
  upgradeReady = Boolean(upgradeState?.readyTarget);
  const isPatBinding = Boolean(state && state.mode !== 'service');
  bound = isPatBinding;
  dirty = pending !== false && (bound || !!pending);
  issue = '';
  if (isPatBinding) {
    repo.value = state.repo; repo.readOnly = true;
    branch.value = state.branch; branch.readOnly = true;
    report('Last synced ' + showTime(state.timestamp));
  } else if (mounted === null) {
    repo.readOnly = false;
    branch.readOnly = false;
  }
  automatic.checked = options?.automatic !== false;
  remember.checked = !!credential;
  if (credential) {
    sessionToken = new TextDecoder().decode(await crypto.subtle.decrypt({name:'AES-GCM', iv:credential.iv}, credential.key, credential.ciphertext));
  } else sessionToken = '';
  connected = isPatBinding && !!sessionToken && !upgrading;
  serviceModeActive = state?.mode === 'service' || (serviceAvailable && (upgrading || (!connected && !bound)));
  forget.hidden = !connected;
  renderUpgrade();
  renderSyncState();
  if (connected) scheduler.resume(); else scheduler.stop();
}
function showConflicts(conflicts) {
  issue = 'conflict';
  attention('Review sync conflicts in Settings');
  report('Some edits overlap. Review them, choose what to keep, then Sync now.');
  resolutions = Object.create(null);
  choices.replaceChildren();
  for (const conflict of conflicts) {
    choices.append(renderSyncConflict(conflict,{onChange:side=>{resolutions[conflict.key]={pair:conflict.pair,side};}}));
  }
}
async function options() {
  await writeValues('state', [['githubOptions', {automatic:automatic.checked}]]);
}
async function perform(manual, {forceCheck = false} = {}) {
  if (busy) return {pending:true};
  if (!navigator.onLine) { report('Offline · changes saved on this device'); return; }
  busy = true; run.disabled = true;
  try {
    const currentState = await readValue('state', 'sync');
    if (currentState?.mode === 'service') {
      report('Disconnect the GitHub App repository above before syncing with a personal access token.');
      return {pause: true};
    }
    const secret = (manual && token.value.trim()) || sessionToken;
    const progress = (message, detail) => {
      transferring = true; renderSyncState(); report(message);
      if (detail) window.dispatchEvent(new CustomEvent('inntake-sync-progress', {detail}));
    };
    const result = await syncWorkspace({repo:repo.value, branch:branch.value.trim(), token:secret, report:progress, resolutions, automatic:!manual, forceCheck});
    choices.replaceChildren();
    if (result.conflicts) { showConflicts(result.conflicts); return {pause:true}; }
    if (result.retry) { dirty = true; return {pending:true}; }
    dirty = !!(await readValue('state', 'syncDirty'));
    bound = true; issue = '';
    resolutions = Object.create(null);
    if (manual) {
      sessionToken = secret;
      if (remember.checked) await saveCredential(secret);
      else await writeValues('state', [['githubCredential', null]]);
      token.value = '';
      connected = true; forget.hidden = false;
      repo.readOnly = true; branch.readOnly = true;
      await options();
    }
    attention('');
    if (!result.unchanged && result.localChanged !== false) window.dispatchEvent(new Event('inntake-library-imported'));
    window.dispatchEvent(new Event('inntake-own-sync-complete'));
    report(result.unchanged ? 'Up to date' : 'Synced ' + result.items + (result.items === 1 ? ' item · ' : ' items · ') + showTime(result.timestamp));
    return result;
  } catch (err) {
    if (err.code === 'workspace_owner') { issue = 'workspace'; report(err.message); return {pause:true}; }
    if (err.authRequired || err.status === 401 || err.status === 403) {
      issue = 'auth';
      attention('Reconnect to GitHub in Settings');
      report('Reconnect to GitHub in Settings. Your edits are saved.');
      return {pause:true};
    }
    issue = navigator.onLine ? 'waiting' : 'offline';
    if (manual) report(err.message || 'Could not sync. Your edits are saved.');
    else report('Changes saved on this device · retrying sync');
    throw err;
  } finally { busy = false; transferring = false; run.disabled = false; renderSyncState(); renderUpgrade(); }
}
const scheduler = autoSync({
  available:() => connected && automatic.checked && navigator.onLine && !document.hidden,
  work:() => perform(false)
});
async function manualSync() {
  scheduler.stop();
  try {
    const result = await perform(true);
    if (result?.pause) scheduler.pause(); else scheduler.resume(result?.pending ? 1200 : 45000, {resetBackoff: true});
  } catch { scheduler.schedule(15000); }
}
if (mounted !== null) { repo.value = mounted; repo.readOnly = true; }
restoreConnection().catch(() => { issue = 'auth'; renderSyncState(); report('Reconnect to GitHub to sync this library.'); });
run.addEventListener('click', manualSync);
window.addEventListener('inntake-sync-retry', () => {
  if (serviceModeActive && serviceController) serviceController.manualSync();
  else manualSync();
});
window.addEventListener('inntake-draft-input', scheduler.typing);
window.addEventListener('inntake-local-edit', event => { dirty = true; renderSyncState(); scheduler.edited(event); });
window.addEventListener('inntake-other-tab-synced', async () => {
  dirty = !!(await readValue('state', 'syncDirty'));
  if (connected && !dirty) issue = '';
  renderSyncState();
});
window.addEventListener('online', () => { if (issue === 'offline') issue = ''; renderSyncState(); scheduler.schedule(); });
window.addEventListener('offline', () => { scheduler.stop(); renderSyncState(); if (connected) report('Offline · changes saved on this device'); });
document.addEventListener('visibilitychange', () => { if (document.hidden) scheduler.stop(); else scheduler.schedule(); });
window.addEventListener('pageshow', () => scheduler.schedule());
automatic.addEventListener('change', async () => { await options(); renderSyncState(); notifySyncOptions(); scheduler.schedule(); });
window.addEventListener('inntake-sync-options', async () => {
  automatic.checked = (await readValue('state','githubOptions'))?.automatic !== false;
  renderSyncState(); scheduler.schedule();
});
remember.addEventListener('change', async () => {
  if (!remember.checked) await writeValues('state', [['githubCredential',null]]);
  else if (connected && sessionToken) await saveCredential(sessionToken);
});
forget.addEventListener('click', async () => {
  invalidateWorkspaceConnection();
  connected = false; scheduler.stop(); sessionToken = ''; token.value = ''; remember.checked = false;
  await writeValues('state', [['githubCredential', null], ['githubOptions',{automatic:automatic.checked}]]);
  notifyConnectionChange();
  issue = ''; renderSyncState(); attention(''); forget.hidden = true; report('Disconnected on this device.');
});
window.addEventListener('inntake-connection-changed', () => { scheduler.stop(); restoreConnection().catch(() => {}); });

let serviceController;
// Reuse Sync now's transfer path without touching the token form, saved
// credentials, automatic schedule, connection setup or conflict decisions.
window.__inntakeRefreshGitHub = () => {
  if (upgrading) return {pause:true};
  if (serviceModeActive) return serviceController?.refreshConnected() ?? null;
  if (!connected || !bound) return null;
  if (busy) return {pending:true};
  if (['auth','workspace','conflict'].includes(issue)) return {pause:true};
  return perform(false, {forceCheck:true});
};
async function refreshConnection() {
  await restoreConnection();
  await serviceController?.refresh();
  renderUpgrade();
}
upgradeButton.addEventListener('click', async () => {
  if (busy) return;
  scheduler.stop();
  upgradeButton.disabled = true;
  try {
    await upgrade.begin();
    notifyConnectionChange();
    await refreshConnection();
  } catch (error) {
    report(error.message || 'Could not back up this device. Nothing changed.');
    if (connected) scheduler.resume();
  } finally { upgradeButton.disabled = false; }
});
cancelUpgrade.addEventListener('click', async () => {
  if (serviceController?.isBusy()) return;
  try {
    await upgrade.cancel();
    notifyConnectionChange();
    await refreshConnection();
  } catch (error) { report(error.message || 'Could not cancel the switch.'); }
});
downloadUpgrade.addEventListener('click', async () => {
  const record = await upgrade.pending();
  if (!record?.zip) return;
  const url = URL.createObjectURL(record.zip);
  const link = document.createElement('a');
  link.href = url;
  link.download = 'inntake-before-sign-in.zip';
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 30000);
});
confirmUpgrade.addEventListener('click', async () => {
  try {
    await upgrade.prepare(serviceController.getStatus()?.binding, true);
    await restoreConnection();
    await serviceController.manualSync();
  } catch (error) { report(error.message || 'Could not connect this device.'); }
});
const serviceClient = getSharedServiceClient({workspaceAccount, invalidateWorkspaceConnection});
if (connectRoot) {
  serviceController = mountGitHubConnect(connectRoot, {
    client: serviceClient,
    mode: 'browser',
    isEnabled: () => serviceModeActive && !connected && (!upgrading || upgradeReady),
    syncBrowserLibrary: syncWorkspaceViaService,
    onSyncImported: () => window.dispatchEvent(new Event('inntake-library-imported')),
    readLocalBinding: () => readValue('state', 'sync'),
    writeLocalBinding: async value => {
      if (value === null && await upgrade.pending()) await upgrade.cancel();
      else await writeValues('state', [['sync', value]]);
      serviceModeActive = value?.mode === 'service' || (serviceAvailable && !connected && !bound);
      notifyConnectionChange();
    },
    readAutoOption: async () => (await readValue('state', 'githubOptions'))?.automatic !== false,
    writeAutoOption: async value => {
      await writeValues('state', [['githubOptions', {automatic: value}]]);
      notifySyncOptions();
    },
    readSyncDirty: () => readValue('state', 'syncDirty'),
    prepareBrowserBinding: async (binding, confirmed) => {
      await upgrade.prepare(binding, confirmed);
      await restoreConnection();
    },
    canReplaceLocalBinding: async () => Boolean(await upgrade.pending()),
    onStatusChange: () => renderUpgrade(),
    onConnectionChanged: notifyConnectionChange,
    onSyncComplete: async () => {
      window.dispatchEvent(new Event('inntake-own-sync-complete'));
      const wasUpgrading = Boolean(await upgrade.pending());
      await upgrade.complete();
      await restoreConnection();
      if (wasUpgrading) notifyConnectionChange();
    },
    onSetupCancelled: async () => {
      await upgrade.cancel();
      await restoreConnection();
      notifyConnectionChange();
    },
    onServiceAvailability: (available, health) => {
      serviceAvailable = available;
      window.dispatchEvent(new CustomEvent('inntake-service-capabilities', {detail: {
        collectionSharing: available && health?.collectionSharing !== false,
        linkPreviews: available && health?.linkPreviews === true,
        publicPlaylistRelay: available && health?.publicPlaylistRelay === true,
      }}));
      serviceModeActive = (available || serviceModeActive) && (upgrading || (!connected && !bound));
      renderUpgrade();
    },
  });
  serviceController?.refresh().catch(() => {});
  window.addEventListener('inntake-connection-changed', () => { serviceController?.refresh().catch(() => {}); });
}
