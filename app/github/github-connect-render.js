import {SAFE_REPO_NAME, isSafeGitHubWebUrl} from './service-origin.js';
import {renderSyncConflict} from './sync-conflicts.js';

export function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = String(text);
  return node;
}

export function showTime(iso) {
  if (!iso) return '';
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? '' : date.toLocaleString(undefined, {dateStyle: 'short', timeStyle: 'short'});
}

export const canBindRepository = installation => installation.eligible && installation.permissions?.contents === 'write';
export const canCreateRepository = installation => canBindRepository(installation) && installation.eligibleForCreate;

function appendButton(container, busy, label, fn, secondary = false) {
  const control = el('button', secondary ? 'secondary-action' : '', label);
  control.type = 'button';
  control.disabled = busy;
  control.addEventListener('click', fn);
  container.append(control);
  return control;
}

function appendGitHubLink(container, label, href) {
  if (!isSafeGitHubWebUrl(href)) return;
  const control = el('a', 'sync-guide-link', label);
  control.href = href;
  control.target = '_blank';
  control.rel = 'noopener noreferrer';
  container.append(control);
}

export function renderConnectionError(container, statusEl, state, actions) {
  const binding = state.serviceStatus?.binding?.bound ? state.serviceStatus.binding : state.localConnection;
  if (binding?.repoFullName) {
    const identity = el('div', 'github-sync-identity');
    identity.append(el('strong', '', binding.repoFullName), el('p', 'hint', binding.branch || ''));
    container.append(identity);
  }
  statusEl.textContent = state.connectionProblem;
  const retry = el('button', 'secondary-action', 'Retry connection');
  retry.type = 'button';
  retry.disabled = state.busy;
  retry.addEventListener('click', () => actions.onRefresh(true));
  container.append(statusEl, retry);
  if (state.issue === 'auth') {
    const reconnect = el('button', 'secondary-action', 'Reconnect GitHub');
    reconnect.type = 'button';
    reconnect.disabled = state.busy;
    reconnect.addEventListener('click', () => actions.onStartOAuth());
    container.append(reconnect);
  }
}

export function renderConflicts(container, state, mode, onResolutionChange) {
  const conflictBox = el('div', 'github-connect-conflicts');
  for (const conflict of state.conflicts) {
    const key = mode === 'canonical' ? conflict.path : conflict.key;
    const labelText = conflict.label || (conflict.path === 'collections.json' ? 'Collection settings' : conflict.path);
    const currentVal = mode === 'canonical' ? state.resolutions[key] : state.resolutions[key]?.side;
    const field = renderSyncConflict({...conflict, label: labelText}, {
      value: currentVal,
      canonical: mode === 'canonical',
      onChange: side => onResolutionChange(conflict, key, side),
    });
    conflictBox.append(field);
  }
  container.append(conflictBox);
}

