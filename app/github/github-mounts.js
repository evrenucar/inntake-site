import {
  buildMountOpenUrl,
  moveLocalMountDescriptor,
  readLocalMounts,
  removeLocalMountDescriptor,
} from '../sharing/share-mounts.js';
import {createShareClient} from '../sharing/share-client.js';
import {notifyMountsChanged} from '../storage/browser-store.js';

// A bookmark carries a repository name. GitHub authenticates each visitor separately.
const bookmarkKey = 'inntake-shared-libraries-v1';
const repoPattern = /^[a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?\/[a-z0-9_.-]{1,100}$/i;

export function repositoryName(value) {
  const name = String(value).trim().replace(/^https:\/\/github\.com\//i, '').replace(/\/$/, '').replace(/\.git$/i, '');
  if (!repoPattern.test(name) || /^\.{1,2}$/.test(name.split('/')[1])) {
    throw new Error('Enter a GitHub repository as owner/name.');
  }
  return name.toLowerCase();
}

function libraryURL(repository) {
  const url = new URL(location.pathname, location.origin);
  if (repository) url.searchParams.set('library', repository);
  return url.href;
}

function node(tag, text) {
  const result = document.createElement(tag);
  if (text) result.textContent = text;
  return result;
}

function renderMounts(root) {
  const current = new URL(location.href).searchParams.get('library');
  if (current !== null) {
    const brand = document.querySelector('.library-brand');
    const search = document.querySelector('#search');
    if (repoPattern.test(current)) {
      document.title = current + ' · Inntake';
      const subtitle = node('span', current);
      if (brand) brand.replaceChildren('Shared library', subtitle);
      if (search) {
        search.placeholder = 'Search ' + current + ' or paste a link…';
        search.setAttribute('aria-label', search.placeholder);
      }
    }
    const link = node('a', 'Back to my library');
    link.href = libraryURL();
    root.append(link);
    return;
  }
  const details = node('details');
  details.append(node('summary', 'Shared collections'));
  const label = node('label', 'Private collection repository');
  label.className = 'field';
  const input = node('input');
  input.placeholder = 'owner/collection';
  input.autocapitalize = 'none';
  input.spellcheck = false;
  input.required = true;
  label.append(input);
  const form = node('form');
  const button = node('button', 'Add shortcut');
  button.type = 'submit';
  const list = node('ul');
  const mountList = node('ul');
  const status = node('p');
  status.className = 'hint';
  status.setAttribute('role', 'status');
  form.append(label, button);
  details.append(mountList, list, form, status);
  root.append(details);

  function read() {
    const saved = JSON.parse(localStorage.getItem(bookmarkKey) || '[]');
    if (!Array.isArray(saved)) throw new Error('Could not read saved shortcuts.');
    return [...new Set(saved.map(repositoryName))];
  }
  function refresh() {
    mountList.replaceChildren();
    const mounts = readLocalMounts();
    for (const mount of mounts) {
      const item = node('li');
      const link = node('a', mount.collection_name);
      link.href = buildMountOpenUrl(new URL('./shared.html', location.href).href, mount.collection_id, mount.source_endpoint);
      link.title = `Mounted shared collection (${mount.collection_id})`;
      const placementSelect = document.createElement('select');
      placementSelect.setAttribute('aria-label', `Local placement for ${mount.collection_name}`);
      placementSelect.add(new Option('Top level (local)', ''));
      const filterSelect = document.querySelector('#collection-filter');
      if (filterSelect) {
        for (const opt of filterSelect.options) {
          if (opt.value) placementSelect.add(new Option(`Under ${opt.value}`, opt.value));
        }
      }
      if (mount.local_parent_id) {
        if (![...placementSelect.options].some(o => o.value === mount.local_parent_id)) {
          placementSelect.add(new Option(mount.local_parent_id, mount.local_parent_id));
        }
        placementSelect.value = mount.local_parent_id;
      }
      placementSelect.addEventListener('change', async () => {
        const nextParent = placementSelect.value || null;
        // Local layout placement only; never alters source hierarchy or grants.
        moveLocalMountDescriptor(localStorage, mount.mount_id, nextParent);
        notifyMountsChanged();
        if (nextParent === null || /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(nextParent)) {
          try {
            const client = createShareClient();
            await client.moveLocalMount(mount.mount_id, {local_parent_id: nextParent, operation_id: crypto.randomUUID()});
          } catch {}
        }
        status.textContent = 'Local shortcut placement updated.';
      });
      const removeMount = node('button', 'Remove');
      removeMount.type = 'button';
      removeMount.setAttribute('aria-label', 'Remove mounted collection ' + mount.collection_name);
      removeMount.addEventListener('click', async () => {
        removeLocalMountDescriptor(localStorage, mount.mount_id);
        notifyMountsChanged();
        try {
          const client = createShareClient();
          await client.removeLocalMount(mount.mount_id, {operation_id: crypto.randomUUID()});
        } catch {}
        refresh();
        status.textContent = 'Mounted collection shortcut removed.';
      });
      item.append(link, document.createTextNode(' '), placementSelect, document.createTextNode(' '), removeMount);
      mountList.append(item);
    }

    list.replaceChildren();
    for (const name of read()) {
      const item = node('li');
      const link = node('a', name);
      link.href = libraryURL(name);
      const remove = node('button', 'Remove shortcut');
      remove.type = 'button';
      remove.setAttribute('aria-label', 'Remove shortcut to ' + name);
      remove.addEventListener('click', () => {
        try {
          localStorage.setItem(bookmarkKey, JSON.stringify(read().filter(value => value !== name)));
          refresh();
          status.textContent = 'Shortcut removed.';
        } catch (error) { status.textContent = error.message; }
      });
      item.append(link, document.createTextNode(' '), remove);
      list.append(item);
    }
  }
  window.addEventListener('inntake-mounts-changed', () => { try { refresh(); } catch {} });
  form.addEventListener('submit', event => {
    event.preventDefault();
    try {
      const name = repositoryName(input.value);
      localStorage.setItem(bookmarkKey, JSON.stringify([...new Set([...read(), name])]));
      refresh();
      input.value = '';
      status.textContent = 'Open the shortcut to connect this collection.';
    } catch (error) { status.textContent = error.message; }
  });
  try { refresh(); } catch (error) { status.textContent = error.message; }
}

const root = typeof document === 'undefined' ? null : document.querySelector('#github-mounts');
if (root) {
  root.hidden = true;
  window.addEventListener('inntake-service-capabilities', event => {
    root.hidden = event.detail?.collectionSharing !== true;
  });
  renderMounts(root);
}
