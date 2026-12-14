// Library defaults travel through the existing library sync. Overrides are
// browser-local, independent for each setting and each library.
const deviceKey = (state, field) => 'inntake-address-' + field + ':' + state.libraryId;
function deviceValue(storage, state, field) {
  try { return storage?.getItem(deviceKey(state, field)) ?? null; }
  catch { return field === 'capture' ? 'ask' : null; }
}

export function addressMode(storage, state) {
  const mode = deviceValue(storage, state, 'capture') ?? state.addressCaptureMode;
  return mode === 'instant' ? 'instant' : 'ask';
}

// null means a configured destination was removed or hasn't synced yet.
// An empty string deliberately leaves links unfiled in All items.
export function addressDefault(storage, state) {
  const id = deviceValue(storage, state, 'collection') ?? state.addressCaptureCollectionId;
  if (!id) return '';
  return Object.keys(state.collectionIds || {}).find(name => state.collectionIds[name] === id) ?? null;
}

export function setupAddressSettings({
  query, storage, state, listen, win, libraryFetch, loadCatalog, sortedCollections, collectionPath, element,
}) {
  const group = query('#address-capture-settings');
  if (!group) return;
  const mode = query('#address-capture-mode');
  const destination = query('#address-capture-collection');
  const device = query('#address-capture-device');
  const localDestination = query('#address-capture-device-collection');
  const status = query('#address-capture-status');
  const controls = [mode, destination, device, localDestination];
  let saving = false;
  group.hidden = false;

  function showCollections(select, choices, selectedId, local) {
    const options = [];
    function add(label, value, selected) {
      const option = element('option', '', label);
      option.value = value;
      option.selected = selected;
      options.push(option);
    }
    if (local) add('Use library default', 'inherit', selectedId === null);
    add('No collection', '', selectedId === '');
    for (const {name, path} of choices) add(path, name, !!selectedId && state.collectionIds[name] === selectedId);
    if (selectedId && !options.some(option => option.selected)) {
      add('Collection unavailable', '', true);
      options.at(-1).disabled = true;
    }
    select.replaceChildren(...options);
  }

  function show() {
    if (saving) return;
    for (const control of controls) control.disabled = !state.libraryId;
    mode.value = state.addressCaptureMode === 'instant' ? 'instant' : 'ask';
    device.value = deviceValue(storage, state, 'capture') ?? 'inherit';
    const localId = deviceValue(storage, state, 'collection');
    const choices = sortedCollections().map(name => ({name, path: collectionPath(name).join(' / ')}));
    showCollections(destination, choices, state.addressCaptureCollectionId || '', false);
    showCollections(localDestination, choices, localId, true);
    query('#address-device-summary').textContent = device.value === 'inherit' && localId === null
      ? 'Using defaults' : 'Custom settings';
    const name = addressDefault(storage, state);
    const target = name ? collectionPath(name).join(' / ') : 'All items';
    status.textContent = name === null ? 'Your default collection is unavailable. Choose another or review each link.'
      : addressMode(storage, state) === 'instant'
        ? 'Links can save to ' + target + ' without asking, even in shared collections. Playlists still ask first.'
        : 'Review each link before saving to ' + target + '.';
  }

  async function saveLibrary(change) {
    const response = await libraryFetch('/api/settings/address-capture', {
      method: 'POST', headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({...change, revision: state.collectionIconRevision}),
    });
    const result = await response.json();
    if (!response.ok) {
      if (response.status === 409) await loadCatalog(true);
      throw new Error(result.error || 'Could not change the library default.');
    }
    state.addressCaptureMode = result.addressCaptureMode;
    state.addressCaptureCollectionId = result.addressCaptureCollectionId;
    state.collectionIds = result.collectionIds;
    state.collectionIconRevision = result.revision;
  }

  async function save(control) {
    if (control === mode) return saveLibrary({mode: mode.value});
    if (control === destination) return saveLibrary({collection: destination.value});
    const key = deviceKey(state, control === device ? 'capture' : 'collection');
    const value = control.value;
    if (control === localDestination && value && control.selectedIndex !== 0 && !Object.hasOwn(state.collectionIds, value)) {
      await saveLibrary({ensureCollection: value});
    }
    try {
      if (control.selectedIndex === 0) storage.removeItem(key);
      else storage.setItem(key, control === device ? value : value ? state.collectionIds[value] : '');
    } catch { throw new Error('Could not save this device’s preference.'); }
  }

  for (const control of controls) listen(control, 'change', async () => {
    if (saving || !state.libraryId) return;
    saving = true;
    for (const field of controls) field.disabled = true;
    status.textContent = 'Saving…';
    let error = '';
    try { await save(control); }
    catch (reason) { error = reason.message; }
    finally {
      saving = false;
      show();
      if (error) status.textContent = error;
    }
  });
  const refresh = () => {
    if (query('#settings-dialog')?.open && !group.closest('.settings-pane')?.hidden) show();
  };
  listen(win, 'storage', event => { if (!event.key || event.key.startsWith('inntake-address-')) refresh(); });
  listen(win, 'inntake-viewer-ready', refresh);
  return show;
}
