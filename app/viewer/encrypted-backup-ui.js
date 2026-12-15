import {createRecoveryKey, openBackup, sealBackup} from '../storage/encrypted-backup.js';
import {downloadCopy} from './collection-export-ui.js';

const idleMs = 5 * 60 * 1000;

export function setupEncryptedBackup({query, doc, win, listen, dialog, exportZip, importZip, checkSaved}) {
  const panel = query('#encrypted-backup');
  if (!panel || !win?.crypto?.subtle || !dialog) return;
  const control = id => query('#encrypted-backup-' + id);
  const create = control('create'), generator = control('export'), key = control('key');
  const copy = control('copy'), saved = control('saved'), download = control('download');
  const choose = control('choose'), file = control('file'), recovery = control('import');
  const password = query('#encrypted-restore-key'), verify = control('verify'), restore = control('restore');
  const session = control('session'), lockButton = control('lock'), status = control('status');
  const pane = panel.closest('[data-settings-pane]');
  let generation = 0, timeout, expires, busy = false, importing = false;
  panel.hidden = false;

  function refresh() {
    const active = !session.hidden;
    create.hidden = active;
    choose.hidden = !generator.hidden;
    create.disabled = importing;
    file.disabled = busy || importing;
    password.disabled = busy;
    verify.disabled = restore.disabled = busy || !password.value.trim();
    saved.disabled = copy.disabled = busy;
    download.disabled = busy || !saved.checked;
  }

  function lock(message = '') {
    generation++;
    win.clearTimeout(timeout);
    expires = null;
    busy = false;
    key.value = password.value = file.value = '';
    saved.checked = false;
    session.hidden = generator.hidden = recovery.hidden = true;
    status.textContent = message;
    refresh();
  }

  function expired() {
    // Suspended mobile pages can resume before their timers have fired.
    if (!expires || Date.now() < expires) return false;
    lock('Key cleared after five minutes. Start again to continue.');
    return true;
  }
  function touch() {
    if (session.hidden || expired()) return;
    win.clearTimeout(timeout);
    expires = Date.now() + idleMs;
    timeout = win.setTimeout(expired, idleMs);
  }
  function current(id) {
    return id === generation && !expired() && dialog.open && !pane.hidden;
  }
  listen(dialog, 'close', () => lock());
  listen(pane, 'inntake-leave-settings', () => lock());
  listen(win, 'pagehide', () => lock());
  listen(doc, 'visibilitychange', expired);
  listen(lockButton, 'click', () => { lock('Key cleared.'); create.focus(); });
  listen(create, 'click', () => {
    if (importing) return;
    lock();
    try { key.value = createRecoveryKey(); }
    catch { lock('Could not generate a key on this device.'); return; }
    generator.hidden = session.hidden = false;
    refresh();
    touch();
    key.select();
  });
  listen(copy, 'click', async () => {
    const id = generation;
    if (generator.hidden || !current(id)) return;
    touch();
    key.select();
    try {
      await win.navigator.clipboard.writeText(key.value);
      if (current(id)) status.textContent = 'Key copied. Save it separately before downloading.';
    } catch {
      if (current(id)) status.textContent = 'Copy the selected key using your device’s Copy command.';
    }
  });
  listen(saved, 'change', () => { touch(); refresh(); });
  listen(file, 'change', () => {
    if (importing || busy || !file.files.length) return;
    generation++;
    password.value = '';
    status.textContent = '';
    recovery.hidden = session.hidden = false;
    refresh();
    touch();
    password.focus();
  });
  listen(password, 'input', () => { touch(); refresh(); });

  async function run(action) {
    const id = generation;
    if (busy || importing || !current(id)) return;
    if (action === 'download' ? generator.hidden || !saved.checked
      : recovery.hidden || !file.files.length || !password.value.trim()) return;
    touch();
    busy = true;
    refresh();
    try {
      if (action === 'download') {
        status.textContent = 'Preparing encrypted backup…';
        const zip = await exportZip();
        if (!current(id)) return;
        const encrypted = await sealBackup(zip, key.value);
        if (!current(id)) return;
        downloadCopy(doc, encrypted, 'library', 'inntake');
        lock('Download started. Choose the saved file below to verify it with your key.');
        return;
      }
      status.textContent = 'Checking encrypted backup…';
      const zip = await openBackup(file.files[0], password.value);
      if (!current(id)) return;
      if (action === 'verify') {
        const {parseArchive} = await import('../storage/library-archive.js');
        const {normalizeLibrary} = await import('../storage/library-schema.js');
        const {backup} = await parseArchive(zip, normalizeLibrary);
        const count = backup.items.length;
        if (current(id)) status.textContent = 'Verified ' + count + (count === 1 ? ' item.' : ' items.') + ' Your library is unchanged.';
      } else {
        checkSaved();
        // Clear the key before handing the ZIP to the existing atomic import.
        // Once submitted, a successful import may finish after Settings closes.
        importing = true;
        lock('Importing backup…');
        const transaction = generation;
        try {
          const message = await importZip(zip, 'application/zip');
          if (transaction === generation) status.textContent = message;
        } catch (error) {
          if (transaction === generation) status.textContent = error.message;
        } finally { importing = false; refresh(); }
      }
    } catch (error) {
      if (!current(id)) return;
      password.value = '';
      status.textContent = error.message;
    } finally {
      if (id === generation) { busy = false; refresh(); }
    }
  }
  listen(download, 'click', () => run('download'));
  listen(verify, 'click', () => run('verify'));
  listen(restore, 'click', () => run('restore'));
  lock();
  return lock;
}
