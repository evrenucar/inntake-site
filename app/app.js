// Browser-only entry point. The adapter is evaluated before the shared viewer.
import {workspaceAccount, invalidateWorkspaceConnection} from './workspace-owner.js';
import './viewer-storage.js';
import './viewer.js';
import './github-ui.js';
import './github-mounts.js';
import './publication-ui.js';
import {readValue} from './browser-store.js';
import {getSharedServiceClient} from './github-connect.js';
import {syncWorkspaceViaService} from './github-sync.js';

const boundServiceClient = getSharedServiceClient({workspaceAccount, invalidateWorkspaceConnection});
window.__inntakeSyncBoundWorkspace = async () => {
  const client = boundServiceClient;
  const status = await client.getStatus();
  if (!status?.binding?.bound || !status?.binding?.verified) {
    throw new Error('Connect and verify a private GitHub repository first.');
  }
  const localBinding = await readValue('state', 'sync');
  const targetKey = `${status.binding.repoFullName.toLowerCase()}#${status.binding.branch}`;
  if (localBinding?.binding && localBinding.binding !== targetKey) {
    throw new Error(`This browser library is bound to ${localBinding.binding}. Disconnect before syncing ${targetKey}.`);
  }
  const result = await syncWorkspaceViaService({
    client,
    binding: status.binding,
    automatic: false,
  });
  if (result && !result.unchanged && !result.conflicts) {
    window.dispatchEvent(new Event('inntake-library-imported'));
  }
  return result;
};

if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('./sw.js').catch(() => {});
}