export function renderBoundView(container, statusEl, state, {mode, isEnabled}, actions) {
  const {serviceStatus} = state;
  const binding = serviceStatus.binding;
  const userSuffix = serviceStatus.githubUser ? ` · @${serviceStatus.githubUser.login}` : '';
  const identity = el('div', 'github-sync-identity');
  identity.append(el('strong', '', binding.repoFullName), el('p', 'hint', binding.branch + userSuffix));
  container.append(identity);

  if (!binding.verified) {
    container.append(el('p', 'hint', 'Repository verification needs attention. Reconnect or rebind before syncing.'));
  }

  if (state.conflicts.length) {
    renderConflicts(container, state, mode, actions.onResolutionChange);
  }

  const autoLabel = el('label', 'check');
  const autoBox = document.createElement('input');
  autoBox.type = 'checkbox';
  autoBox.checked = state.autoEnabled;
  autoBox.addEventListener('change', () => actions.onToggleAuto(autoBox.checked));
  autoLabel.append(autoBox, document.createTextNode(' Sync automatically'));
  container.append(autoLabel);

  const actionsEl = el('div', 'github-sync-actions');
  const syncBtn = el('button', '', 'Sync now');
  syncBtn.type = 'button';
  syncBtn.disabled = state.busy || !isEnabled();
  syncBtn.addEventListener('click', actions.onManualSync);
  actionsEl.append(syncBtn);

  if (!serviceStatus.connected || state.issue === 'auth') {
    const reconnectBtn = el('button', 'secondary-action', 'Reconnect GitHub');
    reconnectBtn.type = 'button';
    reconnectBtn.disabled = state.busy || (!serviceStatus.simulated && !serviceStatus.liveConfigured);
    reconnectBtn.addEventListener('click', () => actions.onStartOAuth());
    actionsEl.append(reconnectBtn);
  }

  const unbindBtn = el('button', 'secondary-action', 'Disconnect');
  unbindBtn.type = 'button';
  unbindBtn.title = 'Disconnect repository';
  unbindBtn.disabled = state.busy;
  unbindBtn.addEventListener('click', actions.onDisconnectRepo);
  actionsEl.append(unbindBtn);

  if (serviceStatus.connected) {
    const logoutBtn = el('button', 'secondary-action', 'Sign out');
    logoutBtn.type = 'button';
    logoutBtn.title = 'Sign out of GitHub';
    logoutBtn.disabled = state.busy;
    logoutBtn.addEventListener('click', actions.onSignOut);
    actionsEl.append(logoutBtn);
  }

  if (!state.lastErrorText && !state.lastSuccessText && binding.lastSyncedAt) {
    statusEl.textContent = 'Last synced ' + showTime(binding.lastSyncedAt);
  }
  const limitNote = el('p', 'hint', 'GitHub works best for links, notes, and images (up to 16 MiB per file). For large PDF archives, prefer Google Drive or iCloud/local folder sync.');
  container.append(actionsEl, statusEl, limitNote);
}

