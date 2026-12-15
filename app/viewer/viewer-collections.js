import {createCollectionSearch, collectionSearchRows} from './collection-search.js';
import {paintPixelLight, paintInnLight, glowSurface, accentOn} from './viewer-theme.js';

const defaultTitleOrder = new Intl.Collator(undefined, {numeric: true, sensitivity: 'base'});

export function orderedChildren(parent, {
  collectionNames,
  collectionParents = {},
  collectionOrder = [],
  pinnedCollections = [],
  titleOrder = defaultTitleOrder,
} = {}) {
  const names = typeof collectionNames === 'function' ? collectionNames() : (collectionNames || []);
  const rank = name => { const index = collectionOrder.indexOf(name); return index < 0 ? Infinity : index; };
  return names.filter(name => (collectionParents[name] || null) === parent).sort((a, b) => {
    if (rank(a) !== rank(b)) return rank(a) < rank(b) ? -1 : 1;
    return Number(pinnedCollections.includes(b)) - Number(pinnedCollections.includes(a)) || titleOrder.compare(a, b);
  });
}

export function flattenedCollections(parent = null, opts = {}) {
  return orderedChildren(parent, opts).flatMap(name => [name, ...flattenedCollections(name, opts)]);
}

export function placedOrder(name, target, position, opts = {}) {
  const order = flattenedCollections(null, opts).filter(n => n !== name);
  const parents = opts.collectionParents || {};
  const parent = position === 'inside' ? target || null : parents[target] || null;
  const siblings = orderedChildren(parent, opts).filter(n => n !== name);
  const anchor = position === 'before' ? target : position === 'after' ? siblings[siblings.indexOf(target) + 1] : null;
  const index = anchor ? order.indexOf(anchor) : order.length;
  order.splice(index < 0 ? order.length : index, 0, name);
  return {parent, order};
}

export function collectionSettingsState({
  collectionParents,
  pinnedCollections = [],
  playlistCollections = [],
  collectionAppearance,
  collectionOrder = [],
  collectionIcons,
  collectionIds,
  deletedCollections = [],
} = {}) {
  const entries = value => Object.entries(value || {}).sort(([a], [b]) => a.localeCompare(b));
  return JSON.stringify([
    entries(collectionParents),
    [...pinnedCollections].sort(),
    [...playlistCollections].sort(),
    entries(collectionAppearance),
    collectionOrder,
    entries(collectionIcons),
    entries(collectionIds),
    deletedCollections,
  ]);
}

