export {resolveServiceOrigin} from '../github/service-origin.js';
export {
  parseShareFragment,
  buildShareFragmentUrl,
  buildMountOpenUrl,
  buildInvitationUrl,
  stripSecretFromLocation,
  sanitizeSourceEndpoint,
  sanitizeMountDescriptor,
  readLocalMounts,
  saveLocalMountDescriptor,
  moveLocalMountDescriptor,
  removeLocalMountDescriptor,
  savePendingShareIntent,
  readPendingShareIntent,
  clearPendingShareIntent,
} from './share-mounts.js';
export {
  createShareClient,
  prepareShareLookup,
  resolveSharedItemCollection,
  loadSharedSessionState,
  createOfflineWriteQueue,
} from './share-client.js';
export {openShareModal, confirmOwnerReparent} from './share-owner-ui.js';
export {initSharedView} from './share-shell.js';
