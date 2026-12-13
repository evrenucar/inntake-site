import {buildShareFragmentUrl, buildInvitationUrl, savePendingShareIntent} from './share-mounts.js';
import {createShareClient, prepareShareLookup} from './share-client.js';

export function el(tag, className = '', text = '') {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null && text !== '') node.textContent = String(text);
  return node;
}

export function formatWhen(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? String(iso) : d.toLocaleString(undefined, {dateStyle: 'short', timeStyle: 'short'});
}

export function describeActivity(ev) {
  const who = ev?.actor?.display_label || ev?.actor?.principal_id || 'Unknown';
  const actionMap = {
    create_public_link: 'created a read link',
    revoke_public_link: 'revoked a read link',
    invite_editor: 'invited editor',
    remove_editor: 'removed editor',
    create_item: 'added item',
    update_item: 'edited item',
    add_attachment: 'added attachment',
    remove_item_from_collection: 'removed item from collection',
    reparent_collection: 'moved collection',
    rename_collection: 'renamed collection',
    register_agent: 'registered agent',
    revoke_agent: 'revoked agent',
  };
  const what = actionMap[ev?.action] || ev?.action || 'updated';
  const detail = ev?.details?.title || ev?.details?.login || ev?.details?.label || '';
  return {who, what: detail ? `${what} (${detail})` : what, when: formatWhen(ev?.timestamp)};
}

export function defaultShareBaseUrl() {
  if (typeof location === 'undefined') return 'https://inntake.app/app/shared.html';
  return new URL('./shared.html', location.href).href;
}