export function createCollectionsController({
  $,
  element,
  storage,
  state,
  drafts = new Map(),
  isReadOnly = () => globalThis.inntakeViewerCapabilities?.readOnly === true,
  browserLocalViewer = false,
  getBrowserLocalViewer,
  titleOrder = defaultTitleOrder,
  libraryFetch,
  loadCatalog = async () => {},
  loadShareModule,
  getServerCapabilities = () => null,
  setCsrfToken,
  collectionNames = () => [],
  sortedCollections = () => [],
  collectionPath = name => (name ? [name] : []),
  inCollection = () => false,
  collectionCount = () => 0,
  collectionSelect = () => {},
  matchesArchive = () => true,
  collectionIconNode = () => null,
  renderIconPicker = () => {},
  refreshIconPreview = () => {},
  appearanceFor = () => ({theme: 'moss', motion: true, motionOverride: true}),
  paletteFor = () => ['#141b18', '#202723', '#b9cfaa', '#345540', '#656038', '#33474c'],
  applyAppearance = () => {},
  getCurrentStyle = () => 'original',
  attachMenu = () => {},
  setupDropTarget = () => {},
  setupCollectionDrag = () => {},
  renderLinkedPlaylists = () => {},
  openPlaylistLink = () => {},
  openShareDialog = () => {},
  refreshLibrary = null,
  showTrash = () => {},
  saveDraft = async () => true,
  persistDrafts = () => {},
  updateFilters = () => {},
  render = () => {},
  actionStatus = () => {},
  successStatus = () => {},
  undoStatus = () => {},
  maybeConfirmServiceReparent: customConfirmReparent = null,
  document: doc = globalThis.document,
  window: win = globalThis.window,
  location: loc = globalThis.location,
  requestAnimationFrame: raf = globalThis.requestAnimationFrame,
  cancelAnimationFrame: cancelRaf = globalThis.cancelAnimationFrame,
} = {}) {
  const query = $ || (selector => doc?.querySelector?.(selector) || null);
  const isBrowserLocal = () => (getBrowserLocalViewer ? getBrowserLocalViewer() : browserLocalViewer);
  const cleanups = [];
  const listen = (target, type, fn, opts) => {
    if (!target?.addEventListener) return;
    target.addEventListener(type, fn, opts);
    cleanups.push(() => target.removeEventListener?.(type, fn, opts));
  };

  let collapsedCollections = new Set();
  let collapsedLibrary = null;
  let lastNavigatedCollection = null;
  let navigationColumnScroll = [0, 0];
  let titleFitFrame = 0;
  let drawnTreeKey = null;
  let inlineCollectionSearchOpen = false;
  let inlineCollectionQuery = '';
  let inlineCollectionMatches = new Set();
  let inlineCollectionVisible = new Set();
  let inlineCollectionScroll = null;
  let glowEdited = false;
  let collectionFinder = null;

  const treeOpts = () => ({
    collectionNames,
    collectionParents: state.collectionParents,
    collectionOrder: state.collectionOrder,
    pinnedCollections: state.pinnedCollections,
    titleOrder,
  });

  const getOrderedChildren = parent => orderedChildren(parent, treeOpts());
  const getFlattenedCollections = (parent = null) => flattenedCollections(parent, treeOpts());
  const getPlacedOrder = (name, target, position) => placedOrder(name, target, position, treeOpts());
  const currentSettingsState = () => collectionSettingsState(state);

  function loadCollapsedCollections() {
    if (!state.libraryId || collapsedLibrary === state.libraryId) return;
    collapsedLibrary = state.libraryId;
    collapsedCollections = new Set();
    try {
      const saved = JSON.parse(storage?.getItem(`personal-library-collapsed-${state.libraryId}`) || '[]');
      if (Array.isArray(saved)) collapsedCollections = new Set(saved.filter(name => typeof name === 'string'));
    } catch {}
    // Keep any restored selection reachable inside its parent branches.
    for (const ancestor of collectionPath(query('#collection-filter')?.value).slice(0, -1)) collapsedCollections.delete(ancestor);
  }

  function persistCollapsedCollections() {
    if (!state.libraryId) return;
    try { storage?.setItem(`personal-library-collapsed-${state.libraryId}`, JSON.stringify([...collapsedCollections])); } catch {}
  }

  function toggleCollectionBranch(name) {
    if (collapsedCollections.has(name)) collapsedCollections.delete(name);
    else collapsedCollections.add(name);
    persistCollapsedCollections();
    drawTreeContext();
  }

  function isCollectionShared(name) {
    if (!name) return false;
    const id = state.collectionIds?.[name];
    if (id && ['published', 'pending'].includes(state.publicationStates?.[id])) return true;
    if (state.currentSharedRepositories?.[name]) return true;
    return false;
  }

  function sharedIndicatorNode(name) {
    const span = element('span', 'collection-shared-dot');
    span.title = state.currentSharedRepositories?.[name] ? 'Shared collaborative collection' : 'Shared collection';
    span.setAttribute('aria-label', span.title);
    const svg = doc.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', '0 0 16 16');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '1.6');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    svg.setAttribute('aria-hidden', 'true');
    for (const [cx, cy] of [['12', '3.5'], ['4', '8'], ['12', '12.5']]) {
      const circle = doc.createElementNS('http://www.w3.org/2000/svg', 'circle');
      circle.setAttribute('cx', cx);
      circle.setAttribute('cy', cy);
      circle.setAttribute('r', '2');
      svg.append(circle);
    }
    const path = doc.createElementNS('http://www.w3.org/2000/svg', 'path');
    path.setAttribute('d', 'M5.8 7l4.4-2.5M5.8 9l4.4 2.5');
    svg.append(path);
    span.append(svg);
    return span;
  }

  function setCollectionsOverview(open) {
    state.collectionsOverviewOpen = Boolean(open);
    const btn = query('#collections-overview-open');
    if (btn) btn.setAttribute('aria-pressed', String(state.collectionsOverviewOpen));
    const panel = query('#collections-overview');
    if (panel) panel.hidden = !state.collectionsOverviewOpen;
    if (state.collectionsOverviewOpen) renderCollectionsOverview();
    render();
  }

  function chooseCollection(name) {
    if (state.collectionsOverviewOpen) {
      state.collectionsOverviewOpen = false;
      query('#collections-overview-open')?.setAttribute('aria-pressed', 'false');
      const panel = query('#collections-overview');
      if (panel) panel.hidden = true;
    }
    collectionFinder?.closeInline();
    actionStatus('');
    loadCollapsedCollections();
    for (const ancestor of collectionPath(name).slice(0, -1)) collapsedCollections.delete(ancestor);
    persistCollapsedCollections();
    const filter = query('#collection-filter');
    if (filter) filter.value = name;
    const archive = query('#archive-filter');
    if (archive?.value === 'trash') {
      archive.value = 'active';
      state.trashReturn = null;
    }
    doc?.querySelectorAll('.collection-menu[open]').forEach(menu => { menu.open = false; });
    render();
  }

  function collectionButton(name, label = name) {
    const button = element('button', 'collection-chip');
    const labelBox = element('span', 'collection-label');
    labelBox.append(element('span', 'collection-name', label));
    const children = getOrderedChildren(name).length;
    if (children) labelBox.append(element('span', 'collection-children', `${children} subcollection${children === 1 ? '' : 's'}`));
    button.append(collectionIconNode(name), labelBox);
    if (isCollectionShared(name)) button.append(sharedIndicatorNode(name));
    if (state.pinnedCollections.includes(name)) {
      const pin = element('span', 'collection-pin', '★');
      pin.title = 'Pinned';
      button.append(pin);
    }
    button.append(element('span', 'collection-count', String(collectionCount(name))));
    button.dataset.collection = name;
    button.title = collectionPath(name).join(' / ');
    button.setAttribute('aria-description', 'Drag to reorder or nest. Alt with Up or Down reorders; Left moves out; Right nests under the previous sibling.');
    button.setAttribute('aria-pressed', String(query('#collection-filter')?.value === name));
    button.addEventListener('click', () => {
      if (inlineCollectionSearchOpen) { chooseCollection(name); return; }
      if (children && query('#collection-filter')?.value === name) toggleCollectionBranch(name);
      else { if (children) collapsedCollections.delete(name); chooseCollection(name); }
    });
    setupDropTarget(button, name);
    return button;
  }

  async function verifyCollectionLifecycleAccess(name, recovery) {
    if (!isBrowserLocal()) return; // Native mutations check the on-disk registry.
    if (new URL(loc.href).searchParams.has('library')) throw Error('Open your own library to change collections.');
    const affected = new Set([name]);
    for (const candidate of Object.keys(state.collectionParents)) if (collectionPath(candidate).includes(name)) affected.add(candidate);
    for (const ancestor of collectionPath(name)) affected.add(ancestor);
    if (recovery) {
      const parent = recovery.parentId ? Object.keys(state.collectionIds).find(value => state.collectionIds[value] === recovery.parentId) : recovery.parent;
      for (const ancestor of parent ? collectionPath(parent) : []) affected.add(ancestor);
      for (const [previous, id] of Object.entries(recovery.childIds || {})) {
        const child = id ? Object.keys(state.collectionIds).find(value => state.collectionIds[value] === id) : previous;
        if (child) for (const ancestor of collectionPath(child)) affected.add(ancestor);
      }
    }
    const ids = new Set([...affected].map(value => state.collectionIds[value]).filter(Boolean));
    if (recovery?.collectionId) ids.add(recovery.collectionId);
    let mounts;
    try { mounts = JSON.parse((storage || globalThis.localStorage)?.getItem('inntake-collection-mounts-v1') || '[]'); }
    catch { throw Error('Could not verify collection sharing access.'); }
    if (!Array.isArray(mounts) || mounts.some(row => !row || typeof row !== 'object' || typeof row.collection_id !== 'string' || typeof row.collection_name !== 'string')) {
      throw Error('Could not verify collection sharing access.');
    }
    const marked = [...affected].some(value => state.currentSharedRepositories[value])
      || mounts.some(row => ids.has(row.collection_id) || ids.has(row.local_parent_id) || affected.has(row.collection_name));
    // Stable UUIDs identify ordinary private collections too; they are not grants.
    if (!state.browserSharingAvailable) {
      if (marked) throw Error('Connect to the sharing service before changing this shared collection.');
      return;
    }
    const module = await loadShareModule();
    const client = module.createShareClient();
    const listed = await client.listOwnerCollections();
    if (!Array.isArray(listed?.collections) || listed.collections.some(row => !row || typeof row.collection_id !== 'string' || !row.collection_id || typeof row.name !== 'string' || !row.name)) {
      throw Error('Could not verify collection sharing access.');
    }
    const registered = listed.collections.filter(row => ids.has(row.collection_id) || affected.has(row.name));
    if (marked && !registered.length) throw Error('Could not verify collection sharing access.');
    for (const row of registered) {
      const check = await client.checkOwnerCollectionDeletion(row.collection_id);
      if (check.safe !== true) throw Error('Close sharing for this collection and its subcollections before changing it.');
    }
  }

  async function changeCollectionLifecycle(action, name, recoveryId) {
    if (isReadOnly() || state.organizing) return;
    const parent = state.collectionParents[name] || '';
    if (action === 'delete' && !win.confirm(`Delete “${name}”?\n\nItems stay saved. Subcollections move to ${parent || 'the top level'}. Restore this collection and its memberships from Trash.`)) return;
    state.organizing = true;
    let result;
    try {
      const recovery = state.deletedCollections.find(row => row.recoveryId === recoveryId);
      await verifyCollectionLifecycleAccess(name, recovery);
      const response = await libraryFetch('/api/collections', {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({action, name, revision: state.collectionIconRevision, ...(recoveryId ? {recoveryId} : {})}),
      });
      result = await response.json();
      if (!response.ok) throw Error(result.error || 'Could not change this collection.');
    } catch (error) { actionStatus(error.message); return; }
    finally { state.organizing = false; }
    if (action === 'delete' && query('#collection-filter')?.value === name) query('#collection-filter').value = parent;
    await loadCatalog(true);
    actionStatus(action === 'delete' ? 'Collection moved to Trash. Items kept.' : 'Collection restored.', 4000);
    if (action === 'delete') {
      const recovery = state.deletedCollections.findLast(row => row.name === name);
      const undo = element('button', 'secondary-action', 'Undo');
      undo.addEventListener('click', () => changeCollectionLifecycle('restore', name, recovery?.recoveryId));
      query('#action-status')?.append(doc.createTextNode(' '), undo);
    }
  }

  function renderCollectionTrash() {
    const section = query('#trash-collections');
    if (!section) return;
    const trash = query('#archive-filter')?.value === 'trash';
    section.hidden = !trash || !state.deletedCollections.length;
    const heading = query('#trash-items-heading');
    if (heading) heading.hidden = !trash;
    const list = query('#trash-collection-list');
    list.replaceChildren();
    if (!trash) return;
    for (const recovery of state.deletedCollections) {
      const row = element('div', 'trash-collection-row');
      const title = element('span', '', recovery.name);
      title.prepend(collectionIconNode(recovery.name, recovery.icon));
      if (recovery.count) title.append(element('small', 'hint', ` · ${recovery.count}`));
      const restore = element('button', 'secondary-action', 'Restore');
      restore.setAttribute('aria-label', `Restore collection ${recovery.name}`);
      restore.addEventListener('click', () => changeCollectionLifecycle('restore', recovery.name, recovery.recoveryId));
      row.append(title, restore);
      list.append(row);
    }
  }

  async function setPlaylistCollection(name, playlist) {
    if (isReadOnly() || state.organizing) return;
    state.organizing = true;
    try {
      const response = await libraryFetch('/api/collections', {
        method:'POST', headers:{'Content-Type':'application/json'},
        body:JSON.stringify({
          name, create:false, parent:state.collectionParents[name] ?? null,
          pinned:state.pinnedCollections.includes(name), playlist, revision:state.collectionIconRevision,
        }),
      });
      const result = await response.json();
      if (!response.ok) {
        if (response.status === 409) await loadCatalog(true, {allowCollectionSave:true});
        throw Error(result.error || 'Could not change the playlist setting.');
      }
      if (Boolean(result.settings?.playlistCollections?.includes(name)) !== playlist) {
        throw Error('This library needs an update to save playlist settings.');
      }
      applyCollectionSettings(result);
      const empty = playlist && name === query('#collection-filter')?.value && query('#play-collection')?.hidden;
      const message = playlist ? 'Playlist enabled for “' + name + '”.' : 'Playlist turned off for “' + name + '”.';
      actionStatus(empty ? message + ' Play collection appears when YouTube videos are visible.' : message, empty ? 5500 : 3000);
    } catch (error) { actionStatus(error.message); }
    finally { state.organizing = false; }
  }

  function collectionMenu(name, inHeader = false) {
    if (isReadOnly()) return doc.createDocumentFragment();
    const menu = element('details', 'collection-menu');
    const summary = element('summary', '', '⋯');
    summary.setAttribute('aria-label', name ? `Collection actions for ${name}` : 'Library actions');
    const options = element('div', 'collection-menu-options');
    const playlist = state.playlistCollections?.includes(name) === true;
    const actions = name ? [
      ['New subcollection', () => openCollectionDialog(true, name)],
      ['Edit collection', () => openCollectionDialog(false, null, name)],
      ...((isBrowserLocal() || state.browserSharingAvailable) ? [['Share…', () => openShareDialog(name)]] : []),
    ] : [];
    if (name) {
      actions.push(
        ['Playlist collection', () => setPlaylistCollection(name, !playlist), 'playlist'],
        ['Link playlist…', () => openPlaylistLink(name)],
        ['Delete collection…', () => changeCollectionLifecycle('delete', name)]
      );
    }
    if (inHeader) {
      const show = query('#archive-filter')?.value !== 'trash';
      if (refreshLibrary) actions.unshift(['Refresh library', refreshLibrary, 'refresh']);
      actions.push([show ? 'Go to trash' : 'Back to items', () => showTrash(show)]);
    }
    for (const [label, action, kind] of actions) {
      const button = element('button', label === 'Delete collection…' ? 'delete-action' : '', label);
      if (kind === 'refresh') button.className = 'refresh-library';
      if (kind === 'playlist') {
        button.className = 'playlist-collection-toggle';
        button.setAttribute('role', 'switch');
        button.setAttribute('aria-checked', String(playlist));
        button.title = 'Show Play collection when this collection has visible YouTube videos';
      }
      button.addEventListener('click', async event => {
        menu.open = false;
        if (kind !== 'playlist' || event.detail !== 0) return action();
        // Saving rebuilds both menus. Preserve keyboard focus at the original trigger.
        summary.focus({preventScroll:true});
        await action();
        if (summary.isConnected || doc.activeElement !== doc.body) return;
        const owner = inHeader ? query('#current-collection-menu') :
          [...doc.querySelectorAll('#collection-tree .collection-row')].find(row => row.dataset.folder === name);
        owner?.querySelector('summary')?.focus({preventScroll:true});
      });
      options.append(button);
    }
    attachMenu(menu, summary, options);
    return menu;
  }

  function applyCollectionSettings(result) {
    state.collectionParents = result.settings.parents;
    state.pinnedCollections = result.settings.pinned;
    state.playlistCollections = result.settings.playlistCollections || [];
    state.collectionAppearance = result.settings.appearance || {};
    state.collectionOrder = result.settings.order || [];
    state.collectionIcons = result.settings.icons;
    state.collectionIconRevision = result.revision;
    updateFilters();
    render();
  }

  async function maybeConfirmServiceReparent(name, oldParent, newParent, playlistChanged = false) {
    if (customConfirmReparent) return customConfirmReparent(name, oldParent, newParent);
    if ((oldParent || null) === (newParent || null)) return {handled: false, proceed: true};
    if (!state.browserSharingAvailable) return {handled: false, proceed: true};
    try {
      const mod = await loadShareModule();
      const client = mod.createShareClient({
        getOwnerCsrfToken: () => getServerCapabilities()?.csrfToken || null,
        setOwnerCsrfToken: token => setCsrfToken?.(token),
      });
      const health = await client.probeHealth();
      if (!health.available) return {handled: false, proceed: true};
      const status = await client.getOwnerStatus();
      if (isBrowserLocal() && (!status?.binding?.bound || !status?.binding?.verified)) return {handled: false, proceed: true};
      const listed = await client.listOwnerCollections();
      const cols = listed?.collections || [];
      const col = (state.collectionIds[name] && cols.find(c => c.collection_id === state.collectionIds[name])) || cols.find(c => c.name === name);
      if (!col) return {handled: false, proceed: true};
      const newParentObj = newParent
        ? ((state.collectionIds[newParent] && cols.find(c => c.collection_id === state.collectionIds[newParent])) || cols.find(c => c.name === newParent))
        : null;
      if (newParent && !newParentObj) return {handled: false, proceed: true};
      // A server-side move completes without submitting the local settings form.
      if (playlistChanged && !isBrowserLocal()) {
        query('#collection-save-status').textContent = 'Save the playlist setting and move this shared collection separately.';
        return {handled: true, proceed: false};
      }
      const res = await mod.confirmOwnerReparent({
        collectionId: col.collection_id,
        collectionName: name,
        oldParentName: oldParent || null,
        newParentId: newParentObj ? newParentObj.collection_id : null,
        newParentName: newParent || null,
        shareClient: client,
      });
      return {handled: true, proceed: !res.cancelled};
    } catch (err) {
      actionStatus(err.message || 'Could not preview collection move.');
      return {handled: true, proceed: false};
    }
  }

  async function moveCollection(name, target, position, restore = null) {
    if (isReadOnly()) return;
    if (state.organizing || name === target || (target && inCollection(target, name))) return;
    state.organizing = true;
    try {
      const before = {parent: state.collectionParents[name] || null, order: getFlattenedCollections()};
      const placement = restore || getPlacedOrder(name, target, position);
      const revision = state.collectionIconRevision;
      const reparentCheck = await maybeConfirmServiceReparent(name, before.parent, placement.parent);
      if (!reparentCheck.proceed) return;
      actionStatus('Moving collection…');
      if (reparentCheck.handled && !isBrowserLocal()) {
        await loadCatalog(true, {allowCollectionSave: true});
        successStatus(restore ? 'Collection move undone.' : 'Collection moved.');
        return;
      }
      const response = await libraryFetch('/api/collections', {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({
          name,
          parent: placement.parent,
          order: placement.order,
          pinned: state.pinnedCollections.includes(name),
          create: false,
          revision,
        }),
      });
      const result = await response.json();
      if (!response.ok) throw Object.assign(new Error(result.error || 'Could not move this collection.'), {status: response.status});
      if (target && position === 'inside') { collapsedCollections.delete(target); persistCollapsedCollections(); }
      applyCollectionSettings(result);
      if (reparentCheck.handled && isBrowserLocal()) {
        await win?.__inntakeSyncBoundWorkspace?.().catch(() => {});
      }
      if (restore) successStatus('Collection move undone.');
      else undoStatus('Collection moved.', () => moveCollection(name, null, 'inside', before));
    } catch (error) {
      if (error.status === 409) {
        await loadCatalog(true, {allowCollectionSave: true});
        actionStatus(error.message + ' Collections refreshed. Try the move again.');
      } else actionStatus(error.message);
    } finally { state.organizing = false; }
  }

  function rememberNavigationScroll() {
    const tree = query('#collection-tree');
    if (!tree) return;
    for (const [index, column] of [...tree.querySelectorAll(':scope > .collection-column')].entries()) {
      navigationColumnScroll[index] = column.scrollTop;
    }
  }

  function arrangeCollectionColumns() {
    const tree = query('#collection-tree');
    if (!tree) return false;
    const directList = tree.querySelector(':scope > ul');
    const items = directList ? [...directList.children] : [...tree.querySelectorAll(':scope > .collection-column > ul > li')];
    if (!items.length) return false;
    const count = doc.body.classList.contains('compact-navigation') && items.length > 1 ? 2 : 1;
    if (!directList && tree.children.length === count) return false;
    if (!directList) rememberNavigationScroll();
    let split = items.length;
    if (count === 2) {
      // Keep every parent branch together using descendant counts so folding never shifts columns.
      const names = collectionNames();
      const weights = items.map(item => names.filter(name => inCollection(name, item.querySelector(':scope > .collection-row').dataset.folder)).length);
      const half = weights.reduce((sum, weight) => sum + weight, 0) / 2;
      let sum = 0, difference = Infinity;
      for (let i = 1; i < items.length; i++) {
        sum += weights[i - 1];
        if (Math.abs(sum - half) < difference) { difference = Math.abs(sum - half); split = i; }
      }
    }
    const columns = [];
    for (let index = 0; index < count; index++) {
      const column = element('div', 'collection-column'), list = element('ul');
      column.dataset.column = index;
      column.setAttribute('role', 'group');
      column.setAttribute('aria-label', count === 1 ? 'Collection list' : `Collections column ${index + 1}`);
      if (count === 2) column.tabIndex = inlineCollectionSearchOpen ? -1 : 0;
      list.append(...(index === 0 ? items.slice(0, split) : items.slice(split)));
      column.append(list);
      columns.push(column);
    }
    tree.style.setProperty('--navigation-columns', String(count));
    tree.replaceChildren(...columns);
    columns.forEach((column, index) => { column.scrollTop = navigationColumnScroll[index] || 0; });
    return true;
  }

  function revealSelectedCollection() {
    const row = query('#collection-tree .selected'), column = row?.closest('.collection-column');
    if (!column) return;
    const bounds = column.getBoundingClientRect(), active = row.getBoundingClientRect();
    if (active.bottom > bounds.bottom) column.scrollTop += active.bottom - bounds.bottom + 8;
    else if (active.top < bounds.top) column.scrollTop -= bounds.top - active.top + 8;
  }

  function navigationScrollerAt(point) {
    return doc.elementFromPoint(point.clientX, point.clientY)?.closest('#collection-tree .collection-column') || null;
  }

  function scheduleTitleFit() {
    if (titleFitFrame || !raf) return;
    titleFitFrame = raf(() => {
      titleFitFrame = 0;
      const name = query('#view-title .view-name');
      if (!name) return;
      name.style.fontSize = '';
      if (name.closest('main').classList.contains('narrow-content')) return;

      const available = name.getBoundingClientRect().width;
      const range = doc.createRange();
      range.selectNodeContents(name);
      const required = range.getBoundingClientRect().width;
      if (!available || required <= available) return;

      const minimumSize = 18;
      const baseSize = parseFloat(win.getComputedStyle(name).fontSize);
      let size = Math.max(minimumSize, Math.floor(baseSize * available / required * 4) / 4);
      name.style.fontSize = `${size}px`;
      while (size > minimumSize && range.getBoundingClientRect().width > available) {
        size = Math.max(minimumSize, size - .5);
        name.style.fontSize = `${size}px`;
      }
    });
  }
  listen(doc?.fonts, 'loadingdone', scheduleTitleFit);

  function setInlineCollectionSearch(open) {
    inlineCollectionSearchOpen = open;
    if (open) {
      rememberNavigationScroll();
      inlineCollectionScroll = [...navigationColumnScroll];
      drawTreeContext();
      return;
    }
    inlineCollectionQuery = '';
    inlineCollectionMatches = new Set();
    inlineCollectionVisible = new Set();
    drawTreeContext();
    if (inlineCollectionScroll) {
      navigationColumnScroll = [...inlineCollectionScroll];
      for (const [index, column] of [...(query('#collection-tree')?.querySelectorAll(':scope > .collection-column') || [])].entries()) {
        column.scrollTop = navigationColumnScroll[index] || 0;
      }
    }
    inlineCollectionScroll = null;
  }

  function filterInlineCollections(queryText, matches) {
    inlineCollectionQuery = queryText.trim();
    inlineCollectionMatches = new Set(matches.map(row => row.name));
    inlineCollectionVisible = new Set();
    for (const name of inlineCollectionMatches) {
      for (const ancestor of collectionPath(name)) inlineCollectionVisible.add(ancestor);
    }
    drawTreeContext();
  }

  function drawTreeContext() {
    loadCollapsedCollections();
    const selected = query('#collection-filter')?.value || '';
    const tree = query('#collection-tree');
    if (!tree) return;
    const key = JSON.stringify([
      selected, query('#archive-filter')?.value, collectionNames(), state.collectionParents,
      state.pinnedCollections, state.playlistCollections, state.collectionOrder, state.collectionAppearance, state.collectionIcons,
      state.iconLibraryLoaded, state.publicationStates, state.currentSharedRepositories,
      [...collapsedCollections], state.trashReturn, state.browserSharingAvailable,
      inlineCollectionSearchOpen, inlineCollectionQuery, [...inlineCollectionMatches],
    ]);
    if (key === drawnTreeKey) {
      for (const button of doc.querySelectorAll('#collection-tree [data-collection], #collection-all [data-collection]')) {
        const countEl = button.querySelector('.collection-count');
        const value = String(button.dataset.collection ? collectionCount(button.dataset.collection) : state.sources.filter(matchesArchive).length);
        if (countEl && countEl.textContent !== value) countEl.textContent = value;
      }
      renderLinkedPlaylists(query('#archive-filter')?.value === 'trash' ? '' : selected);
      return;
    }
    drawnTreeKey = key;
    rememberNavigationScroll();
    const focusedName = tree.contains(doc.activeElement) ? doc.activeElement.dataset.collection ?? null : null;
    const focusedBranch = tree.contains(doc.activeElement) ? doc.activeElement.dataset.branch ?? null : null;
    tree.replaceChildren();
    const allContainer = query('#collection-all');
    allContainer.replaceChildren();
    const allRow = element('div', 'collection-row all-items-row' + (!selected ? ' selected' : ''));
    const all = element('button', 'collection-chip');
    all.append(
      collectionIconNode('', 'icon:grid'),
      element('span', 'collection-name', isReadOnly() ? 'All shared items' : 'All items'),
      element('span', 'collection-count', String(state.sources.filter(matchesArchive).length))
    );
    if (inlineCollectionSearchOpen) all.tabIndex = -1;
    all.dataset.collection = '';
    all.setAttribute('aria-pressed', String(!selected));
    all.addEventListener('click', () => chooseCollection(''));
    if (selected && !isReadOnly()) {
      all.dataset.dropRemove = 'true';
      all.title = 'Drop here to remove from this collection. The item stays saved.';
    }
    allRow.append(all);
    allRow.dataset.folderRoot = 'true';
    allContainer.append(allRow);
    const names = collectionNames();
    const overviewBtn = query('#collections-overview-open');
    if (overviewBtn) overviewBtn.textContent = `Collections · ${names.length}`;
    else query('#collection-list-title').textContent = `Collections · ${names.length}`;

    function childrenOf(parent, container, seen = new Set()) {
      const list = element('ul');
      const children = getOrderedChildren(parent);
      for (const name of children) {
        if (inlineCollectionQuery && !inlineCollectionVisible.has(name)) continue;
        if (seen.has(name)) continue;
        seen.add(name);
        const item = element('li'), row = element('div', 'collection-row' + (name === selected ? ' selected' : ''));
        row.dataset.folder = name;
        const childCount = getOrderedChildren(name).length;
        if (childCount) {
          row.classList.add('has-children');
          const toggle = element('button', 'collection-toggle');
          toggle.dataset.branch = name;
          if (inlineCollectionSearchOpen) toggle.tabIndex = -1;
          if (inlineCollectionQuery) toggle.disabled = true;
          toggle.setAttribute('aria-label', `${collapsedCollections.has(name) && !inlineCollectionQuery ? 'Expand' : 'Collapse'} ${name} (${childCount} subcollection${childCount === 1 ? '' : 's'})`);
          toggle.setAttribute('aria-expanded', String(Boolean(inlineCollectionQuery) || !collapsedCollections.has(name)));
          const icon = doc.createElementNS('http://www.w3.org/2000/svg', 'svg');
          icon.setAttribute('viewBox', '0 0 12 12');
          icon.setAttribute('aria-hidden', 'true');
          const path = doc.createElementNS('http://www.w3.org/2000/svg', 'path');
          path.setAttribute('d', 'm4 2 4 4-4 4');
          path.setAttribute('stroke', 'currentColor');
          path.setAttribute('stroke-width', '1.5');
          path.setAttribute('fill', 'none');
          icon.append(path);
          toggle.append(icon);
          toggle.addEventListener('click', () => toggleCollectionBranch(name));
          row.append(toggle);
        } else row.append(element('span', 'collection-spacer'));
        const chip = collectionButton(name);
        if (inlineCollectionSearchOpen) {
          chip.dataset.searchMatch = String(!inlineCollectionQuery || inlineCollectionMatches.has(name));
          if (chip.dataset.searchMatch === 'false') chip.tabIndex = -1;
        }
        row.append(chip);
        if (!isReadOnly()) {
          const menu = collectionMenu(name);
          if (inlineCollectionSearchOpen) menu.querySelector('summary').tabIndex = -1;
          row.append(menu);
        }
        if (!inlineCollectionQuery) setupCollectionDrag(row, name);
        item.append(row);
        list.append(item);
        if (!collapsedCollections.has(name) || inlineCollectionQuery) childrenOf(name, item, seen);
      }
      if (children.length) container.append(list);
    }

    childrenOf(null, tree);
    arrangeCollectionColumns();
    tree.dataset.searching = String(inlineCollectionSearchOpen);
    if (inlineCollectionQuery && !inlineCollectionMatches.size) tree.append(element('p', 'collection-search-empty', 'No collections'));
    if (selected !== lastNavigatedCollection) {
      revealSelectedCollection();
      lastNavigatedCollection = selected;
    }
    if (focusedName !== null) [...tree.querySelectorAll('[data-collection]')].find(button => button.dataset.collection === focusedName)?.focus({preventScroll: true});
    else if (focusedBranch !== null) [...tree.querySelectorAll('[data-branch]')].find(button => button.dataset.branch === focusedBranch)?.focus({preventScroll: true});

    const crumbs = query('#collection-breadcrumbs');
    crumbs.replaceChildren();
    for (const name of collectionPath(selected).slice(0, -1)) {
      if (crumbs.childElementCount) crumbs.append(element('span', '', '/'));
      const button = element('button', '', name);
      button.addEventListener('click', () => chooseCollection(name));
      crumbs.append(button);
    }
    const title = query('#view-title');
    const trash = query('#archive-filter')?.value === 'trash';
    const label = selected || (isReadOnly() ? win.inntakeReadOnlyRootName : trash ? 'Trash' : 'All items');
    const previousName = title.querySelector('.view-name');
    const viewName = previousName?.textContent === label ? previousName : element('span', 'view-name', label);
    const trashBack = query('#trash-back');
    const titleWidthChanged = viewName !== previousName
      || Boolean(title.querySelector('.collection-icon')) !== Boolean(selected)
      || trashBack.hidden !== !trash;
    viewName.title = selected;
    title.replaceChildren(...(selected ? [collectionIconNode(selected), viewName] : [viewName]));
    query('#current-collection-menu').replaceChildren(collectionMenu(selected, true));
    trashBack.hidden = !trash;
    const returnTo = state.trashReturn?.collection || 'All items';
    trashBack.setAttribute('aria-label', `Back to ${returnTo}`);
    trashBack.title = `Back to ${returnTo}`;
    renderLinkedPlaylists(trash ? '' : selected);
    applyAppearance();
    if (titleWidthChanged) scheduleTitleFit();
  }

  listen(query('#collection-tree'), 'scroll', () => {
    rememberNavigationScroll();
    doc.querySelectorAll('.collection-menu[open]').forEach(menu => { menu.open = false; });
  }, true);

  function openCollectionDialog(create = false, parent = null, selectedName = null) {
    if (isReadOnly()) return;
    const select = query('#organize-collection');
    select.replaceChildren();
    const option = element('option', '', '+ New collection');
    option.value = '';
    select.append(option);
    for (const name of sortedCollections()) {
      const opt = element('option', '', collectionPath(name).join(' / '));
      opt.value = name;
      select.append(opt);
    }
    select.value = create ? '' : selectedName || query('#collection-filter')?.value || '';
    state.treeRevision = state.collectionIconRevision;
    state.treeSnapshot = currentSettingsState();
    query('#new-collection-name').value = '';
    query('#collection-save-status').textContent = '';
    query('#collection-dialog-title').textContent = create ? (parent ? 'New subcollection' : 'New collection') : 'Edit collection';
    const organizeField = query('#organize-collection-field');
    if (organizeField) organizeField.hidden = Boolean(create);
    loadCollectionForm(parent);
    const appearanceDetails = query('#collection-appearance-details');
    if (appearanceDetails) appearanceDetails.open = false;
    query('#collection-dialog').showModal();
  }

  function loadCollectionForm(parent = null) {
    const name = query('#organize-collection').value;
    query('#new-collection-label').hidden = false;
    query('#collection-name-label').textContent = name ? 'Name' : 'New collection name';
    query('#new-collection-name').value = name;
    query('#new-collection-name').disabled = Boolean(name && !state.collectionRenameAvailable);
    if (name && !state.collectionRenameAvailable) {
      query('#collection-save-status').textContent = 'Reload the app or restart the local library server to rename collections.';
    }
    collectionSelect(query('#collection-parent'), name ? state.collectionParents[name] : parent, 'Top level', name);
    query('#collection-pinned').checked = name ? state.pinnedCollections.includes(name) : false;
    const playlist = query('#collection-playlist');
    if (playlist) playlist.checked = Boolean(name && state.playlistCollections?.includes(name));
    const appearance = state.collectionAppearance[name];
    query('#collection-theme').value = appearance?.theme || '';
    query('#collection-motion').value = appearance ? !appearance.motion ? 'off' : appearance.motionOverride ? 'on' : 'system' : 'on';
    state.pickerIcon = state.collectionIcons[name] || null;
    query('#icon-custom').value = state.pickerIcon && !state.pickerIcon.startsWith('icon:') && !state.pickerIcon.startsWith('lucide:') ? state.pickerIcon : '';
    query('#icon-search').value = '';
    renderIconPicker(true);
    refreshIconPreview();
    refreshThemePreview(true);
  }

  function refreshThemePreview(resetColors = false) {
    const name = query('#organize-collection')?.value || query('#new-collection-name')?.value;
    const theme = query('#collection-theme')?.value;
    const parent = query('#collection-parent')?.value;
    const inherited = parent ? appearanceFor(parent) : {theme: name ? 'auto' : 'moss', motion: true, motionOverride: true, seed: name};
    const saved = state.collectionAppearance?.[name];
    const appearance = theme ? {theme, seed: name} : inherited;
    const palette = paletteFor(name, appearance);
    if (resetColors) {
      const colors = theme && saved?.theme === theme && saved.colors ? saved.colors : palette.slice(3);
      glowEdited = false;
      colors.forEach((color, i) => {
        query('#theme-color-' + i).value = color;
        query('#glow-hex-' + i).value = color;
      });
    }
    for (let i = 0; i < 3; i++) palette[3 + i] = query('#theme-color-' + i).value;
    query('#collection-motion').disabled = !theme;
    const preview = query('#theme-preview');
    preview.style.background = glowSurface(glowSurface(palette[0], palette[3], 22), palette[4], 9);
    ['--glow-a', '--glow-b', '--glow-c'].forEach((key, i) => preview.style.setProperty(key, palette[i + 3]));
    const sample = query('#theme-preview-name');
    sample.textContent = name || 'Collection';
    sample.style.color = accentOn(palette[3], '#49443f');
    const style = getCurrentStyle();
    if (style === 'pixel') {
      paintPixelLight(preview.querySelector('.inn-rays'), palette.slice(3), 1.7, palette[2]);
    } else if (style === 'pasteinn') {
      paintInnLight(preview.querySelector('.inn-rays'), palette.slice(3), 1.7, palette[0], palette[2]);
    }
    const motion = theme ? query('#collection-motion').value !== 'off' : inherited.motion;
    const explicit = theme ? query('#collection-motion').value === 'on' : inherited.motionOverride;
    preview.classList.toggle('motion-explicit', Boolean(explicit));
    for (const blob of preview.querySelectorAll('.ambient div')) blob.style.animationPlayState = motion ? 'running' : 'paused';
    query('#motion-note').textContent = win.matchMedia('(prefers-reduced-motion: reduce)').matches
      ? 'Reduce Motion is enabled on this device. Choose Animated to allow motion here.'
      : 'Preview updates as you choose. Save to apply to this collection.';
  }

  function editGlow(index, hex) {
    const theme = query('#collection-theme');
    if (!theme.value) {
      const parent = query('#collection-parent').value;
      const inherited = appearanceFor(parent);
      theme.value = parent ? inherited.theme : 'auto';
      query('#collection-motion').value = !inherited.motion ? 'off' : inherited.motionOverride ? 'on' : 'system';
    }
    glowEdited = true;
    query('#theme-color-' + index).value = hex;
    refreshThemePreview();
  }

  listen(query('#collection-new'), 'click', () => openCollectionDialog(true));
  listen(query('#playlist-collection-settings'), 'click', () => {
    if (isReadOnly()) return;
    const name = query('#collection-filter')?.value || sortedCollections()[0];
    query('#settings-dialog')?.close();
    openCollectionDialog(!name, null, name);
    if (name) query('#collection-playlist')?.focus();
    else {
      query('#collection-playlist').checked = true;
      query('#new-collection-name')?.focus();
    }
  });
  listen(query('#collection-theme'), 'change', () => refreshThemePreview(true));
  listen(query('#collection-parent'), 'change', () => refreshThemePreview(!glowEdited));
  listen(query('#collection-motion'), 'change', () => refreshThemePreview());
  for (let i = 0; i < 3; i++) {
    const swatch = query('#theme-color-' + i), hex = query('#glow-hex-' + i);
    const fromSwatch = () => {
      if (hex) hex.value = swatch.value;
      editGlow(i, swatch.value);
    };
    listen(swatch, 'input', fromSwatch);
    listen(swatch, 'change', fromSwatch);
    listen(hex, 'input', () => {
      if (/^#?[0-9a-f]{6}$/i.test(hex.value)) editGlow(i, '#' + hex.value.replace('#', ''));
    });
  }
  listen(query('#new-collection-name'), 'input', () => refreshThemePreview(!glowEdited));
  listen(query('#organize-collection'), 'change', () => loadCollectionForm());
  listen(query('#collection-dialog-close'), 'click', () => { if (!state.organizing) query('#collection-dialog')?.close(); });
  listen(query('#collection-dialog'), 'cancel', event => { if (state.organizing) event.preventDefault(); });

  listen(query('#collection-save'), 'click', async () => {
    if (state.organizing) return;
    const selected = query('#organize-collection').value;
    const name = query('#new-collection-name').value.trim();
    if (selected && name !== selected && !state.collectionRenameAvailable) {
      query('#collection-save-status').textContent = 'Reload the app or restart the local library server to rename collections.';
      return;
    }
    if (!name) {
      query('#collection-save-status').textContent = 'Enter a collection name.';
      query('#new-collection-name').focus?.();
      return;
    }
    if (name.length > 100 || /[\u0000-\u001f\u007f]/.test(name)) {
      query('#collection-save-status').textContent = 'Use a collection name up to 100 characters.';
      return;
    }
    for (const field of doc?.querySelectorAll('.theme-colors input[type=text]') || []) {
      if (!/^#?[0-9a-f]{6}$/i.test(field.value)) {
        query('#collection-save-status').textContent = 'Enter a six-digit hex colour.';
        field.focus?.();
        return;
      }
    }
    state.organizing = true;
    query('#collection-save').disabled = true;
    try {
      const nextParent = query('#collection-parent').value || null;
      const oldParent = selected ? (state.collectionParents[selected] || null) : null;
      const playlist = query('#collection-playlist')?.checked;
      const playlistChanged = typeof playlist === 'boolean' && playlist !== Boolean(selected && state.playlistCollections?.includes(selected));
      if (selected && name !== selected && nextParent !== oldParent) throw Error('Rename the collection first, then move it.');
      if (selected && name !== selected && state.editing && !await saveDraft(state.editing)) {
        query('#collection-save-status').textContent = 'Save or recover the open item before renaming its collection.';
        return;
      }
      let reparentHandled = false;
      if (selected && nextParent !== oldParent) {
        const check = await maybeConfirmServiceReparent(selected, oldParent, nextParent, playlistChanged);
        if (!check.proceed) { state.organizing = false; query('#collection-save').disabled = false; return; }
        reparentHandled = check.handled;
      }
      const appearance = query('#collection-theme').value
        ? {
            theme: query('#collection-theme').value,
            motion: query('#collection-motion').value !== 'off',
            motionOverride: query('#collection-motion').value === 'on',
            colors: [0, 1, 2].map(i => query('#theme-color-' + i).value),
          }
        : null;
      if (reparentHandled && !isBrowserLocal()) {
        await loadCatalog(true, {allowCollectionSave: true});
        updateFilters();
        query('#collection-filter').value = name;
        render();
        query('#collection-dialog').close();
        successStatus('Collection saved.');
        return;
      }
      const response = await libraryFetch('/api/collections', {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({
          name,
          ...(selected && name !== selected ? {previousName: selected} : {}),
          parent: nextParent,
          pinned: query('#collection-pinned').checked,
          ...(playlistChanged ? {playlist} : {}),
          appearance,
          icon: state.pickerIcon,
          create: !selected,
          revision: state.treeRevision,
        }),
      });
      const result = await response.json();
      if (!response.ok) throw Object.assign(new Error(result.error || 'Could not save this collection.'), {status: response.status});
      state.collectionParents = result.settings.parents;
      state.pinnedCollections = result.settings.pinned;
      state.playlistCollections = result.settings.playlistCollections || [];
      state.collectionAppearance = result.settings.appearance || {};
      state.collectionOrder = result.settings.order || [];
      state.collectionIcons = result.settings.icons;
      state.collectionIconRevision = result.revision;
      if (result.settings.collectionIds) state.collectionIds = result.settings.collectionIds;
      if (selected && name !== selected) {
        if (collapsedCollections.delete(selected)) { collapsedCollections.add(name); persistCollapsedCollections(); }
        for (const draft of drafts.values()) {
          if (draft.collections?.includes(selected)) draft.collections = draft.collections.map(value => value === selected ? name : value);
        }
        persistDrafts();
        await loadCatalog(true, {allowCollectionSave: true});
      }
      if (reparentHandled && isBrowserLocal()) {
        await win?.__inntakeSyncBoundWorkspace?.().catch(() => {});
      }
      updateFilters();
      query('#collection-filter').value = name;
      render();
      query('#collection-dialog').close();
      successStatus('Collection saved.');
    } catch (error) {
      if (error.status === 409) {
        const refreshed = await loadCatalog(true, {allowCollectionSave: true});
        if (refreshed !== false && !state.catalogError && state.treeSnapshot === currentSettingsState()) {
          state.treeRevision = state.collectionIconRevision;
          query('#collection-save-status').textContent = error.message + ' Collections refreshed. Your details are kept; press Save to retry.';
        } else {
          query('#collection-save-status').textContent = error.message + ' Your details are kept. Close and reopen the collection to review the saved settings.';
        }
      } else query('#collection-save-status').textContent = error.message;
    } finally {
      state.organizing = false;
      query('#collection-save').disabled = false;
    }
  });

  async function combineCollections(sourceName, targetName) {
    if (isReadOnly() || state.organizing) return;
    if (!sourceName || !targetName || sourceName === targetName) return;
    state.organizing = true;
    try {
      const response = await libraryFetch('/api/collections', {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({action: 'merge', source: sourceName, target: targetName, revision: state.collectionIconRevision}),
      });
      const result = await response.json();
      if (!response.ok) throw Error(result.error || 'Could not combine these collections.');
      if (query('#collection-filter')?.value === sourceName) query('#collection-filter').value = targetName;
      await loadCatalog(true);
      successStatus(`Combined “${sourceName}” into “${targetName}”.`);
      if (state.collectionsOverviewOpen) renderCollectionsOverview();
    } catch (error) {
      actionStatus(error.message || 'Could not combine these collections.');
    } finally {
      state.organizing = false;
    }
  }

  function renderCollectionsOverview() {
    const grid = query('#collections-overview-grid'), summary = query('#collections-overview-summary');
    if (!grid || !summary) return;
    const ordered = getFlattenedCollections();
    const readOnly = isReadOnly();
    const sharedCount = ordered.filter(isCollectionShared).length;
    summary.textContent = `${ordered.length} ${ordered.length === 1 ? 'collection' : 'collections'}`
      + (sharedCount ? ` · ${sharedCount} shared` : '')
      + ' · Drag cards or use arrows to organize, rename, or combine.';
    grid.replaceChildren();
    if (!ordered.length) {
      grid.append(element('p', 'hint', 'No collections yet. Create one to start organizing your library.'));
      return;
    }
    let draggedName = null;
    for (const name of ordered) {
      const card = element('article', 'collection-overview-card');
      card.dataset.overviewCollection = name;
      const accent = state.collectionAppearance[name]?.colors?.[0];
      if (accent) card.style.setProperty('--overview-accent', accent);
      const parent = state.collectionParents[name] || null;
      const siblings = getOrderedChildren(parent);
      const siblingIndex = siblings.indexOf(name);
      const childCount = getOrderedChildren(name).length;
      const countItems = collectionCount(name);

      const head = element('div', 'collection-overview-card-head');
      const openBtn = element('button', 'collection-overview-open');
      openBtn.type = 'button';
      openBtn.append(collectionIconNode(name), element('span', '', name));
      if (isCollectionShared(name)) openBtn.append(sharedIndicatorNode(name));
      openBtn.addEventListener('click', () => chooseCollection(name));
      head.append(openBtn);
      if (state.pinnedCollections.includes(name)) {
        const pin = element('span', 'collection-pin', '★');
        pin.title = 'Pinned';
        head.append(pin);
      }
      card.append(head);

      if (parent) {
        card.append(element('div', 'collection-overview-path', collectionPath(name).slice(0, -1).join(' / ')));
      }
      const meta = element('div', 'collection-overview-meta');
      meta.append(element('span', '', `${countItems} ${countItems === 1 ? 'item' : 'items'}`));
      if (childCount) meta.append(element('span', '', `${childCount} ${childCount === 1 ? 'subcollection' : 'subcollections'}`));
      if (isCollectionShared(name)) meta.append(element('span', '', state.currentSharedRepositories?.[name] ? 'Shared (collab)' : 'Shared link'));
      card.append(meta);

      if (!readOnly) {
        card.draggable = true;
        card.addEventListener('dragstart', event => {
          draggedName = name;
          event.dataTransfer?.setData('text/plain', name);
          if (event.dataTransfer) event.dataTransfer.effectAllowed = 'move';
        });
        card.addEventListener('dragover', event => {
          if (!draggedName || draggedName === name || inCollection(name, draggedName)) return;
          event.preventDefault();
          card.classList.add('drop-target');
        });
        card.addEventListener('dragleave', () => card.classList.remove('drop-target'));
        card.addEventListener('drop', event => {
          card.classList.remove('drop-target');
          if (!draggedName || draggedName === name || inCollection(name, draggedName)) return;
          event.preventDefault();
          const from = draggedName;
          draggedName = null;
          void moveCollection(from, name, 'before');
        });
        card.addEventListener('dragend', () => { draggedName = null; card.classList.remove('drop-target'); });

        const controls = element('div', 'collection-overview-controls');
        const up = element('button', 'secondary-action', '↑');
        up.type = 'button';
        up.title = `Move ${name} up`;
        up.setAttribute('aria-label', `Move ${name} up`);
        up.disabled = siblingIndex <= 0;
        up.addEventListener('click', () => { if (siblingIndex > 0) void moveCollection(name, siblings[siblingIndex - 1], 'before'); });

        const down = element('button', 'secondary-action', '↓');
        down.type = 'button';
        down.title = `Move ${name} down`;
        down.setAttribute('aria-label', `Move ${name} down`);
        down.disabled = siblingIndex < 0 || siblingIndex >= siblings.length - 1;
        down.addEventListener('click', () => { if (siblingIndex >= 0 && siblingIndex < siblings.length - 1) void moveCollection(name, siblings[siblingIndex + 1], 'after'); });

        const rename = element('button', 'secondary-action', 'Rename / Edit');
        rename.type = 'button';
        rename.addEventListener('click', () => { openCollectionDialog(false, name); });

        const mergeToggle = element('button', 'secondary-action', 'Combine…');
        mergeToggle.type = 'button';
        const mergeTargets = ordered.filter(candidate => candidate !== name && !inCollection(candidate, name));
        mergeToggle.disabled = !mergeTargets.length;

        controls.append(up, down, rename, mergeToggle);
        card.append(controls);

        if (mergeTargets.length) {
          const mergeRow = element('div', 'collection-overview-merge');
          mergeRow.hidden = true;
          const select = element('select');
          select.setAttribute('aria-label', `Combine ${name} into`);
          for (const target of mergeTargets) {
            const opt = element('option', '', collectionPath(target).join(' / '));
            opt.value = target;
            select.append(opt);
          }
          const confirmBtn = element('button', '', 'Combine');
          confirmBtn.type = 'button';
          confirmBtn.addEventListener('click', () => {
            const target = select.value;
            if (!target) return;
            void combineCollections(name, target);
          });
          mergeRow.append(select, confirmBtn);
          mergeToggle.addEventListener('click', () => { mergeRow.hidden = !mergeRow.hidden; });
          card.append(mergeRow);
        }
      }
      grid.append(card);
    }
  }

  listen(query('#collections-overview-open'), 'click', () => setCollectionsOverview(!state.collectionsOverviewOpen));
  listen(query('#collections-overview-close'), 'click', () => setCollectionsOverview(false));
  listen(query('#collections-overview-new'), 'click', () => openCollectionDialog(true));

  function renderSharedRepositories(repositories) {
    const nav = query('#shared-collections');
    if (!nav) return;
    if (isReadOnly()) { nav.replaceChildren(); nav.hidden = true; return; }
    nav._repositoriesKey = JSON.stringify([repositories, state.collectionIds]);
    nav.replaceChildren();
    const here = isBrowserLocal() && new URL(loc.href).searchParams.get('library')?.toLowerCase();
    if (here) {
      const home = element('a', '', '← My library');
      home.href = new URL(loc.pathname, loc.origin).href;
      nav.append(home);
    }
    for (const [name, repo] of Object.entries(repositories || {})) {
      if (typeof repo !== 'string' || !/^[a-z0-9][a-z0-9-]{0,38}\/[a-z0-9_.-]{1,100}$/i.test(repo) || repo.split('/')[1].match(/^\.{1,2}$/) || repo.toLowerCase() === here) continue;
      const url = isBrowserLocal() ? new URL(loc.pathname, loc.origin) : new URL('https://inntake.app/app/');
      url.searchParams.set('library', repo.toLowerCase());
      url.searchParams.set('collection', name);
      const link = element('a', '', name);
      link.href = url.href;
      link.title = 'Shared collection · ' + repo;
      const marker = element('span', '', '↗');
      marker.setAttribute('aria-hidden', 'true');
      link.prepend(marker);
      nav.append(link);
    }
    loadShareModule?.().then(mod => {
      const mounts = mod.readLocalMounts();
      for (const mount of mounts) {
        const targetBase = new URL('./shared.html', loc.href).href;
        const link = element('a', '', mount.collection_name);
        link.href = mod.buildMountOpenUrl(targetBase, mount.collection_id, mount.source_endpoint);
        const parentName = mount.local_parent_id
          ? (Object.entries(state.collectionIds).find(([, cid]) => cid === mount.local_parent_id)?.[0] || mount.local_parent_id)
          : '';
        link.title = `Mounted shared collection (${mount.collection_id})${parentName ? ` · under ${parentName}` : ''}`;
        const marker = element('span', '', '↗');
        marker.setAttribute('aria-hidden', 'true');
        link.prepend(marker);
        nav.append(link);
      }
      nav.hidden = !nav.childElementCount;
    }).catch(() => {});
    nav.hidden = !nav.childElementCount;
  }

  listen(win, 'inntake-mounts-changed', () => { renderSharedRepositories(state.currentSharedRepositories); });

  const searchDialog = query('#collection-search-dialog');
  if (searchDialog) {
    let collectionSearchKey = [], collectionSearchIndex = [];
    collectionFinder = createCollectionSearch({
      dialog: searchDialog,
      input: query('#collection-search-input'),
      results: query('#collection-search-results'),
      inlineWrap: query('#collection-inline-search'),
      inlineInput: query('#collection-inline-input'),
      inlineTree: query('#collection-tree'),
      inlineButton: query('#collection-search-open'),
      getRows() {
        const key = [state.sources, state.collectionParents, state.collectionOrder, state.collectionIcons];
        if (key.some((value, index) => value !== collectionSearchKey[index])) {
          collectionSearchKey = key;
          collectionSearchIndex = collectionSearchRows(sortedCollections(), collectionPath);
        }
        return collectionSearchIndex;
      },
      icon: name => collectionIconNode(name),
      choose: chooseCollection,
      create: isReadOnly() ? null : name => {
        openCollectionDialog(true);
        const input = query('#new-collection-name');
        input.value = name;
        input.dispatchEvent(new Event('input', {bubbles: true}));
        input.focus();
      },
      onInlineToggle: setInlineCollectionSearch,
      onInlineQuery: filterInlineCollections,
      getInlineButtons: () => [...(query('#collection-tree')?.querySelectorAll('.collection-chip') || [])].filter(button => button.dataset.searchMatch === 'true'),
    });
    listen(query('#mobile-collection-search'), 'click', collectionFinder.open);
    listen(doc, 'keydown', event => {
      if (event.defaultPrevented || event.isComposing || event.repeat || event.ctrlKey || event.metaKey || event.altKey
          || event.key.toLowerCase() !== 's'
          || event.target.closest('input,textarea,select,[contenteditable=true],[contenteditable=""],[role=textbox]')
          || doc.querySelector('dialog[open]')) return;
      event.preventDefault();
      collectionFinder.open();
    });
  }

  function dispose() {
    if (titleFitFrame && cancelRaf) cancelRaf(titleFitFrame);
    titleFitFrame = 0;
    for (const off of cleanups) off();
    cleanups.length = 0;
  }

  return {
    orderedChildren: getOrderedChildren,
    flattenedCollections: getFlattenedCollections,
    placedOrder: getPlacedOrder,
    collectionSettingsState: currentSettingsState,
    isCollectionShared,
    setCollectionsOverview,
    chooseCollection,
    verifyCollectionLifecycleAccess,
    changeCollectionLifecycle,
    renderCollectionTrash,
    collectionMenu,
    applyCollectionSettings,
    maybeConfirmServiceReparent,
    moveCollection,
    rememberNavigationScroll,
    arrangeCollectionColumns,
    revealSelectedCollection,
    navigationScrollerAt,
    scheduleTitleFit,
    setInlineCollectionSearch,
    filterInlineCollections,
    drawTreeContext,
    drawCollectionShortcuts: drawTreeContext,
    openCollectionDialog,
    loadCollectionForm,
    refreshThemePreview,
    editGlow,
    renderCollectionsOverview,
    combineCollections,
    renderSharedRepositories,
    get isInlineCollectionSearchOpen() { return inlineCollectionSearchOpen; },
    dispose,
  };
}
