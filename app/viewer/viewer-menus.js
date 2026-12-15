export const openActionMenus = '.collection-menu[open], .card-actions-menu[open]';
export const openBrowseMenus = openActionMenus + ', #browse-options[open]';
const menuAnchors = new WeakMap();

export function attachActionMenu(menu, summary, options, above = false, {
  actionMenuLayouts,
  onFirstOpen,
  document: doc = globalThis.document,
  window: win = globalThis.window,
  editor,
} = {}) {
  menu.append(summary, options);
  // The top layer keeps viewport coordinates valid inside themed cards and
  // sidebars whose backdrop filters establish a fixed-position containing block.
  const topLayer = typeof options.showPopover === 'function';
  if (topLayer) options.setAttribute('popover', 'manual');
  const hideTopLayer = () => { if (topLayer) try { if (options.matches(':popover-open')) options.hidePopover(); } catch {} };
  const showTopLayer = () => { if (topLayer) try { if (!options.matches(':popover-open')) options.showPopover(); } catch {} };
  let retryFrame;
  const layout = (attempt = 0) => {
    if (retryFrame != null) win.cancelAnimationFrame?.(retryFrame);
    retryFrame = null;
    delete options.dataset.menuPositioned;
    if (!menu.open) {
      menuAnchors.delete(menu);
      hideTopLayer();
      return;
    }
    // Build item actions only for an opened menu, before measuring it.
    if (onFirstOpen) {
      onFirstOpen();
      onFirstOpen = null;
    }
    showTopLayer();
    doc.querySelectorAll(openActionMenus).forEach(other => { if (other !== menu) other.open = false; });

    const inset = 8, gap = 5;
    const viewport = win.visualViewport;
    const left = viewport?.offsetLeft ?? 0, top = viewport?.offsetTop ?? 0;
    let right = left + (viewport?.width ?? win.innerWidth);
    const bottom = top + (viewport?.height ?? win.innerHeight);
    if (editor && !editor.hidden && win.innerWidth > 700) right = Math.min(right, editor.getBoundingClientRect().left);
    const width = right - left - 2 * inset;
    if (width <= 0) {
      hideTopLayer();
      menu.open = false;
      return;
    }
    const box = summary.getBoundingClientRect();
    options.style.setProperty('--action-menu-space', width + 'px');
    options.style.maxHeight = '';
    const height = options.offsetHeight;
    // A just-promoted WebKit popover can report only its padding until the
    // details contents participate in layout. Never expose that empty box.
    // The desktop header hides its first action (Refresh library).
    const empty = options.children?.length && !Array.from(options.children).some(child => child.offsetHeight);
    if (!height || !options.offsetWidth || empty) {
      if (attempt < 3 && win.requestAnimationFrame) {
        retryFrame = win.requestAnimationFrame(() => {
          retryFrame = null;
          if (menu.isConnected !== false && menu.open) layout(attempt + 1);
        });
      } else {
        hideTopLayer();
        menu.open = false;
      }
      return;
    }
    const roomAbove = box.top - top - inset - gap, roomBelow = bottom - box.bottom - inset - gap;
    const preferredRoom = above ? roomAbove : roomBelow;
    const otherRoom = above ? roomBelow : roomAbove;
    const placeAbove = preferredRoom >= height || preferredRoom >= otherRoom ? above : !above;
    options.style.maxHeight = Math.max(0, placeAbove ? roomAbove : roomBelow) + 'px';

    const anchorX = above ? box.right - options.offsetWidth : box.left;
    const anchorY = placeAbove ? box.top - gap - options.offsetHeight : box.bottom + gap;
    options.style.left = Math.max(left + inset, Math.min(anchorX, right - options.offsetWidth - inset)) + 'px';
    options.style.top = Math.max(top + inset, Math.min(anchorY, bottom - options.offsetHeight - inset)) + 'px';
    options.dataset.menuPositioned = '';
    menuAnchors.set(menu, {summary, x: box.left - left, y: box.top - top});
  };
  actionMenuLayouts.set(menu, layout);
  menu.addEventListener?.('toggle', () => { if (menu.isConnected !== false) layout(); });
  return layout;
}

