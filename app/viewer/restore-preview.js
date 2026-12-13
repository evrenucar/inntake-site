// Ephemeral reading surface. Never a catalog, asset resolver, editor or sync input.
export function createRestorePreview({anchor, enabled, window: host = globalThis.window, document: doc = globalThis.document} = {}) {
  const noop = {catalogAccepted() {}, clear() {}};
  if (!enabled || !anchor || !host || !doc) return noop;
  const node = (tag, text) => { const result = doc.createElement(tag); if (text !== undefined) result.textContent = text; return result; };
  const currentNamespace = () => { const scope = new URL(host.location.href).searchParams.get('library'); return scope === null ? 'personal' : 'mount:' + scope.toLowerCase(); };
  const namespace = currentNamespace();
  const generation = () => { try { return host.localStorage.getItem('inntake-github-session-generation-v1'); } catch { return undefined; } };
  const section = node('section'); section.hidden = true; section.dataset.restorePreview = '';
  section.setAttribute('aria-label', 'Read-only library restore preview');
  section.style.cssText = 'max-width:860px;margin:20px auto;padding:20px;border:1px solid var(--line);border-radius:14px;';
  anchor.before(section);
  let snapshot = null, ownerGeneration, paused = false, complete = false, status;
  function clear() {
    snapshot = null; complete = false; paused = false;
    section.hidden = true; section.replaceChildren();
  }
  function current() { if (snapshot && (generation() !== ownerGeneration || currentNamespace() !== namespace)) clear(); return Boolean(snapshot); }
  function updateStatus() {
    if (!current() || !status) return;
    const remaining = Math.max(0, snapshot.total - snapshot.completed);
    status.textContent = complete ? 'Opening the complete library…' : paused
      ? `Restore paused · ${remaining} files still needed. This preview is available only in this open tab. Retry sync in Settings.`
      : `${snapshot.notes.length} active notes ready to read · ${remaining} files still downloading. Images and original attachments are not available in this preview.`;
  }
  function show(detail) {
    snapshot = detail; ownerGeneration = detail.generation; paused = false; complete = false;
    const title = node('h2', 'Your notes · read-only preview');
    status = node('p'); status.setAttribute('role', 'status'); status.setAttribute('aria-live', 'polite');
    const explanation = node('p', 'Full restore is still in progress. Preview notes cannot be edited or deleted. New captures above stay saved on this device and will merge when restore finishes.');
    const collections = node('p', 'Collections: ' + (detail.collections.length ? detail.collections.join(', ') : 'None'));
    const list = node('div'); list.dataset.restorePreviewNotes = '';
    for (const note of detail.notes) {
      const row = node('details'), summary = node('summary', note.title), body = node('pre', note.body);
      body.style.cssText = 'white-space:pre-wrap;overflow-wrap:anywhere;font:inherit;';
      row.append(summary);
      if (note.collections.length) row.append(node('p', note.collections.join(' · ')));
      if (note.attachments) row.append(node('p', `${note.attachments} original ${note.attachments === 1 ? 'file' : 'files'} · available after full restore`));
      row.append(body); list.append(row);
    }
    const hide = node('button', 'Hide preview'); hide.type = 'button'; hide.className = 'secondary-action';
    hide.addEventListener('click', () => { section.hidden = true; });
    section.replaceChildren(title, status, explanation, collections, list, hide);
    section.hidden = false; updateStatus();
  }
  host.addEventListener('inntake-restore-preview', event => {
    const detail = event.detail;
    if (!detail || detail.scope !== namespace || currentNamespace() !== namespace) { if (currentNamespace() !== namespace) clear(); return; }
    if (detail.type === 'clear') { clear(); return; }
    if (detail.type === 'ready') {
      if (!Object.hasOwn(detail, 'generation') || detail.generation !== generation() || !Array.isArray(detail.notes) || !Array.isArray(detail.collections)) { clear(); return; }
      show(detail); return;
    }
    if (!current() || detail.binding !== snapshot.binding) return;
    if (detail.type === 'paused') paused = true;
    if (detail.type === 'complete') complete = true;
    updateStatus();
  });
  host.addEventListener('inntake-sync-progress', event => {
    if (!current()) return;
    const detail = event.detail;
    if (!detail || !Number.isInteger(detail.total) || detail.total < 1 || !Number.isInteger(detail.completed) || detail.completed < 0 || detail.completed > detail.total) return;
    snapshot = {...snapshot, completed: detail.completed, total: detail.total}; updateStatus();
  });
  host.addEventListener('inntake-sync-state', event => {
    if (['', 'auth', 'workspace', 'conflict'].includes(event.detail)) clear();
    else if (['offline', 'waiting', 'paused'].includes(event.detail) && current()) { paused = true; updateStatus(); }
  });
  host.addEventListener('inntake-connection-changed', clear);
  host.addEventListener('inntake-local-edit', clear);
  host.addEventListener('inntake-library-imported', clear);
  host.addEventListener('storage', event => { if (event.key === 'inntake-github-session-generation-v1') current(); });
  host.addEventListener('pageshow', current);
  doc.addEventListener('visibilitychange', current);
  return {clear, catalogAccepted(catalog) { if (current() && catalog.deviceSnapshotPresent === true && (complete || catalog.sources?.length)) clear(); }};
}
