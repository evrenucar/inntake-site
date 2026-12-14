export const iconPaths = {
  grid: ['All items', 'M3 3h7v7H3ZM14 3h7v7h-7ZM3 14h7v7H3ZM14 14h7v7h-7Z'],
  folder: ['Folder', 'M3 7V5h6l2 2h10v13H3Z'],
  cpu: ['Electronics', 'M7 7h10v10H7Z M10 10h4v4h-4Z M9 3v4m6-4v4m-6 10v4m6-4v4M3 9h4m-4 6h4m10-6h4m-4 6h4'],
  bolt: ['Energy', 'm13 2-9 12h7l-1 8 10-13h-8Z'],
  code: ['Programming', 'm8 6-6 6 6 6m8-12 6 6-6 6m-3-15-2 18'],
  book: ['Reading', 'M12 5v15M3 4c3-1 6-1 9 1 3-2 6-2 9-1v15c-3-1-6-1-9 1-3-2-6-2-9-1Z'],
  bulb: ['Ideas', 'M9 18h6m-6 3h6M8 14a7 7 0 1 1 8 0l-1 3H9Z'],
  film: ['Video', 'M3 3h18v18H3Zm0 6h18M3 15h18M8 3v18m8-18v18'],
  tool: ['Making', 'M14 6a5 5 0 0 0-6 6L2 18l4 4 6-6a5 5 0 0 0 6-6l-4 2-2-2Z'],
  leaf: ['Nature', 'M20 3C8 2 2 8 5 16c8 5 16-1 15-13ZM4 21l11-11'],
  heart: ['Personal', 'M20 5c-3-3-7-1-8 2-1-3-5-5-8-2-5 5 1 10 8 16C19 15 25 10 20 5Z'],
  briefcase: ['Work', 'M3 7h18v14H3ZM8 7V3h8v4M3 12c6 3 12 3 18 0m-9 0v4'],
  compass: ['Exploration', 'M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0Zm-6-3-2 5-4 1 2-5Z'],
  globe: ['Web', 'M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0ZM3 12h18M12 3c-5 5-5 13 0 18 5-5 5-13 0-18Z'],
  note: ['Notes', 'M5 3h11l4 4v14H5Zm10 0v5h5M8 12h8m-8 4h6'],
  image: ['Images', 'M3 3h18v18H3Zm0 14 6-7 5 5 3-3 4 5M16 7h1'],
  music: ['Music', 'M9 18V5l12-2v13M9 8l12-2M9 18c0 4-7 4-7 0s7-4 7 0Zm12-2c0 4-7 4-7 0s7-4 7 0Z'],
  home: ['Home', 'm2 11 10-9 10 9M5 9v12h14V9m-10 12v-8h6v8'],
  star: ['Favorites', 'm12 2 3 6 7 1-5 5 1 7-6-3-6 3 1-7-5-5 7-1Z'],
};

const popularIconNames = [
  'folder', 'lightbulb', 'bookmark', 'book-open', 'wrench', 'cpu', 'circuit-board', 'bot', 'code', 'terminal',
  'database', 'server', 'house', 'camera', 'image', 'video', 'youtube', 'music', 'headphones', 'coffee',
  'sprout', 'microscope', 'flask-conical', 'atom', 'rocket', 'plane', 'bike', 'car', 'map', 'compass',
  'palette', 'brush', 'pencil', 'notebook', 'list-todo', 'calendar', 'heart', 'star', 'archive', 'package',
  'layers', 'network', 'shield', 'key', 'gamepad-2', 'lamp', 'sun', 'moon',
];

const allowedSvgTags = ['path', 'circle', 'rect', 'line', 'polyline', 'polygon', 'ellipse'];
const allowedSvgAttrs = [
  'd', 'x', 'y', 'x1', 'x2', 'y1', 'y2', 'cx', 'cy', 'r', 'rx', 'ry', 'width', 'height', 'points',
  'fill', 'stroke', 'stroke-width', 'stroke-linecap', 'stroke-linejoin', 'opacity', 'transform',
];