export function renderOnboardingView(container, statusEl, state, actions) {
  const {serviceStatus, installations, repositories, fallbackDetails, busy} = state;
  const onboarding = serviceStatus.onboarding;
  const intent = onboarding?.intent || {};
  const button = (label, fn, secondary = false) => appendButton(container, busy, label, fn, secondary);

  const setup = fallbackDetails || onboarding.fallback || serviceStatus.repositorySetup;
  const fallback = !!(fallbackDetails || onboarding.fallback);
  const creating = intent.mode === 'create' && !fallback;
  const eligible = installations.filter(creating ? canCreateRepository : canBindRepository);
  if (eligible.length > 1) {
    const field = el('label', 'field', 'GitHub account');
    const select = document.createElement('select');
    select.add(new Option('Choose an account', ''));
    for (const i of eligible) select.add(new Option('@' + i.accountLogin, String(i.id)));
    select.value = state.selectedInstId ? String(state.selectedInstId) : '';
    select.addEventListener('change', () => actions.onSelectInstallation(Number(select.value) || null));
    field.append(select);
    container.append(field);
  }
  if (creating && state.selectedInstId) {
    button('Create ' + intent.repoName, () => actions.onCreateAndBind(intent.repoName, intent.branch));
  } else if (!creating && repositories.length) {
    const field = el('label', 'field', 'Private repository');
    const select = document.createElement('select');
    select.add(new Option('Choose a repository', ''));
    for (const repo of repositories) select.add(new Option(repo.fullName, repo.fullName));
    select.value = state.selectedRepoFullName;
    select.addEventListener('change', () => {
      actions.onSelectRepo(select.value);
      bind.disabled = !select.value;
    });
    field.append(select);
    container.append(field);

    const advanced = el('details');
    advanced.append(el('summary', '', 'Branch options'));
    const branchField = el('label', 'field', 'Data branch');
    const input = document.createElement('input');
    input.placeholder = 'Detect automatically';
    input.value = state.branchOverride || (intent.branch !== 'inntake-library' ? intent.branch : '');
    input.addEventListener('input', () => actions.onBranchInput(input.value));
    branchField.append(input);
    advanced.append(branchField);
    container.append(advanced);

    const bind = button('Connect repository', () => actions.onBindSelectedRepo(input.value || 'inntake-library', !input.value));
    bind.disabled = busy || !state.selectedRepoFullName;
  } else if (!eligible.length || (!creating && state.selectedInstId)) {
    if (!onboarding.createdRepoFullName && typeof intent.repoName === 'string' && SAFE_REPO_NAME.test(intent.repoName)) {
      const createUrl = new URL('https://github.com/new');
      createUrl.searchParams.set('name', intent.repoName);
      createUrl.searchParams.set('visibility', 'private');
      button('Create private repository on GitHub', () => actions.onOpenManualRepositorySetup(createUrl.href));
    }
    if (creating) {
      container.append(el('p', 'hint', 'Create the repository in your personal GitHub account, then grant Inntake access to it.'));
    } else {
      const target = intent.selectedRepo || onboarding.createdRepoFullName;
      container.append(el('p', 'hint', 'Install for @' + serviceStatus.githubUser.login + ', with access to only ' + (target || 'your private library repository') + '.'));
      if (intent.mode === 'use_existing') {
        appendGitHubLink(container, 'Choose repository on GitHub ↗', setup?.installAppUrl);
      } else if (isSafeGitHubWebUrl(setup?.installAppUrl)) {
        button('Choose repository on GitHub', () => actions.onOpenManualRepositorySetup(setup.installAppUrl), true);
      }
      button('Check access', () => actions.onRefresh(true), true);
    }
  }
  button('Change setup', actions.onEditSetup, true);
  button('Cancel', actions.onCancelSetup, true);
  const limitNote = el('p', 'hint', 'GitHub is optional and best for links, notes, and images (up to 16 MiB per file). Large PDF archives fit better in Google Drive or iCloud/local folder sync.');
  container.append(statusEl, limitNote);
}

export function renderSimulationView(container, statusEl, state, actions) {
  container.append(el('p', 'hint', 'Simulation authorization · choose an outcome for @demo-owner:'));
  const approveBtn = el('button', '', 'Approve simulated sign-in');
  approveBtn.type = 'button';
  approveBtn.disabled = state.busy;
  approveBtn.addEventListener('click', () => actions.onFinishSimulation('approve'));

  const cancelSimBtn = el('button', 'secondary-action', 'Cancel sign-in');
  cancelSimBtn.type = 'button';
  cancelSimBtn.disabled = state.busy;
  cancelSimBtn.addEventListener('click', () => actions.onFinishSimulation('cancel'));

  const errorSimBtn = el('button', 'secondary-action', 'Simulate error');
  errorSimBtn.type = 'button';
  errorSimBtn.disabled = state.busy;
  errorSimBtn.addEventListener('click', () => actions.onFinishSimulation('error'));

  container.append(approveBtn, document.createTextNode(' '), cancelSimBtn, document.createTextNode(' '), errorSimBtn, statusEl);
}

