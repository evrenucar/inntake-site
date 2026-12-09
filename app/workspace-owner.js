import {exclusive, libraryView, readValue, writeValues, restoreReviewKey} from './browser-store.js';

const recordKey = 'workspace-owner-v1';
// GitHub sessions are origin-wide, even when separate libraries are open.
const epochKey = 'inntake-github-session-generation-v1';
const sessionKey = 'inntake-observed-github-session-v1';
const problem = message => Object.assign(Error(message), {code: 'workspace_owner'});
const changed = () => problem('The GitHub connection changed. Open Settings and sync again.');
const validId = value => Number.isSafeInteger(value) && value > 0;
const epoch = () => localStorage.getItem(epochKey);
export function invalidateWorkspaceConnection() {
  localStorage.setItem(epochKey, crypto.randomUUID());
}

// Status refreshes also detect session rotation performed by another tab. Store
// an irreversible fingerprint, never a CSRF token or a GitHub credential.
async function observeSession(status) {
  if (typeof status?.csrfToken !== 'string' || !status.csrfToken) return;
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(status.csrfToken));
  const session = String(status.githubUser?.id || 0) + ':' + [...new Uint8Array(bytes)].join('.');
  const previous = localStorage.getItem(sessionKey);
  if (previous !== session) {
    if (previous !== null) invalidateWorkspaceConnection();
    localStorage.setItem(sessionKey, session);
  }
}

export function createWorkspaceAccount({generation, locked, read, write, occupied, confirmAdoption}) {
  const lease = async function lease(identity, {ownerId, allowAdoption = false} = {}) {
    const started = generation();
    const status = await identity();
    const uid = status?.githubUser?.id, login = status?.githubUser?.login;
    const valid = () => {
      if (generation() !== started) throw changed();
    };
    valid();
    if (!status?.connected || !validId(uid) || typeof login !== 'string' || (ownerId !== undefined && ownerId !== uid))
      throw changed();
    const session = status.csrfToken;
    async function checkIdentity() {
      valid();
      const current = await identity();
      valid();
      if (!current?.connected || current.githubUser?.id !== uid || current.csrfToken !== session) throw changed();
    }
    let restoreId;
    await locked(async () => {
      const current = await read(recordKey);
      restoreId = await read(restoreReviewKey);
      valid();
      if (current !== undefined && current !== null) {
        if (current.ownerId !== uid) throw problem('This device library belongs to another GitHub account. Use a separate browser profile for @' + login + '.');
        if (current.restoreId === restoreId) return;
      }
      if (restoreId || await occupied()) {
        if (!allowAdoption) throw problem('To connect this existing device library, use Sync now in Settings and confirm its owner.');
        const prompt = restoreId ? 'Sync this restored backup, including notes, images and sharing settings, to @' :
          'Connect all notes, images and sharing settings in this browser profile to @';
        if (!confirmAdoption(prompt + login + '? Continue only if this is your library. Cancel keeps it on this device.'))
          throw problem('Library kept on this device. Use a separate browser profile for another account.');
      }
      await checkIdentity();
      await write(recordKey, {ownerId: uid, ...(restoreId ? {restoreId} : {})});
    });
    const check = async () => {
      valid();
      const [owner, restored] = await Promise.all([read(recordKey), read(restoreReviewKey)]);
      if (owner?.ownerId !== uid || restored !== restoreId) throw changed();
      valid();
    };
    // Check the cookie after any queue/pacing delay and again before moving
    // the branch. Intermediate blobs/trees use the same one-repository token.
    let firstWrite = true;
    check.beforeWrite = async finalRef => {
      if (firstWrite || finalRef) await checkIdentity();
      await check();
      firstWrite = false;
    };
    return check;
  };
  // Synchronous context capture does not authenticate or adopt a workspace.
  lease.generation = generation;
  return lease;
}

export function checkTokenAccount(uid) {
  const active = Number(localStorage.getItem(sessionKey)?.split(':')[0]);
  if (active && active !== uid) throw problem('This token belongs to a different account from the active GitHub sign-in. Use a separate browser profile.');
}

export const workspaceAccount = createWorkspaceAccount({
  generation: epoch, locked: exclusive, read: key => readValue('state', key),
  write: (key, value) => writeValues('state', [[key, value]]),
  occupied: async () => {
    const [view, assets, sync, pending, recovery] = await Promise.all([
      libraryView(), ...['assets','sync','githubSigninUpgrade','githubConnectionBackup'].map(key => readValue('state', key))
    ]);
    return view.raw != null || Boolean(assets || sync || pending || recovery);
  },
  confirmAdoption: message => window.confirm(message),
});

workspaceAccount.observeSession = observeSession;