export function createActionMenuController({
  editor,
  document: doc = globalThis.document,
  window: win = globalThis.window,
  onEscape,
  root,
  MutationObserver: MutationObserverCtor = globalThis.MutationObserver,
} = {}) {
  const actionMenuLayouts = new WeakMap();
  const cleanups = [];
  const listen = (target, type, fn, opts) => {
    if (!target) return;
    target.addEventListener(type, fn, opts);
    cleanups.push(() => target.removeEventListener(type, fn, opts));
  };

  // The native toggle event is deferred. Observe open before the next paint so
  // a freshly opened menu cannot show at its unpositioned fallback coordinates.
  const layoutRoot = root ?? doc.querySelector?.('.library-layout');
  let observer = null;
  if (layoutRoot && typeof MutationObserverCtor === 'function') {
    observer = new MutationObserverCtor(changes => {
      for (const menu of new Set(changes.map(change => change.target))) {
        if (menu.isConnected) actionMenuLayouts.get(menu)?.();
      }
    });
    observer.observe(layoutRoot, {subtree: true, attributes: true, attributeFilter: ['open']});
  }

  listen(doc, 'keydown', event => {
    if (event.key === 'Escape') {
      onEscape?.();
      const cardMenu = doc.querySelector('.card-actions-menu[open]');
      if (cardMenu && !doc.querySelector('dialog[open]')) {
        const restoreFocus = cardMenu.contains(doc.activeElement);
        cardMenu.open = false;
        if (restoreFocus) cardMenu.querySelector('summary')?.focus({preventScroll: true});
        event.preventDefault();
        event.stopImmediatePropagation();
        return;
      }
      doc.querySelectorAll(openBrowseMenus).forEach(menu => { menu.open = false; });
    }
  });

  listen(doc, 'click', event => {
    doc.querySelectorAll(openBrowseMenus).forEach(menu => { if (!menu.contains(event.target)) menu.open = false; });
  });
  listen(win, 'resize', () => doc.querySelectorAll(openBrowseMenus).forEach(menu => { menu.open = false; }));

  const closeCardMenu = event => {
    const menu = doc.querySelector('.card-actions-menu[open]');
    if (!menu) return;
    // A scroll queued before the tap can arrive after the menu opens.
    // Only dismiss it if its trigger actually moved in the visible viewport.
    const anchor = menuAnchors.get(menu);
    if (event.type === 'scroll' && anchor) {
      const box = anchor.summary.getBoundingClientRect();
      const x = box.left - (win.visualViewport?.offsetLeft ?? 0);
      const y = box.top - (win.visualViewport?.offsetTop ?? 0);
      if (Math.abs(x - anchor.x) < 1 && Math.abs(y - anchor.y) < 1) return;
    }
    menu.open = false;
  };
  listen(win, 'scroll', closeCardMenu, {passive: true});
  listen(doc.querySelector?.('.library-layout'), 'scroll', closeCardMenu, {passive: true});
  listen(doc.querySelector?.('#table-wrap'), 'scroll', closeCardMenu, {passive: true});
  listen(win.visualViewport, 'resize', closeCardMenu);
  listen(win.visualViewport, 'scroll', closeCardMenu, {passive: true});

  const browseOptions = doc.querySelector?.('#browse-options');
  listen(browseOptions, 'toggle', () => {
    if (!browseOptions.open) return;
    const panel = doc.querySelector('#browse-options .filter-panel');
    const summary = doc.querySelector('#filter-summary')?.getBoundingClientRect();
    if (!panel || !summary) return;
    panel.style.left = Math.max(12, Math.min(summary.left, win.innerWidth - panel.offsetWidth - 12)) + 'px';
    panel.style.top = Math.max(12, Math.min(summary.bottom + 8, win.innerHeight - panel.offsetHeight - 12)) + 'px';
  });

  function attachMenu(menu, summary, options, above = false, onFirstOpen) {
    return attachActionMenu(menu, summary, options, above, {actionMenuLayouts, onFirstOpen, document: doc, window: win, editor});
  }

  function dispose() {
    observer?.disconnect();
    observer = null;
    for (const off of cleanups) off();
    cleanups.length = 0;
  }

  return {
    actionMenuLayouts,
    attachMenu,
    dispose,
  };
}
