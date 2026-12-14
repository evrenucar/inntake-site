const formats = {
  zip:   ['zip', 'Restore the items, collection structure and files in Inntake.'],
  markdown: ['zip', 'Unzip and open Index.md or open the folder as an Obsidian vault.'],
  html:  ['html', 'Read offline in a browser with saved images and PDF downloads.'],
  print: ['html', 'Choose Save as PDF in the print dialog. Attached PDFs are separate files.'],
  png:   ['png', 'A visual index of titles and saved images for 1 to 100 items.'],
};
const quantity = (n, label) => n + ' ' + label + (n === 1 ? '' : 's');

export function exportPreview(collections, sources, itemData, itemCollections, allActive = false) {
  const names = new Set(collections.map(entry => entry.name));
  const expectedIds = [];
  for (const source of sources) {
    const item = itemData(source);
    if (!item.archived && !item.trashed && (allActive || itemCollections(source).some(name => names.has(name)))) {
      expectedIds.push(source.id);
    }
  }
  return {selection: collections.map(({name,id}) => ({name,id})), expectedIds};
}

export function downloadCopy(doc, blob, name, extension) {
  const link = doc.createElement('a');
  const url = URL.createObjectURL(blob);
  try {
    link.href = url;
    link.download = 'inntake-' + name + '-' + new Date().toISOString().slice(0, 10) + '.' + extension;
    doc.body.append(link);
    link.click();
  } finally {
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 30000);
  }
}

// Open the window in the click handler. Only insert the generated, script-free
// offline document, and wait for every local image before starting print.
async function printCopy(target, blob) {
  const parsed = new DOMParser().parseFromString(await blob.text(), 'text/html');
  if (target.closed) throw Error('Print window closed.');
  const doc = target.document;
  doc.documentElement.replaceChildren(doc.importNode(parsed.head, true), doc.importNode(parsed.body, true));
  await Promise.all([...doc.images].map(image => image.decode()));
  if (target.closed) throw Error('Print window closed.');
  target.focus();
  target.print();
}

export function setupCollectionExports({
  query, doc, win, listen, state, sortedCollections, collectionPath, itemData, itemCollections,
  drafts, libraryFetch, isReadOnly,
}) {
  const fields = query('#export-fields'), settings = query('#collection-export'), share = query('#share-export');
  if (!fields?.content || !settings || !share || isReadOnly()) return;
  const choices = settings.querySelector('.export-choices');

  async function requestCopy(current, format) {
    if (state.saving || state.captureSaving || current.expectedIds.some(id => drafts?.has(id))) {
      throw Error('Finish saving your edits before exporting these items.');
    }
    const response = await libraryFetch('/api/export', {
      method: 'POST', headers: {'Content-Type':'application/json'},
      body: JSON.stringify({...current, format}),
    });
    if (!response.ok) throw Error((await response.json().catch(() => null))?.error || 'Could not export this selection.');
    return response.blob();
  }

  function mount(host) {
    const controls = host.querySelector('.export-controls');
    controls.append(fields.content.cloneNode(true));
    const format = controls.querySelector('select'), button = controls.querySelector('button');
    const status = controls.querySelector('.export-status'), count = controls.querySelector('.export-count');
    const help = controls.querySelector('.export-help');
    let preview, busy = false;

    function update() {
      const n = preview?.expectedIds.length || 0;
      const invalidSize = format.value === 'png' && (n === 0 || n > 100);
      button.disabled = busy || !preview?.selection.length || invalidSize;
      button.textContent = busy ? 'Preparing…' : format.value === 'print' ? 'Print / PDF' : 'Download';
      format.disabled = busy;
      help.textContent = formats[format.value][1];
      if (!busy) status.textContent = '';
    }
    listen(format, 'change', update);
    listen(button, 'click', async () => {
      if (busy || button.disabled || isReadOnly()) return;
      const current = preview, mode = format.value;
      const printing = mode === 'print';
      let target;
      try {
        if (printing) {
          target = win.open('', '_blank');
          if (!target) throw Error('Allow pop-ups or download the offline page and print it in your browser.');
          target.opener = null;
          target.document.title = 'Preparing print view…';
        }
        busy = true;
        update();
        status.textContent = 'Preparing your copy…';
        const blob = await requestCopy(current, printing ? 'html' : mode);
        if (printing) await printCopy(target, blob);
        else {
          const first = current.selection[0].name;
          const name = current.selection.length === 1 ? [...first.replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-|-$/g, '')].slice(0,48).join('') : 'collections';
          downloadCopy(doc, blob, (name || 'collection') + (mode === 'markdown' ? '-markdown' : ''), formats[mode][0]);
        }
        status.textContent = printing ? 'Print view opened.' : 'Download started.';
      } catch (error) {
        target?.close();
        status.textContent = error.message || 'Could not create the export.';
      } finally {
        const message = status.textContent;
        busy = false;
        update();
        if (current === preview) status.textContent = message;
      }
    });
    return selected => {
      preview = exportPreview(selected, state.sources, itemData, itemCollections);
      count.textContent = selected.length ? quantity(selected.length, 'collection') + ' · ' +
        quantity(preview.expectedIds.length, 'active item') : 'Choose at least one collection.';
      update();
    };
  }

  const showShare = mount(share), showSettings = mount(settings);
  const entries = () => sortedCollections().map(name => ({
    name, id: state.collectionIds[name] || null, path: collectionPath(name),
  }));
  const markdown = query('#markdown-library'), download = query('#markdown-download');
  if (markdown && download) {
    markdown.hidden = false;
    const status = markdown.querySelector('.export-status');
    listen(download, 'click', async () => {
      if (download.disabled || isReadOnly()) return;
      download.disabled = true;
      status.textContent = 'Preparing Markdown…';
      try {
        const preview = exportPreview(entries(), state.sources, itemData, itemCollections, true);
        if (!preview.expectedIds.length) throw Error('There are no active items to export.');
        const blob = await requestCopy({...preview, allActive:true}, 'markdown');
        downloadCopy(doc, blob, 'library-markdown', 'zip');
        status.textContent = 'Download started.';
      } catch (error) { status.textContent = error.message; }
      finally { download.disabled = false; }
    });
  }
  listen(query('#share-dialog'), 'inntake-share-collection', event => {
    const selected = entries().filter(row => row.path.includes(event.detail));
    share.open = false;
    share.hidden = !selected.length || isReadOnly();
    if (!share.hidden) showShare(selected);
  });

  let rows = [];
  const previewSettings = () => showSettings(rows.filter(row => row.input.checked));
  listen(choices, 'change', event => {
    const source = rows.find(row => row.input === event.target);
    if (!source) return;
    for (const row of rows) {
      if (row.path.includes(source.name)) row.input.checked = source.input.checked;
    }
    previewSettings();
  });
  return () => {
    rows = entries();
    settings.hidden = !rows.length || isReadOnly();
    if (settings.hidden) return;
    const active = query('#collection-filter')?.value;
    const fragment = doc.createDocumentFragment();
    for (const row of rows) {
      const label = doc.createElement('label');
      label.style.paddingInlineStart = (8 + 14 * Math.min(row.path.length - 1, 6)) + 'px';
      const box = row.input = doc.createElement('input');
      box.type = 'checkbox';
      box.value = row.name;
      box.checked = !!active && row.path.includes(active);
      box.setAttribute('aria-label', row.path.join(' / '));
      label.append(box, row.name);
      fragment.append(label);
    }
    choices.replaceChildren(fragment);
    previewSettings();
  };
}
