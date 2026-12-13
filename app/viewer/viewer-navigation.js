export function createWorkspaceNavigation({
  $,
  storage,
  editor,
  browserLocalViewer,
  arrangeCollectionColumns,
  revealSelectedCollection,
  scheduleTitleFit,
  isDraggingItem,
  isDraggingCollection,
  isTouchDragActive,
  isInlineCollectionSearchOpen,
  hasCancelCurrentDrag,
  document: doc = globalThis.document,
  window: win = globalThis.window,
  ResizeObserver: ResizeObserverCtor = globalThis.ResizeObserver,
  requestAnimationFrame: raf = globalThis.requestAnimationFrame,
  cancelAnimationFrame: cancelRaf = globalThis.cancelAnimationFrame,
  performance: perf = globalThis.performance,
  location: loc = globalThis.location,
} = {}) {
  const query = $ || (selector => doc.querySelector(selector));
  const cleanups = [];
  const listen = (target, type, fn, opts) => {
    if (!target) return;
    target.addEventListener(type, fn, opts);
    cleanups.push(() => target.removeEventListener(type, fn, opts));
  };

  let dragNavHandler = () => {};
  const updateDragNavigation = event => dragNavHandler(event);

  const divider = query('#editor-divider');
  let preferredEditorWidth = 400;
  try { preferredEditorWidth = Number(storage?.getItem('personal-library-editor-width')) || 400; } catch {}

  function setEditorWidth(width, persist = true) {
    if (persist) {
      preferredEditorWidth = width;
      try { storage?.setItem('personal-library-editor-width', String(width)); } catch {}
    }
    const maximum = win.innerWidth <= 700 ? win.innerWidth : Math.max(320, win.innerWidth - 440);
    const value = Math.min(maximum, Math.max(300, width));
    doc.documentElement.style.setProperty('--editor-width', `${value}px`);
    divider.setAttribute('aria-valuenow', String(Math.round(value)));
    divider.setAttribute('aria-valuemin', String(Math.min(300, maximum)));
    divider.setAttribute('aria-valuemax', String(maximum));
    syncWorkspaceLayout();
  }

  let preferredNavigationWidth = 280;
  try { preferredNavigationWidth = Number(storage?.getItem('personal-library-navigation-width')) || 280; } catch {}
  const navigationDivider = query('#navigation-divider');
  const landscapePhone = win.matchMedia('(orientation: landscape) and (max-height: 520px) and (max-width: 1024px)');

  function syncWorkspaceLayout() {
    const available = doc.querySelector('.library-layout').getBoundingClientRect().width;
    doc.body.classList.toggle('landscape-navigation', landscapePhone.matches);
    doc.body.classList.toggle('compact-navigation', !landscapePhone.matches && available <= 760);
    const maximum = Math.max(220, Math.min(600, available - 400));
    const actual = Math.max(220, Math.min(maximum, preferredNavigationWidth));
    doc.documentElement.style.setProperty('--navigation-width', `${actual}px`);
    if (arrangeCollectionColumns()) revealSelectedCollection();
    navigationDivider.setAttribute('aria-valuenow', String(Math.round(actual)));
    navigationDivider.setAttribute('aria-valuemin', '220');
    navigationDivider.setAttribute('aria-valuemax', String(Math.round(maximum)));
  }

  function setupMobileNavigation({sidebar, toggle, isCompact, isOpen, open, close}) {
    const body = doc.body;
    const slot = query('#navigation-slot');
    const pullSlop = 6;
    const touchPullToOpen = 46;
    const wheelPullToOpen = 30;
    const swipeToClose = 52;
    const dismissTravel = swipeToClose + 20;
    const scrollToClose = 44;
    const wheelFreshGap = 190;
    const wheelPullIdle = 1400;
    const wheelSettleIdle = 115;
    let panelHeight = 0;
    let gesture = null;
    let lastWheelAt = -Infinity;
    let wheelGesture = null;
    let wheelReset = 0;
    let edgeDragPointer = null;
    let pendingTopPointer = null;
    let previousScroll = Math.max(0, win.scrollY);
    let downDistance = 0;

    const atTop = () => win.scrollY <= 2;
    const updateTopHint = () => body.classList.toggle('navigation-at-top', isCompact() && win.scrollY <= 0);
    const skipGesture = (target, closing) => sidebar.contains(target) || toggle.contains(target)
      || target.closest('#editor, .drag-handle, textarea, [contenteditable]')
      || (!closing && target.closest('input, select'))
      || doc.querySelector('dialog[open]');

    function measureDrawer() {
      panelHeight = sidebar.getBoundingClientRect().height;
      slot.style.setProperty('--navigation-panel-height', `${panelHeight}px`);
    }
    const panelObserver = new ResizeObserverCtor(measureDrawer);

    function previewPull(distance) {
      body.classList.toggle('navigation-pulling', distance > 0);
      if (distance) slot.style.setProperty('--navigation-pull', `${distance}px`);
      else slot.style.removeProperty('--navigation-pull');
    }
    function settlePull() {
      // Commit the last pull height as the starting point of the CSS transition.
      void slot.offsetHeight;
      open();
    }
    function resetTouch() {
      gesture = null;
      if (!wheelGesture) previewPull(0);
    }
    function resetWheel() {
      clearTimeout(wheelReset);
      wheelReset = 0;
      wheelGesture = null;
      if (!gesture) previewPull(0);
    }
    function resetPull() {
      resetTouch();
      resetWheel();
    }
    function dismissFromScroll(movement) {
      if (!movement.dismissed) {
        movement.dismissed = true;
        close();
      }
      const top = Math.max(0, movement.distance - dismissTravel);
      if (win.scrollY !== top) win.scrollTo({top, behavior: 'instant'});
    }

    listen(doc, 'touchstart', event => {
      resetPull();
      const closing = isOpen();
      if (!isCompact() || event.touches.length !== 1 || skipGesture(event.target, closing)) return;
      if (!closing && !atTop()) return;
      const {clientX, clientY} = event.touches[0];
      gesture = {x: clientX, y: clientY, closing, distance: 0};
    }, {passive: true});

    listen(doc, 'touchmove', event => {
      if (isDraggingItem() || isDraggingCollection()) { resetTouch(); return; }
      if (!gesture) return;
      if (!isCompact() || event.touches.length !== 1 || (!gesture.dismissed && gesture.closing !== isOpen())) {
        resetTouch();
        return;
      }
      const {clientX, clientY} = event.touches[0];
      const dx = clientX - gesture.x;
      const dy = clientY - gesture.y;
      if (gesture.closing) {
        if (!gesture.dismissed && -dy <= Math.abs(dx)) return;
        if (event.cancelable) event.preventDefault();
        gesture.distance = Math.max(0, -dy);
        if (gesture.dismissed || gesture.distance >= swipeToClose) dismissFromScroll(gesture);
        return;
      }
      if (Math.abs(dx) > 10 && Math.abs(dx) > Math.abs(dy)) {
        resetTouch();
        return;
      }
      if (dy < -pullSlop || !atTop()) {
        resetTouch();
        return;
      }
      gesture.distance = dy > Math.max(pullSlop, Math.abs(dx)) ? dy : 0;
      if (gesture.distance && event.cancelable) event.preventDefault();
      previewPull(gesture.distance);
    }, {passive: false});

    listen(doc, 'touchend', () => {
      const ready = isCompact() && !gesture?.closing && gesture?.distance >= touchPullToOpen;
      if (ready) settlePull();
      resetTouch();
    }, {passive: true});
    listen(doc, 'touchcancel', resetTouch, {passive: true});

    function finishWheelPull() {
      if (isCompact() && !isOpen() && atTop() && !wheelGesture?.closing
        && wheelGesture?.distance >= wheelPullToOpen && !doc.querySelector('dialog[open]')) settlePull();
      resetWheel();
    }
    function trackWheel(event) {
      const now = perf.now();
      const fresh = now - lastWheelAt >= wheelFreshGap;
      lastWheelAt = now;
      const {deltaMode, deltaX, deltaY} = event;
      if (!isCompact() || gesture || isDraggingItem() || event.ctrlKey || event.shiftKey
        || Math.abs(deltaX) >= Math.abs(deltaY) || skipGesture(event.target, isOpen() || wheelGesture?.dismissed)) {
        if (wheelGesture) resetWheel();
        return;
      }
      if (wheelGesture?.dismissed && (fresh || deltaY < 0)) resetWheel();
      const closing = isOpen() || wheelGesture?.dismissed === true;
      if (wheelGesture && wheelGesture.closing !== closing) resetWheel();
      if (!wheelGesture) {
        if (closing ? deltaY <= 0 : !fresh || !atTop() || deltaY >= 0) return;
        wheelGesture = {closing, distance: 0};
      }
      if (closing ? deltaY <= 0 : !atTop() || deltaY >= 0) {
        resetWheel();
        return;
      }
      if (event.cancelable) event.preventDefault();
      const scale = deltaMode === 1 ? 16 : deltaMode === 2 ? win.innerHeight : 1;
      const distance = Math.abs(deltaY) * scale;
      wheelGesture.distance += distance;
      if (closing) {
        if (wheelGesture.distance >= swipeToClose) dismissFromScroll(wheelGesture);
        clearTimeout(wheelReset);
        wheelReset = setTimeout(resetWheel, wheelFreshGap);
        return;
      }
      previewPull(wheelGesture.distance);
      if (distance >= wheelPullToOpen || (panelHeight > 0 && wheelGesture.distance >= panelHeight)) {
        finishWheelPull();
        return;
      }
      const ready = wheelGesture.distance >= wheelPullToOpen;
      clearTimeout(wheelReset);
      wheelReset = setTimeout(finishWheelPull, ready ? wheelSettleIdle : wheelPullIdle);
    }

    listen(win, 'blur', () => {
      resetPull();
      pendingTopPointer = null;
      if (edgeDragPointer !== null) {
        edgeDragPointer = null;
        close();
      }
    });
    listen(win, 'resize', () => {
      resetPull();
      pendingTopPointer = null;
      updateTopHint();
    });

    function openForDrag(pointerId) {
      pendingTopPointer = null;
      edgeDragPointer = pointerId;
      open();
    }
    function revealPendingTopDrag() {
      if (pendingTopPointer !== null && isDraggingItem() && isCompact() && !isOpen() && atTop()) {
        openForDrag(pendingTopPointer);
      }
    }

    // Touch drags keep working if the browser ends its pointer-event stream.
    dragNavHandler = event => {
      if (!event) {
        pendingTopPointer = null;
        if (edgeDragPointer !== null) { edgeDragPointer = null; close(); }
        return;
      }
      if (!isDraggingItem() || isOpen()) return;
      if (isCompact()) {
        pendingTopPointer = event.clientY < 30 ? event.pointerId : null;
        revealPendingTopDrag();
      } else if (event.pointerType === 'touch' && body.classList.contains('landscape-navigation') && event.clientX <= 24) {
        openForDrag(event.pointerId);
      }
    };

    listen(doc, 'pointermove', event => {
      if (event.isPrimary && !(event.pointerType === 'touch' && isTouchDragActive())) dragNavHandler(event);
    }, {passive: true});
    for (const type of ['pointerup', 'pointercancel', 'lostpointercapture']) {
      listen(doc, type, point => {
        if (point.pointerId === pendingTopPointer) pendingTopPointer = null;
        if (point.pointerId !== edgeDragPointer) return;
        edgeDragPointer = null;
        close();
      }, {passive: true});
    }

    listen(win, 'scroll', () => {
      updateTopHint();
      const current = Math.max(0, win.scrollY);
      const delta = current - previousScroll;
      previousScroll = current;
      revealPendingTopDrag();
      downDistance = isCompact() && isOpen() && !isDraggingItem() && delta > 0 ? downDistance + delta : 0;
      if (downDistance >= scrollToClose) {
        downDistance = 0;
        close();
      }
    }, {passive: true});

    function refreshCompactInput() {
      updateTopHint();
      // Keep the non-passive wheel listener off desktop so its scrolling stays independent.
      if (isCompact()) {
        measureDrawer();
        panelObserver.observe(sidebar);
        doc.addEventListener('wheel', trackWheel, {passive: false});
      } else {
        panelObserver.disconnect();
        slot.style.removeProperty('--navigation-panel-height');
        doc.removeEventListener('wheel', trackWheel);
        lastWheelAt = -Infinity;
        resetPull();
      }
    }
    refreshCompactInput();
    cleanups.push(() => {
      panelObserver.disconnect();
      doc.removeEventListener('wheel', trackWheel);
      clearTimeout(wheelReset);
      wheelReset = 0;
    });
    return refreshCompactInput;
  }

  function setNavigationWidth(width) {
    const available = doc.querySelector('.library-layout').getBoundingClientRect().width;
    preferredNavigationWidth = Math.max(220, Math.min(600, available - 400, width));
    try { storage?.setItem('personal-library-navigation-width', String(preferredNavigationWidth)); } catch {}
    syncWorkspaceLayout();
  }

  function setupNavigationDrawer() {
    const body = doc.body;
    const sidebar = query('#library-sidebar');
    const toggle = query('#navigation-toggle');
    const library = browserLocalViewer && new URLSearchParams(loc.search).get('library');
    const pinKey = 'personal-library-navigation-pinned' + (library ? ':' + library.toLowerCase() : '');
    const edge = 18;
    let pinned = false;
    try { pinned = storage?.getItem(pinKey) === 'true'; } catch {}
    let mode = 'closed';
    let hideTimer = 0;
    let suppressEdge = false;
    let pointerBeyondLeft = false;
    const isCompact = () => body.classList.contains('compact-navigation');
    const layoutKind = () => isCompact() ? 'compact' : landscapePhone.matches ? 'landscape' : 'desktop';
    const isOpen = () => mode !== 'closed';

    function cancelHide() {
      clearTimeout(hideTimer);
      hideTimer = 0;
    }
    function show(nextMode) {
      cancelHide();
      mode = nextMode;
      const expanded = isOpen();
      if (!expanded && sidebar.contains(doc.activeElement)) toggle.focus({preventScroll: true});
      sidebar.inert = !expanded;
      body.dataset.navigationDrawer = mode;
      toggle.setAttribute('aria-expanded', String(expanded));
      const action = {
        pinned: 'Unpin library navigation',
        open: 'Hide library navigation',
        hover: 'Pin library navigation',
        closed: 'Show library navigation'
      }[mode];
      toggle.setAttribute('aria-label', action);
      toggle.title = action;
      if (!expanded) sidebar.querySelectorAll('.collection-menu[open]').forEach(menu => { menu.open = false; });
    }
    function setPinned(value) {
      pinned = value;
      try { storage?.setItem(pinKey, String(value)); } catch {}
      suppressEdge = !value;
      show(value ? 'pinned' : 'closed');
    }
    function close() {
      if (mode === 'pinned') return;
      suppressEdge = true;
      show('closed');
    }
    function scheduleHide() {
      if (mode !== 'hover' || hideTimer) return;
      hideTimer = setTimeout(() => {
        hideTimer = 0;
        if (!isDraggingItem() && !isDraggingCollection() && !body.classList.contains('resizing-navigation')
          && !sidebar.querySelector(':focus-visible') && !doc.querySelector('dialog[open]')) show('closed');
      }, 190);
    }
    function revealFromEdge(event) {
      if (mode === 'closed' && !suppressEdge && (!event.buttons || isDraggingItem())
        && !doc.querySelector('dialog[open]')) show('hover');
    }
    function leaveViewport(event) {
      if (isCompact() || event.pointerType !== 'mouse') return;
      pointerBeyondLeft = event.clientX <= edge && event.clientY >= 0 && event.clientY < win.innerHeight;
      if (pointerBeyondLeft) {
        cancelHide();
        revealFromEdge(event);
      } else scheduleHide();
    }
    function trackPointer(event) {
      if (isCompact() || event.pointerType !== 'mouse') return;
      const {clientX, clientY} = event;
      if (clientX < 0 || clientX >= win.innerWidth || clientY < 0 || clientY >= win.innerHeight) {
        leaveViewport(event);
        return;
      }
      pointerBeyondLeft = false;
      if (clientX > edge + 6) suppressEdge = false;
      if (mode === 'hover') {
        if (clientX <= sidebar.offsetWidth + 8 || sidebar.contains(event.target) || toggle.contains(event.target)) {
          cancelHide();
        } else scheduleHide();
      } else if (clientX <= edge) revealFromEdge(event);
    }

    listen(doc, 'pointermove', trackPointer, {passive: true});
    listen(doc, 'pointerup', trackPointer, {passive: true});
    listen(doc.documentElement, 'pointerenter', trackPointer);
    listen(doc.documentElement, 'pointerleave', leaveViewport);
    listen(win, 'blur', () => { if (!pointerBeyondLeft) scheduleHide(); });
    listen(toggle, 'click', () => {
      if (layoutKind() === 'desktop') {
        setPinned(mode !== 'pinned');
        return;
      }
      if (mode === 'open') {
        close();
        return;
      }
      if (isCompact()) win.scrollTo({top: 0, behavior: 'instant'});
      show('open');
    });
    listen(doc, 'click', event => {
      if (mode === 'open' && !isCompact() && !sidebar.contains(event.target) && !toggle.contains(event.target)
        && !event.target.closest('[data-skip-click]') && !doc.querySelector('dialog[open]')) close();
    });
    listen(doc, 'keydown', event => {
      if (event.key === 'Escape' && isInlineCollectionSearchOpen() && event.target.closest?.('#collection-inline-search, #collection-tree')) return;
      if (event.key !== 'Escape' || !isOpen() || hasCancelCurrentDrag()
        || doc.querySelector('dialog[open], .collection-menu[open], #browse-options[open], .card-actions-menu[open]')) return;
      if (mode === 'pinned') {
        if (doc.activeElement !== toggle && !sidebar.contains(doc.activeElement)) return;
        event.stopPropagation();
        setPinned(false);
        return;
      }
      event.stopPropagation();
      close();
    }, true);

    const refreshMobileNavigation = setupMobileNavigation({sidebar, toggle, isCompact, isOpen, open: () => show('open'), close});
    let currentLayout = layoutKind();
    show(currentLayout === 'desktop' && pinned ? 'pinned' : 'closed');
    const readyFrame = raf(() => body.classList.add('navigation-ready'));
    function refreshDrawerLayout() {
      const nextLayout = layoutKind();
      if (nextLayout === currentLayout) return;
      currentLayout = nextLayout;
      suppressEdge = false;
      show(currentLayout === 'desktop' && pinned ? 'pinned' : 'closed');
      refreshMobileNavigation();
    }
    const drawerLayoutObserver = new ResizeObserverCtor(refreshDrawerLayout);
    drawerLayoutObserver.observe(query('.library-layout'), {box: 'border-box'});
    listen(landscapePhone, 'change', refreshDrawerLayout);
    cleanups.push(() => {
      cancelHide();
      cancelRaf?.(readyFrame);
      drawerLayoutObserver.disconnect();
    });
  }

  setEditorWidth(preferredEditorWidth, false);
  let observedWorkspaceWidth;
  const workspaceObserver = new ResizeObserverCtor(([entry]) => {
    const width = entry.borderBoxSize?.[0]?.inlineSize ?? entry.target.getBoundingClientRect().width;
    if (width === observedWorkspaceWidth) return;
    observedWorkspaceWidth = width;
    syncWorkspaceLayout();
  });
  workspaceObserver.observe(doc.querySelector('.library-layout'), {box: 'border-box'});
  listen(landscapePhone, 'change', syncWorkspaceLayout);
  setupNavigationDrawer();

  let observedMainWidth;
  const mainLayoutObserver = new ResizeObserverCtor(([entry]) => {
    const {width} = entry.contentRect;
    if (width === observedMainWidth) return;
    observedMainWidth = width;
    entry.target.classList.toggle('narrow-content', width < 600);
    scheduleTitleFit();
  });
  mainLayoutObserver.observe(doc.querySelector('main'));

  function finishPanelResize(event, handle, className) {
    if (handle.hasPointerCapture(event.pointerId)) handle.releasePointerCapture(event.pointerId);
    doc.body.classList.remove(className);
  }
  listen(navigationDivider, 'pointerdown', event => { navigationDivider.setPointerCapture(event.pointerId); doc.body.classList.add('resizing-navigation'); event.preventDefault(); });
  listen(navigationDivider, 'pointermove', event => { if (navigationDivider.hasPointerCapture(event.pointerId)) setNavigationWidth(event.clientX - query('#library-sidebar').getBoundingClientRect().left); });
  listen(navigationDivider, 'pointerup', event => finishPanelResize(event, navigationDivider, 'resizing-navigation'));
  listen(navigationDivider, 'pointercancel', event => finishPanelResize(event, navigationDivider, 'resizing-navigation'));
  listen(navigationDivider, 'keydown', event => { if (!['ArrowLeft', 'ArrowRight'].includes(event.key)) return; event.preventDefault(); setNavigationWidth(query('#library-sidebar').getBoundingClientRect().width + (event.key === 'ArrowRight' ? 20 : -20)); });
  listen(divider, 'pointerdown', event => { divider.setPointerCapture(event.pointerId); doc.body.classList.add('resizing-editor'); event.preventDefault(); });
  listen(divider, 'pointermove', event => { if (divider.hasPointerCapture(event.pointerId)) setEditorWidth(editor.getBoundingClientRect().right - event.clientX); });
  listen(divider, 'pointerup', event => finishPanelResize(event, divider, 'resizing-editor'));
  listen(divider, 'pointercancel', event => finishPanelResize(event, divider, 'resizing-editor'));
  listen(divider, 'keydown', event => { if (!['ArrowLeft', 'ArrowRight'].includes(event.key)) return; event.preventDefault(); setEditorWidth(editor.getBoundingClientRect().width + (event.key === 'ArrowLeft' ? 20 : -20)); });
  listen(win, 'resize', () => setEditorWidth(preferredEditorWidth, false));

  function dispose() {
    workspaceObserver.disconnect();
    mainLayoutObserver.disconnect();
    dragNavHandler = () => {};
    for (const off of cleanups) off();
    cleanups.length = 0;
  }

  return {
    setEditorWidth,
    syncWorkspaceLayout,
    setNavigationWidth,
    updateDragNavigation,
    dispose,
  };
}
