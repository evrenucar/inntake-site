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

// The direct service records a method and route. The local service already
// supplies action names. Both describe the same operations.
function activityAction(action) {
  const match = /^(POST|PATCH|DELETE) \/api\/share\/(?:(?:editor|agent)\/)?(?:collections\/[^/]+\/)?(public-links|editors|agents|items|reparent)(?:\/[^/]+)?(?:\/(attachments|membership))?$/.exec(action);
  if (!match) return action;
  const [, method, resource, child] = match;
  return ({
    'POST public-links': 'create_public_link', 'DELETE public-links': 'revoke_public_link',
    'POST editors': 'invite_editor', 'DELETE editors': 'remove_editor',
    'POST agents': 'register_agent', 'DELETE agents': 'revoke_agent',
    'POST items': 'create_item', 'PATCH items': 'update_item',
    'POST attachments': 'add_attachment', 'DELETE membership': 'remove_item_from_collection',
    'POST reparent': 'reparent_collection',
  })[method + ' ' + (child || resource)];
}

function activityActor(actor, access, ownerId) {
  const label = actor?.display_label || actor?.principal_id || '';
  const account = /^github:(\d+)$/.exec(label)?.[1];
  if (account) {
    if (account === String(ownerId)) return 'You';
    const editor = [...(access.direct?.editors || []), ...(access.inherited?.editors || [])]
      .find(row => String(row.github_user_id) === account);
    return editor?.display_label ? '@' + editor.display_label.replace(/^@/, '') : 'GitHub user #' + account;
  }
  if (label.startsWith('agent:')) {
    const agent = [...(access.direct?.agents || []), ...(access.inherited?.agents || [])]
      .find(row => row.agent_id === label.slice(6));
    return agent?.label ? 'Agent ' + agent.label : 'An agent';
  }
  return label || 'A collaborator';
}

export function describeActivity(ev, access = {}, ownerId = null) {
  const who = activityActor(ev?.actor, access, ownerId);
  const actionMap = {
    create_public_link: 'created a read-only link',
    revoke_public_link: 'revoked a read-only link',
    invite_editor: 'invited an editor',
    remove_editor: 'removed an editor',
    create_item: 'added an item',
    update_item: 'edited an item',
    add_attachment: 'added an attachment',
    remove_item_from_collection: 'removed an item from the collection',
    reparent_collection: 'moved the collection',
    rename_collection: 'renamed the collection',
    register_agent: 'added an agent',
    revoke_agent: 'removed an agent',
  };
  const action = activityAction(ev?.action);
  const what = Object.hasOwn(actionMap, action) ? actionMap[action] : 'updated the collection';
  const detail = ev?.details?.title || ev?.details?.login || ev?.details?.label || '';
  return {who, what: detail ? what + ' (' + detail + ')' : what, when: formatWhen(ev?.timestamp || ev?.created_at)};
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
  const container = document.querySelector('#share-dialog-body');
  if (!dialog || !container) return;

  // An older request finishing after a different collection was opened must
  // only update the detached view it belongs to.
  const bodyEl = el('div', 'share-access'), statusEl = el('span');
  container.replaceChildren(bodyEl);
  document.querySelector('#share-dialog-status').replaceChildren(statusEl);
  dialog.dispatchEvent(new CustomEvent('inntake-share-collection', {detail: collectionName}));
  titleEl.textContent = `Editors & activity · ${collectionName}`;
  statusEl.textContent = isBrowserLocal ? 'Syncing your library…' : 'Checking sharing access…';
  if (!dialog.open) dialog.showModal();

  let activeCollectionId = collectionId;
  let ownerId, linksExpanded = false;
  let lastCreatedLinkUrl = '';
  let copyInvitationButton;

  function renderAccessView(access) {
    bodyEl.replaceChildren();
    if (access.collection_id !== activeCollectionId) throw Error('This collection changed. Reopen sharing to continue.');
    copyInvitationButton = null;
    statusEl.textContent = '';

    const links = el('details', 'share-live-links');
    const linksHeading = el('summary', '', 'Live read-only links');
    links.append(linksHeading, el('p', 'hint', 'Anyone with a live link can read this collection and its subcollections as they change. Manage published copies separately in Share.'));
    const linkRow = el('div', 'share-row');
    const labelInput = el('input');
    labelInput.type = 'text';
    labelInput.maxLength = 100;
    labelInput.placeholder = 'Optional label (e.g. Review copy)';
    labelInput.setAttribute('aria-label', 'Read link label');
    const createLinkBtn = el('button', '', 'Create read link');
    createLinkBtn.type = 'button';
    linkRow.append(labelInput, createLinkBtn);
    links.append(linkRow);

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
    links.append(createdBox);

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
    links.append(linkList);
    links.open = Boolean(lastCreatedLinkUrl) || linksExpanded;
    links.addEventListener('toggle', () => { if (links.isConnected) linksExpanded = links.open; });

    createLinkBtn.addEventListener('click', async () => {
      createLinkBtn.disabled = true;
      statusEl.textContent = 'Creating read-only link…';
      try {
        const res = await shareClient.createPublicLink(activeCollectionId, {
          label: labelInput.value.trim(),
          operation_id: crypto.randomUUID(),
        });
        if (res?.token) {
          lastCreatedLinkUrl = buildShareFragmentUrl(shareBaseUrl, activeCollectionId, res.token, access.source_library_id);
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
    loginInput.placeholder = 'GitHub username';
    loginInput.autocapitalize = 'none';
    loginInput.spellcheck = false;
    loginInput.autocomplete = 'off';
    loginInput.required = true;
    loginInput.setAttribute('aria-label', 'Editor GitHub username');
    const inviteBtn = el('button', '', 'Invite editor');
    inviteBtn.type = 'submit';
    inviteForm.append(loginInput, inviteBtn);
    bodyEl.append(editorsHeading, el('p', 'hint', 'Editors can add, edit and remove items here and in subcollections. Only invited GitHub accounts can use the link.'), inviteForm);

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
      const inviteUrl = buildInvitationUrl(shareBaseUrl, activeCollectionId, access.source_library_id);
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

    bodyEl.append(links);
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
        const {who, what, when} = describeActivity(ev, access, ownerId);
        const row = el('li', 'share-list-item'), description = el('span');
        description.append(el('strong', '', who), ' ' + what);
        row.append(description);
        if (when) row.append(el('time', 'hint', when));
        activityList.append(row);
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
    ownerId = prep.status?.binding?.ownerId ?? prep.status?.githubUser?.id;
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