export function suggestedIcon(name) {
  const rules = [
    [/plc|electro|elektr|automation|otomasyon|arduino|circuit|devre/i, 'cpu'],
    [/program|code|software|yazılım|yazilim|app\b/i, 'code'],
    [/video|youtube|watch|izle/i, 'film'], [/read|book|kitap|oku/i, 'book'],
    [/idea|fikir/i, 'bulb'], [/music|müzik|muzik|mp3|audio|dac|sound/i, 'music'],
    [/design|tasarım|tasarim|image|photo|foto/i, 'image'],
    [/garden|nature|bahçe|bahce|plant/i, 'leaf'], [/home|ev\b/i, 'home'],
    [/work|business|iş\b/i, 'briefcase'], [/research|explor|araştır|tactical|map|harita|travel/i, 'compass'],
    [/note|notlar/i, 'note'], [/tool|diy|maker|repair/i, 'tool'],
  ];
  return 'icon:' + (rules.find(([test]) => test.test(name))?.[1] || 'folder');
}

export function createIconController({
  $,
  element,
  paletteFor,
  accentOn,
  getCollectionIcons,
  getPickerIcon,
  setPickerIcon,
  isReadOnly,
  browserLocalViewer,
  onLibraryLoaded,
  document: doc = globalThis.document,
  fetch: fetchImpl = globalThis.fetch?.bind(globalThis),
} = {}) {
  const query = $ || (selector => doc.querySelector(selector));
  let lucideIcons = {}, lucideTags = {};
  let loadState = 'idle';
  let iconResultLimit = 80;
  const picker = query('.icon-editor');
  let choices;
  let disposed = false;
  const cleanups = [];
  const listen = (target, type, fn, opts) => {
    if (!target) return;
    target.addEventListener(type, fn, opts);
    cleanups.push(() => target.removeEventListener(type, fn, opts));
  };

  function collectionIconNode(name, override = undefined) {
    const collectionIcons = getCollectionIcons() || {};
    const value = override === undefined ? collectionIcons[name] || suggestedIcon(name) : override || suggestedIcon(name);
    const custom = value.startsWith('lucide:');
    if (custom && loadState === 'idle') loadIconLibrary();
    const lucide = custom && Object.hasOwn(lucideIcons,value.slice(7)) ? lucideIcons[value.slice(7)] : null;
    const spec = value.startsWith('icon:') ? iconPaths[value.slice(5)] : value.startsWith('lucide:') && !lucide ? iconPaths.folder : null;
    if (!spec && !lucide) {
      const node = element('span', 'collection-icon', value);
      node.setAttribute('aria-hidden', 'true');
      return node;
    }
    const svg = doc.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.dataset.icon = value;
    if (name && override === undefined) {
      const color = paletteFor(name)[3];
      svg.dataset.collectionColor = '';
      svg.style.setProperty('--icon-color', accentOn(color, '#49443f'));
      svg.style.setProperty('--paper-icon-color', accentOn(color, '#d7c4a6'));
    }
    svg.setAttribute('viewBox', '0 0 24 24'); svg.setAttribute('class', 'collection-icon');
    svg.setAttribute('fill', 'none'); svg.setAttribute('stroke', 'currentColor'); svg.setAttribute('stroke-width', '1.7');
    svg.setAttribute('stroke-linecap', 'round'); svg.setAttribute('stroke-linejoin', 'round'); svg.setAttribute('aria-hidden', 'true');
    drawIcon(svg, lucide || [['path', {d: spec[1]}]]);
    return svg;
  }

  function drawIcon(svg, nodes) {
    svg.replaceChildren();
    for (const [tag, attributes] of nodes) {
      if (!allowedSvgTags.includes(tag)) continue;
      const node = doc.createElementNS('http://www.w3.org/2000/svg', tag);
      for (const [key, attrValue] of Object.entries(attributes)) {
        if (allowedSvgAttrs.includes(key)) node.setAttribute(key, attrValue);
      }
      svg.append(node);
    }
  }

  function refreshIconPreview() {
    const pickerIcon = getPickerIcon();
    const name = query('#organize-collection').value || query('#new-collection-name').value;
    query('#icon-preview').replaceChildren(collectionIconNode(name, pickerIcon));
    for (const button of query('#icon-options').children) {
      button.setAttribute('aria-pressed', String(button.dataset.icon === (pickerIcon || suggestedIcon(name))));
    }
  }

  function iconChoices() {
    const legacy = Object.entries(iconPaths).map(([name, [label]]) => ({value: 'icon:' + name, label, search: `${name} ${label}`.toLowerCase()}));
    const names = [...new Set([...popularIconNames.filter(name => lucideIcons[name]), ...Object.keys(lucideIcons).sort()])];
    return [...legacy, ...names.map(name => ({value: 'lucide:' + name, label: name.replace(/-/g, ' '), search: `${name.replace(/-/g, ' ')} ${(lucideTags[name] || []).join(' ')}`}))];
  }

  function renderIconPicker(resetLimit = false) {
    if (resetLimit) iconResultLimit = 80;
    if (!picker?.open) return;
    if (loadState === 'idle' || resetLimit && loadState === 'failed') loadIconLibrary();
    const words = query('#icon-search').value.toLowerCase().trim().split(/\s+/).filter(Boolean);
    choices ??= iconChoices();
    const matches = choices.filter(icon => words.every(word => icon.search.includes(word)));
    if (words.length) matches.sort((a, b) => Number(b.label.toLowerCase() === words.join(' ')) - Number(a.label.toLowerCase() === words.join(' ')));
    const box = query('#icon-options'), scroll = box.scrollTop; box.replaceChildren();
    for (const item of matches.slice(0, iconResultLimit)) {
      const button = element('button'); button.type = 'button'; button.dataset.icon = item.value; button.title = item.label;
      button.setAttribute('aria-label', item.label + ' icon'); button.append(collectionIconNode('', item.value), element('span', 'icon-label', item.label));
      button.addEventListener('click', () => { setPickerIcon(item.value); query('#icon-custom').value = ''; refreshIconPreview(); }); box.append(button);
    }
    box.scrollTop = scroll;
    query('#icon-more').hidden = matches.length <= iconResultLimit;
    query('#icon-results').textContent = loadState === 'ready' ? `${matches.length.toLocaleString()} ${words.length ? 'matching icons' : 'icons'}${matches.length > iconResultLimit ? ` · showing ${iconResultLimit}` : ''}` :
      loadState === 'failed' ? 'Built-in icons available. Reopen this picker to retry loading Lucide.' : 'Built-in icons · loading Lucide…';
    refreshIconPreview();
  }

  async function loadIconLibrary() {
    if (loadState === 'ready' || loadState === 'loading' || disposed) return;
    loadState = 'loading';
    try {
      const response = await fetchImpl(isReadOnly() ? '/app/assets/lucide-icons.json' : browserLocalViewer ? './assets/lucide-icons.json' : '/assets/lucide-icons.json');
      if (!response.ok) throw new Error('Icon library unavailable');
      const data = await response.json();
      if (disposed) return;
      lucideIcons = data.icons; lucideTags = data.tags || {}; loadState = 'ready';
      choices = null;
      // Patch only fallback paths. Rebuilding the library here would also
      // replace unrelated cards and interrupt editing or drag gestures.
      for (const svg of doc.querySelectorAll('svg.collection-icon[data-icon^="lucide:"]')) {
        const nodes = lucideIcons[svg.dataset.icon.slice(7)];
        if (Array.isArray(nodes)) drawIcon(svg, nodes);
      }
      onLibraryLoaded?.();
      if (picker?.open) renderIconPicker();
    } catch {
      loadState = 'failed';
      if (!disposed && picker?.open) renderIconPicker();
    }
  }

  listen(picker, 'toggle', () => {
    if (picker.open) renderIconPicker(true);
    else query('#icon-options').replaceChildren();
  });
  listen(query('#icon-search'), 'input', () => { iconResultLimit = 80; query('#icon-options').scrollTop = 0; renderIconPicker(); });
  listen(query('#icon-more'), 'click', () => { iconResultLimit += 80; renderIconPicker(); });
  listen(query('#icon-custom'), 'input', () => { setPickerIcon(query('#icon-custom').value.trim() || null); refreshIconPreview(); });
  listen(query('#icon-reset'), 'click', () => { setPickerIcon(null); query('#icon-custom').value = ''; refreshIconPreview(); });

  function dispose() {
    disposed = true;
    for (const off of cleanups) off();
    cleanups.length = 0;
  }

  return {
    collectionIconNode,
    refreshIconPreview,
    renderIconPicker,
    loadIconLibrary,
    dispose,
  };
}