export function renderConnectFormView(container, statusEl, state, actions) {
  const {serviceStatus, busy} = state;
  const onboarding = serviceStatus.onboarding;
  const intent = onboarding?.intent || {};
  const signedIn = !!(serviceStatus.connected && serviceStatus.githubUser);
  const isCancelled = onboarding?.status === 'cancelled';

  if (isCancelled) {
    container.append(el('p', 'hint', 'Onboarding paused. Your local library and saved choices are preserved.'));
  }

  const modeField = el('label', 'field', 'Library');
  const modeSelect = document.createElement('select');
  modeSelect.add(new Option('Create private library', 'create'));
  modeSelect.add(new Option('Use existing private repository', 'use_existing'));
  modeSelect.value = state.modeDraft || intent.mode || 'create';
  modeField.append(modeSelect);

  const repoField = el('label', 'field', 'Repository name');
  const repoInput = document.createElement('input');
  repoInput.value = state.repoDraft || intent.repoName || 'inntake-library';
  repoInput.autocapitalize = 'none';
  repoInput.spellcheck = false;
  repoInput.autocomplete = 'off';
  repoInput.addEventListener('input', () => actions.onRepoDraftInput(repoInput.value));
  repoField.append(repoInput);
  repoField.hidden = modeSelect.value !== 'create';
  modeSelect.addEventListener('change', () => {
    actions.onModeDraftChange(modeSelect.value);
    repoField.hidden = modeSelect.value !== 'create';
  });
  container.append(modeField, repoField);

  const label = signedIn ? 'Continue' : isCancelled ? 'Resume GitHub setup' : 'Connect GitHub';
  const connectBtn = appendButton(container, busy, label, () => actions.onSubmitConnect({
    mode: modeSelect.value,
    repoName: repoInput.value,
    branch: intent.branch || 'inntake-library',
    signedIn,
  }));
  connectBtn.disabled = busy || (!serviceStatus.simulated && !serviceStatus.liveConfigured);

  if (onboarding && onboarding.status !== 'idle' && onboarding.status !== 'cancelled') {
    const cancelBtn = el('button', 'secondary-action', 'Cancel');
    cancelBtn.type = 'button';
    cancelBtn.disabled = busy;
    cancelBtn.addEventListener('click', actions.onCancelSetup);
    container.append(document.createTextNode(' '), cancelBtn);
  }

  const limitNote = el('p', 'hint', 'GitHub is optional and best for links, notes, and images (up to 16 MiB per file). Large PDF archives fit better in Google Drive or iCloud/local folder sync.');
  container.append(statusEl, limitNote);
}

export function renderGitHubConnect(container, state, options, actions) {
  container.replaceChildren();
  const statusEl = el('p', 'hint github-sync-status', state.lastErrorText || state.lastSuccessText || '');
  statusEl.setAttribute('role', 'status');
  statusEl.setAttribute('aria-live', 'polite');
  statusEl.dataset.role = 'connect-status';

  if (state.connectionProblem) {
    renderConnectionError(container, statusEl, state, actions);
    return;
  }

  const {serviceStatus} = state;
  if (!serviceStatus) {
    container.append(el('p', 'hint', 'Checking GitHub connection…'), statusEl);
    return;
  }

  if (serviceStatus.simulated) {
    container.append(el('p', 'hint', 'Simulation mode · no live GitHub changes'));
  } else if (!serviceStatus.liveConfigured) {
    container.append(el('p', 'hint', 'GitHub App sign-in isn’t configured on this server.'));
    if (options.mode === 'canonical') {
      const setupGuide = el('a', 'sync-guide-link', 'Set up the GitHub App ↗');
      setupGuide.href = '/github-app-setup';
      setupGuide.target = '_blank';
      setupGuide.rel = 'noopener noreferrer';
      container.append(setupGuide);
    }
  }

  if (options.mode === 'browser') {
    container.append(el('p', 'hint', 'Signing out leaves this library readable in this browser profile. Use separate profiles on a shared device.'));
  }

  if (serviceStatus.binding?.bound) {
    renderBoundView(container, statusEl, state, options, actions);
    return;
  }

  const onboarding = serviceStatus.onboarding;
  const signedIn = !!(serviceStatus.connected && serviceStatus.githubUser);
  if (signedIn && !state.editingSetup && onboarding && !['bound', 'idle', 'cancelled'].includes(onboarding.status)) {
    renderOnboardingView(container, statusEl, state, actions);
    return;
  }

  if (state.simulatedPendingState) {
    renderSimulationView(container, statusEl, state, actions);
    return;
  }

  renderConnectFormView(container, statusEl, state, actions);
}