export async function openShareModal({
  collectionName,
  collectionId = null,
  shareClient = createShareClient(),
  isBrowserLocal = false,
  syncBoundWorkspace = null,
  onNeedConnect = null,
  onOpenSettings = null,
  shareBaseUrl = defaultShareBaseUrl(),
} = {}) {
  const dialog = document.querySelector('#share-dialog');
  const titleEl = document.querySelector('#share-dialog-title');
  const bodyEl = document.querySelector('#share-dialog-body');
  const statusEl = document.querySelector('#share-dialog-status');
  if (!dialog || !bodyEl) return;

  titleEl.textContent = `Share · ${collectionName}`;
  statusEl.textContent = isBrowserLocal ? 'Syncing bound workspace…' : 'Checking sharing access…';
  bodyEl.replaceChildren();
  if (!dialog.open) dialog.showModal();

  let activeCollectionId = collectionId;
  let lastCreatedLinkUrl = '';
  let copyInvitationButton;

  function renderAccessView(access) {
    bodyEl.replaceChildren();
    activeCollectionId = access.collection_id;
    copyInvitationButton = null;
    statusEl.textContent = '';

    const restricted = el('p', 'hint',
      access.restricted_by_default && !(access.effective?.length)
        ? 'Restricted by default · only you can see this collection until you share a link or invite an editor.'
        : `Restricted access · ${access.effective?.length || 0} active grant${access.effective?.length === 1 ? '' : 's'}`
    );
    bodyEl.append(restricted);

    const linksHeading = el('h3', '', 'Read-only links');
    const linkRow = el('div', 'share-row');
    const labelInput = el('input');
    labelInput.type = 'text';
    labelInput.maxLength = 100;
    labelInput.placeholder = 'Optional label (e.g. Review copy)';
    labelInput.setAttribute('aria-label', 'Read link label');
    const createLinkBtn = el('button', '', 'Create read link');
    createLinkBtn.type = 'button';
    linkRow.append(labelInput, createLinkBtn);
    bodyEl.append(linksHeading, linkRow);

    const createdBox = el('div', 'share-created-link');
    createdBox.hidden = !lastCreatedLinkUrl;
    if (lastCreatedLinkUrl) {
      const hint = el('p', 'hint', 'Copy this link now. It’s shown only once.');
      const urlInput = el('input');
      urlInput.type = 'text';
      urlInput.readOnly = true;
      urlInput.value = lastCreatedLinkUrl;
      urlInput.setAttribute('aria-label', 'Shareable read-only link');
      const copyBtn = el('button', 'secondary-action', 'Copy link');
      copyBtn.type = 'button';
      copyBtn.addEventListener('click', async () => {
        try {
          await navigator.clipboard.writeText(lastCreatedLinkUrl);
          statusEl.textContent = 'Share link copied.';
        } catch {
          urlInput.select();
          statusEl.textContent = 'Select and copy the link manually.';
        }
      });
      createdBox.append(hint, urlInput, copyBtn);
    }
    bodyEl.append(createdBox);

    const linkList = el('ul', 'share-list');
    for (const link of access.direct?.public_links || []) {
      const li = el('li', 'share-list-item');
      li.append(el('span', '', `${link.label || 'Read-only link'} · direct · ${formatWhen(link.created_at)}`));
      const revokeBtn = el('button', 'secondary-action delete-action', 'Revoke');
      revokeBtn.type = 'button';
      revokeBtn.addEventListener('click', async () => {
        revokeBtn.disabled = true;
        statusEl.textContent = 'Revoking read link…';
        try {
          await shareClient.revokePublicLink(link.link_id, {operation_id: crypto.randomUUID()});
          lastCreatedLinkUrl = '';
          await refreshAccess();
          statusEl.textContent = 'Read link revoked.';
        } catch (err) {
          statusEl.textContent = err.message || 'Could not revoke read link.';
          revokeBtn.disabled = false;
        }
      });
      li.append(revokeBtn);
      linkList.append(li);
    }
    for (const link of access.inherited?.public_links || []) {
      const li = el('li', 'share-list-item');
      li.append(el('span', '', `${link.label || 'Read-only link'} · inherited from ${link.source_collection_name}`));
      linkList.append(li);
    }
    if (!linkList.childElementCount) {
      linkList.append(el('li', 'hint', 'No active read-only links.'));
    }
    bodyEl.append(linkList);

    createLinkBtn.addEventListener('click', async () => {
      createLinkBtn.disabled = true;
      statusEl.textContent = 'Creating read-only link…';
      try {
        const res = await shareClient.createPublicLink(activeCollectionId, {
          label: labelInput.value.trim(),
          operation_id: crypto.randomUUID(),
        });
        if (res?.token) {
          lastCreatedLinkUrl = buildShareFragmentUrl(shareBaseUrl, activeCollectionId, res.token);
        }
        await refreshAccess();
        statusEl.textContent = 'Read-only link created.';
      } catch (err) {
        if (err.connectRequired) {
          onNeedConnect?.({collectionName, collectionId: err.pendingCollectionId || activeCollectionId});
          dialog.close();
          return;
        }
        statusEl.textContent = err.message || 'Could not create read link.';
        createLinkBtn.disabled = false;
      }
    });

    const editorsHeading = el('h3', '', 'Editors');
    const inviteForm = el('form', 'share-row');
    const loginInput = el('input');
    loginInput.type = 'text';
    loginInput.placeholder = 'GitHub username (e.g. octocat)';
    loginInput.autocapitalize = 'none';
    loginInput.spellcheck = false;
    loginInput.autocomplete = 'off';
    loginInput.required = true;
    loginInput.setAttribute('aria-label', 'Editor GitHub username');
    const inviteBtn = el('button', '', 'Invite editor');
    inviteBtn.type = 'submit';
    inviteForm.append(loginInput, inviteBtn);
    bodyEl.append(editorsHeading, inviteForm);

    const editorList = el('ul', 'share-list');
    for (const ed of access.direct?.editors || []) {
      const li = el('li', 'share-list-item');
      li.append(el('span', '', `@${ed.display_label || ed.github_user_id} · editor · direct`));
      const removeBtn = el('button', 'secondary-action delete-action', 'Remove');
      removeBtn.type = 'button';
      removeBtn.addEventListener('click', async () => {
        removeBtn.disabled = true;
        statusEl.textContent = 'Removing editor…';
        try {
          await shareClient.removeEditor(activeCollectionId, ed.github_user_id, {operation_id: crypto.randomUUID()});
          await refreshAccess();
          statusEl.textContent = 'Editor removed.';
        } catch (err) {
          statusEl.textContent = err.message || 'Could not remove editor.';
          removeBtn.disabled = false;
        }
      });
      li.append(removeBtn);
      editorList.append(li);
    }
    for (const ed of access.inherited?.editors || []) {
      const li = el('li', 'share-list-item');
      li.append(el('span', '', `@${ed.display_label || ed.github_user_id} · editor · inherited from ${ed.source_collection_name}`));
      editorList.append(li);
    }
    const hasEditors = editorList.childElementCount > 0;
    if (!hasEditors) {
      editorList.append(el('li', 'hint', 'No editors granted.'));
    }
    bodyEl.append(editorList);
    if (hasEditors) {
      const inviteUrl = buildInvitationUrl(
        shareClient.origin ? new URL('/shared.html', shareClient.origin) : shareBaseUrl,
        activeCollectionId,
      );
      copyInvitationButton = el('button', 'secondary-action', 'Copy invitation link');
      copyInvitationButton.type = 'button';
      const copyRow = el('div', 'share-row');
      const inviteInput = el('input');
      inviteInput.type = 'text';
      inviteInput.readOnly = true;
      inviteInput.hidden = true;
      inviteInput.value = inviteUrl;
      inviteInput.setAttribute('aria-label', 'Invitation link');
      copyInvitationButton.addEventListener('click', async () => {
        try {
          await navigator.clipboard.writeText(inviteUrl);
          inviteInput.hidden = true;
          statusEl.textContent = 'Invitation link copied.';
        } catch {
          inviteInput.hidden = false;
          inviteInput.focus();
          inviteInput.select();
          statusEl.textContent = 'Select and copy the invitation link.';
        }
      });
      copyRow.append(copyInvitationButton, inviteInput);
      bodyEl.append(copyRow);
    }

    inviteForm.addEventListener('submit', async event => {
      event.preventDefault();
      const login = loginInput.value.trim().replace(/^@/, '');
      if (!login) return;
      inviteBtn.disabled = true;
      statusEl.textContent = `Resolving @${login}…`;
      try {
        let resolvedUser = null;
        try {
          resolvedUser = await shareClient.resolveGitHubUser(login);
        } catch (resolveErr) {
          if (resolveErr.status === 404) throw new Error(`GitHub user "@${login}" was not found.`);
          throw resolveErr;
        }
        await shareClient.inviteEditor(activeCollectionId, {
          login: resolvedUser?.login || login,
          ...(Number.isInteger(resolvedUser?.id) ? {github_user_id: resolvedUser.id} : {}),
          operation_id: crypto.randomUUID(),
        });
        loginInput.value = '';
        await refreshAccess();
        statusEl.textContent = `Invited @${resolvedUser?.login || login} as editor.`;
        copyInvitationButton?.focus();
      } catch (err) {
        if (err.connectRequired) {
          onNeedConnect?.({collectionName, collectionId: err.pendingCollectionId || activeCollectionId});
          dialog.close();
          return;
        }
        statusEl.textContent = err.message || 'Could not invite editor.';
      } finally {
        inviteBtn.disabled = false;
      }
    });

    const agents = [...(access.direct?.agents || []), ...(access.inherited?.agents || [])];
    if (agents.length) {
      bodyEl.append(el('h3', '', 'Authorized agents'));
      const agentList = el('ul', 'share-list');
      for (const ag of agents) {
        const scope = ag.source_collection_id === activeCollectionId ? 'direct' : `inherited from ${ag.source_collection_name}`;
        agentList.append(el('li', 'share-list-item', `${ag.agent_id}${ag.label ? ` (${ag.label})` : ''} · ${ag.role} · ${scope}`));
      }
      bodyEl.append(agentList);
    }

    bodyEl.append(el('h3', '', 'Recent activity'));
    const activityList = el('ul', 'share-list share-activity-list');
    const events = [...(access.activity || [])].reverse().slice(0, 20);
    if (!events.length) {
      activityList.append(el('li', 'hint', 'No sharing activity recorded yet.'));
    } else {
      for (const ev of events) {
        const {who, what, when} = describeActivity(ev);
        activityList.append(el('li', 'share-list-item', `${who} · ${what} · ${when}`));
      }
    }
    bodyEl.append(activityList);
  }

  async function refreshAccess() {
    const access = await shareClient.getCollectionAccess(activeCollectionId);
    renderAccessView(access);
  }

  try {
    const prep = await prepareShareLookup({
      shareClient,
      collectionName,
      collectionId,
      isBrowserLocal,
      syncBoundWorkspace,
    });
    if (!prep.ready) {
      statusEl.textContent = '';
      bodyEl.append(el('p', 'hint', prep.message));
      if (prep.reason === 'connect_required' || prep.reason === 'live_not_configured') {
        savePendingShareIntent({collectionName, collectionId});
        const setupBtn = el('button', '', prep.reason === 'live_not_configured' ? 'Open GitHub settings' : 'Open GitHub setup');
        setupBtn.type = 'button';
        setupBtn.addEventListener('click', () => {
          dialog.close();
          onNeedConnect?.({collectionName, collectionId});
        });
        bodyEl.append(setupBtn);
      } else if (prep.reason === 'sync_conflict') {
        const settingsBtn = el('button', '', 'Review sync conflicts in Settings');
        settingsBtn.type = 'button';
        settingsBtn.addEventListener('click', () => {
          dialog.close();
          onOpenSettings?.();
        });
        bodyEl.append(settingsBtn);
      }
      return;
    }
    activeCollectionId = prep.collection.collection_id;
    await refreshAccess();
  } catch (err) {
    statusEl.textContent = err.message || 'Could not inspect sharing access.';
  }
}

export async function confirmOwnerReparent({
  collectionId,
  collectionName,
  oldParentName = null,
  newParentId = null,
  newParentName = null,
  shareClient = createShareClient(),
} = {}) {
  const preview = await shareClient.previewReparent(collectionId, newParentId);
  const impact = preview.audience_impact || {};
  const dialog = document.querySelector('#reparent-confirm-dialog');
  const bodyEl = document.querySelector('#reparent-confirm-body');
  const confirmBtn = document.querySelector('#reparent-confirm-save');
  const cancelBtn = document.querySelector('#reparent-confirm-cancel');
  const closeBtn = document.querySelector('#reparent-confirm-close');
  const statusEl = document.querySelector('#reparent-confirm-status');

  if (!dialog || !bodyEl || !confirmBtn || !cancelBtn) {
    throw new Error('Reparent confirmation dialog is unavailable.');
  }

  bodyEl.replaceChildren();
  statusEl.textContent = '';
  bodyEl.append(el('p', '', `Move "${collectionName}" from ${oldParentName || 'Top level'} to ${newParentName || 'Top level'}?`));

  const gained = impact.gained || [];
  const lost = impact.lost || [];
  if (!gained.length && !lost.length) {
    bodyEl.append(el('p', 'hint', 'No shared audience access changes for this move.'));
  } else {
    if (gained.length) {
      bodyEl.append(el('p', 'hint', `Will gain inherited access (${gained.length}): ${gained.map(g => `${g.label} (${g.role})`).join(', ')}`));
    }
    if (lost.length) {
      bodyEl.append(el('p', 'hint', `Will lose inherited access (${lost.length}): ${lost.map(l => `${l.label} (${l.role})`).join(', ')}`));
    }
  }

  const confirmed = await new Promise(resolve => {
    function cleanup(result) {
      confirmBtn.removeEventListener('click', onConfirm);
      cancelBtn.removeEventListener('click', onCancel);
      closeBtn?.removeEventListener('click', onCancel);
      dialog.removeEventListener('cancel', onCancel);
      if (dialog.open) dialog.close();
      resolve(result);
    }
    const onConfirm = () => cleanup(true);
    const onCancel = () => cleanup(false);
    confirmBtn.addEventListener('click', onConfirm);
    cancelBtn.addEventListener('click', onCancel);
    closeBtn?.addEventListener('click', onCancel);
    dialog.addEventListener('cancel', onCancel);
    dialog.showModal();
  });

  if (!confirmed) return {cancelled: true};
  const result = await shareClient.confirmReparent(collectionId, {
    new_parent_id: newParentId,
    hierarchy_revision: preview.hierarchy_revision,
    confirm: true,
    confirmation_token: preview.confirmation_token,
    operation_id: crypto.randomUUID(),
  });
  return {cancelled: false, preview, result};
}
