import {pullAction, pullPosition, pullProfile, pullSlop, pullSpeed, returnOffset, trackPull} from './viewer-pull.js';

// A storage notification needs only a version check. An import also needs to
// refresh the view when the new library happens to have the same version.
export function createCatalogRefresh(load, {schedule = setTimeout, cancel = clearTimeout} = {}) {
  let timer, force = false;
  function queue() {
    cancel(timer);
    timer = schedule(run, 250);
  }
  async function run() {
    const manual = force;
    force = false;
    if (await load(manual) === false) {
      force ||= manual;
      queue();
    }
  }
  function imported() {
    cancel(timer);
    force = true;
    return run();
  }
  return {queue, imported};
}

export async function refreshLibrary({online, sync, reload}) {
  // Both GitHub transports already refresh the catalog on an import.
  const result = online ? await sync() : null;
  if (result?.pause || result?.conflicts) return 'Review sync in Settings';
  if (result?.pending || result?.retry) return 'Sync pending';
  if (result && !result.unchanged) return 'Synced';
  if (!await reload()) return 'Busy · try again';
  if (!online) return 'Offline · device refreshed';
  return result ? 'Up to date' : 'Device refreshed';
}

export function createWorkspaceNavigation({
  $,
  storage,
  editor,
  browserLocalViewer,
  onPullRefresh = null,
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
  const workspace = query('.library-layout');
  const touchScreen = win.navigator?.maxTouchPoints > 0 || win.matchMedia('(any-pointer: coarse)').matches;
  const libraryScroller = () => doc.body.classList.contains('touch-library') ? workspace : null;
  const scrollY = () => libraryScroller()?.scrollTop ?? win.scrollY;
  const scrollTo = top => (libraryScroller() || win).scrollTo({top, behavior:'instant'});
  let refreshFromMenu;

  // A phone can change both scroll container and column count on rotation.
  // Capture the last visible row once per frame, even if a resize follows
  // the last scroll event immediately. Never overwrite it mid-rotation.
  let readingPosition, rememberFrame, settleFrame, viewportWidth = win.innerWidth;
  function rememberPosition() {
    rememberFrame = 0;
    if (win.innerWidth !== viewportWidth) return;
    readingPosition = null;
    if (scrollY() <= 2 || !doc.elementFromPoint || doc.body.classList.contains('editor-open')) return;
    const rect = main.getBoundingClientRect();
    const x = rect.left + Math.min(rect.width / 2, 160);
    for (const y of [Math.min(win.innerHeight / 3, 200), 90, win.innerHeight / 2]) {
      const row = doc.elementFromPoint(x, y)?.closest('#cards > [data-source-id], #rows > [data-source-id]');
      if (!row) continue;
      readingPosition = {row, top:row.getBoundingClientRect().top};
      break;
    }
  }

  function cancelRestore() {
    if (settleFrame) cancelRaf?.(settleFrame);
    settleFrame = 0;
  }
  function cancelRemember() {
    if (rememberFrame) cancelRaf?.(rememberFrame);
    rememberFrame = 0;
  }
  function restorePosition() {
    cancelRemember();
    cancelRestore();
    if (!readingPosition) return;
    const {row, top} = readingPosition;
    // The card height observer resolves grid spans after the width changes.
    let frames = 0;
    function align() {
      settleFrame = 0;
      if (!row.isConnected || !row.getClientRects().length) return;
      const delta = row.getBoundingClientRect().top - top;
      if (Math.abs(delta) > 1) scrollTo(scrollY() + delta);
      if (++frames < 5) settleFrame = raf(align);
    }
    settleFrame = raf(align);
  }
  if (touchScreen && onPullRefresh) {
    for (const type of ['pointerdown', 'touchstart', 'wheel', 'keydown']) {
      listen(win, type, cancelRestore, {passive:true, capture:true});
    }
    cleanups.push(() => { cancelRemember(); cancelRestore(); });
  }

  function syncWorkspaceLayout() {
    const available = workspace.getBoundingClientRect().width;
    const top = scrollY();
    if (win.innerWidth !== viewportWidth) {
      viewportWidth = win.innerWidth;
      if (touchScreen && onPullRefresh) restorePosition();
    }
    doc.body.classList.toggle('landscape-navigation', landscapePhone.matches);
    doc.body.classList.toggle('compact-navigation', !landscapePhone.matches && available <= 760);
    // Keep a phone's library scroll separate from the browser's page refresh.
    // Crossing the breakpoint must not lose the place in the library.
    const contained = !!onPullRefresh && touchScreen && (landscapePhone.matches || available <= 760);
    if (contained !== !!libraryScroller()) {
      doc.body.classList.toggle('touch-library', contained);
      if (top) scrollTo(top);
    }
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
    const guestPullToOpen = 46;
    const reducedMotion = win.matchMedia('(prefers-reduced-motion: reduce)');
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
    let previousScroll = Math.max(0, scrollY());
    let downDistance = 0;
    const hint = query('#navigation-pull-hint');
    const hintText = hint?.querySelector('span');
    let feedback = {}, hintTimer;
    // Keep sync feedback separate from the current gesture. Finishing a sync
    // while the finger is down must not change the action shown on release.
    function renderPullHint() {
      if (!hintText || !onPullRefresh) return;
      let {label = 'Pull to open menu', state = ''} = feedback;
      let progress = 0;
      if (isCompact() && isOpen()) {
        label = 'Pull up to close';
        state = '';
      } else if (gesture?.action === 'menu') {
        label = 'Release to open menu';
        state = 'menu';
        progress = 1;
      } else if (gesture?.claimed && !gesture.busy) {
        const ready = gesture.action === 'refresh';
        label = ready ? 'Release to refresh' : 'Pull to refresh';
        state = ready ? 'ready' : 'pull';
        const {refresh, menuAt} = gesture.profile;
        progress = ready ? (gesture.distance - refresh) / (menuAt - refresh) : gesture.distance / refresh;
      }
      if (hintText.textContent !== label) hintText.textContent = label;
      if (hint.dataset.refresh !== state) hint.dataset.refresh = state;
      hint.style.setProperty('--pull-progress', Math.round(progress * 100) + '%');
      hint.classList.toggle('refresh-complete', state === 'result' &&
        ['Device refreshed','Offline · device refreshed','Up to date','Synced'].includes(label));
    }
    renderPullHint();
    async function refresh() {
      if (feedback.state === 'busy' || !onPullRefresh) return;
      // The menu command can also start a refresh during a touch.
      if (gesture) {
        gesture.busy = true;
        if (gesture.action === 'refresh') gesture.action = '';
      }
      clearTimeout(hintTimer);
      feedback = {label:'Refreshing…', state:'busy'};
      renderPullHint();
      try { feedback = {label:await onPullRefresh(), state:'result'}; }
      catch { feedback = {label:'Refresh failed · retry', state:'error'}; }
      renderPullHint();
      hintTimer = setTimeout(() => { feedback = {}; renderPullHint(); }, feedback.state === 'error' ? 2400 : 1600);
    }
    refreshFromMenu = refresh;

    const atTop = () => scrollY() <= 2;
    const isPullLayout = () => isCompact() || !!libraryScroller();
    const updateTopHint = () => body.classList.toggle('navigation-at-top', isPullLayout() && atTop());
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
    let returnFrame = null;
    function moveLibrary({drawer, gap}) {
      previewPull(drawer);
      // The fixed button follows the heading, including the space occupied
      // by the preview. The rest of the header is already in normal flow.
      const offset = gap + (isCompact() ? drawer : 0);
      if (gap) main.style.setProperty('--pull-gap', '0 ' + gap + 'px');
      else main.style.removeProperty('--pull-gap');
      if (offset) toggle.style.setProperty('--pull-gap', '0 ' + offset + 'px');
      else toggle.style.removeProperty('--pull-gap');
    }
    function stopReturn() {
      if (returnFrame === null) return;
      cancelRaf?.(returnFrame);
      returnFrame = null;
      moveLibrary({drawer:0, gap:0});
    }
    function springBack({position, profile}) {
      const {drawer, gap} = position;
      const start = perf.now();
      const tick = time => {
        const progress = Math.max(0, (time - start) / profile.returnMs);
        const scale = returnOffset(progress, profile.bounce);
        moveLibrary({
          drawer: drawer * Math.max(0, scale),
          gap: scale < 0 ? Math.max(-8, (drawer + gap) * scale) : gap * scale,
        });
        returnFrame = progress < 1 ? raf(tick) : null;
      };
      returnFrame = raf(tick);
    }
    function settlePull() {
      // Commit the last pull height as the starting point of the CSS transition.
      void slot.offsetHeight;
      open();
    }
    function resetTouch() {
      const released = gesture;
      gesture = null;
      renderPullHint();
      if (released?.position && !isOpen() && !reducedMotion.matches &&
          (released.position.gap || released.position.drawer)) springBack(released);
      else if (!wheelGesture && returnFrame === null) moveLibrary({drawer:0, gap:0});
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
      stopReturn();
    }
    function dismissFromScroll(movement) {
      if (!movement.dismissed) {
        movement.dismissed = true;
        close();
      }
      const top = Math.max(0, movement.distance - dismissTravel);
      if (scrollY() !== top) scrollTo(top);
    }

    const editingOrBlocked = () => body.classList.contains('editor-open') ||
      doc.documentElement.classList.contains('video-expanded') ||
      doc.querySelector('dialog[open], .collection-menu[open], .card-actions-menu[open], #browse-options[open]');
    function mayPullFrom(target) {
      if (!workspace.contains(target) || sidebar.contains(target) || editingOrBlocked()) return false;
      if (target.closest('#editor, .drag-handle, textarea, [contenteditable], .player-move, .player-resize, .floating-video')) return false;
      // Vertical swipes over the header are pulls. A tap still focuses the
      // field or opens a select. Leave an active text selection to the OS.
      if (target.closest('input, select') && !target.closest('.library-header, .toolbar')) return false;
      return !(target.closest('input') && doc.activeElement === target && target.value);
    }

    listen(doc, 'touchstart', event => {
      resetPull();
      const closing = isOpen();
      if (event.touches.length !== 1 || (win.visualViewport?.scale ?? 1) > 1.01) return;
      const target = event.target.nodeType === 3 ? event.target.parentElement : event.target;
      if (!target?.closest) return;
      if (onPullRefresh && !closing) {
        if (!isPullLayout() || !mayPullFrom(target)) return;
      } else if (!isCompact() || skipGesture(target, closing)) return;
      if (!closing && (!atTop() || body.classList.contains('editor-open'))) return;
      const {clientX, clientY, identifier} = event.touches[0];
      const profile = pullProfile(landscapePhone.matches);
      gesture = {x:clientX, y:clientY, identifier, closing, distance:0, width:win.innerWidth,
        busy:feedback.state === 'busy', profile, samples:[], action:''};
      trackPull(gesture.samples, 0, event.timeStamp);
    }, {capture:true, passive:true});

    listen(doc, 'touchmove', event => {
      if (!gesture) return;
      if (isDraggingItem() || isDraggingCollection() || isTouchDragActive() ||
          !isPullLayout() || event.touches.length !== 1 || event.touches[0].identifier !== gesture.identifier ||
          (!gesture.dismissed && gesture.closing !== isOpen())) {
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
      // The first downward move can be the only cancelable one on a phone.
      // Claim it before applying the visual dead zone or the release threshold.
      const downward = dy > 0 && dy >= Math.abs(dx);
      if (event.cancelable && (downward || gesture.claimed)) event.preventDefault();
      if (downward && dy > pullSlop && !gesture.claimed) {
        gesture.claimed = true;
        if (!gesture.busy) {
          clearTimeout(hintTimer);
          feedback = {};
        }
      }
      gesture.distance = downward && dy > pullSlop ? dy : 0;
      if (onPullRefresh) {
        if (!gesture.claimed) return;
        trackPull(gesture.samples, gesture.distance, event.timeStamp);
        gesture.action = pullAction(gesture.distance, gesture.profile, gesture.action, gesture.busy);
        if (!reducedMotion.matches) {
          gesture.position = pullPosition(gesture.distance, gesture.profile, isCompact() ? panelHeight : sidebar.offsetWidth + 30);
          moveLibrary(gesture.position);
        }
        renderPullHint();
      } else {
        gesture.action = gesture.distance >= guestPullToOpen ? 'menu' : '';
        previewPull(gesture.distance);
      }
    }, {capture:true, passive:false});

    listen(doc, 'touchend', event => {
      if (!gesture) return;
      if (gesture.claimed && event.cancelable) event.preventDefault();
      const ready = !event.touches.length && isPullLayout() && atTop() && !isOpen() && !gesture.closing &&
        !isDraggingItem() && !isDraggingCollection() && !isTouchDragActive() &&
        !editingOrBlocked();
      if (ready) {
        if (onPullRefresh && gesture.claimed) {
          const speed = pullSpeed(gesture.samples, event.timeStamp);
          gesture.action = pullAction(gesture.distance, gesture.profile, gesture.action, gesture.busy, speed);
        }
        if (gesture.action === 'menu') {
          // A flick can arrive while there is still a gap above the list.
          // Hand that space to the drawer so its animation starts in place.
          if (isCompact() && gesture.position?.gap) {
            moveLibrary({drawer:gesture.position.drawer + gesture.position.gap, gap:0});
          }
          settlePull();
        }
        else if (gesture.action === 'refresh') void refresh();
      }
      resetTouch();
    }, {capture:true, passive:false});
    listen(doc, 'touchcancel', resetTouch, {capture:true, passive:true});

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
      // Mobile browser bars can expand or collapse in the middle of a pull.
      if (gesture ? gesture.width !== win.innerWidth : returnFrame === null) resetPull();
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

    function onScroll() {
      if (touchScreen && onPullRefresh && !settleFrame && !rememberFrame) rememberFrame = raf(rememberPosition);
      updateTopHint();
      const current = Math.max(0, scrollY());
      const delta = current - previousScroll;
      previousScroll = current;
      revealPendingTopDrag();
      downDistance = isCompact() && isOpen() && !isDraggingItem() && delta > 0 ? downDistance + delta : 0;
      if (downDistance >= scrollToClose) {
        downDistance = 0;
        close();
      }
    }
    listen(win, 'scroll', onScroll, {passive:true});
    listen(workspace, 'scroll', onScroll, {passive:true});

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
      stopReturn();
      panelObserver.disconnect();
      clearTimeout(hintTimer);
      doc.removeEventListener('wheel', trackWheel);
      clearTimeout(wheelReset);
      wheelReset = 0;
    });
    return {refreshCompactInput, renderPullHint};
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
      renderPullHint();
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
      if (isCompact()) scrollTo(0);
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

    const {refreshCompactInput, renderPullHint} = setupMobileNavigation({sidebar, toggle, isCompact, isOpen, open: () => show('open'), close});
    let currentLayout = layoutKind();
    show(currentLayout === 'desktop' && pinned ? 'pinned' : 'closed');
    const readyFrame = raf(() => body.classList.add('navigation-ready'));
    function refreshDrawerLayout() {
      const nextLayout = layoutKind();
      if (nextLayout === currentLayout) return;
      currentLayout = nextLayout;
      suppressEdge = false;
      show(currentLayout === 'desktop' && pinned ? 'pinned' : 'closed');
      refreshCompactInput();
    }
    const drawerLayoutObserver = new ResizeObserverCtor(refreshDrawerLayout);
    drawerLayoutObserver.observe(workspaceWidth);
    listen(landscapePhone, 'change', refreshDrawerLayout);
    cleanups.push(() => {
      cancelHide();
      cancelRaf?.(readyFrame);
      drawerLayoutObserver.disconnect();
    });
  }

  // The card grid writes row spans while images load. Observing the full
  // workspace height from that same resize cycle causes a feedback loop.
  // These empty probes follow only the widths used by the layout breakpoints.
  function widthProbe(parent) {
    const probe = doc.createElement('span');
    probe.className = 'layout-width-probe';
    probe.setAttribute('aria-hidden', 'true');
    parent.append(probe);
    cleanups.push(() => probe.remove());
    return probe;
  }
  const workspaceWidth = widthProbe(workspace);
  const main = query('main');
  const mainWidth = widthProbe(main);
  setEditorWidth(preferredEditorWidth, false);
  let observedWorkspaceWidth;
  const workspaceObserver = new ResizeObserverCtor(([entry]) => {
    const width = entry.borderBoxSize?.[0]?.inlineSize ?? entry.target.getBoundingClientRect().width;
    if (width === observedWorkspaceWidth) return;
    observedWorkspaceWidth = width;
    syncWorkspaceLayout();
  });
  workspaceObserver.observe(workspaceWidth);
  listen(landscapePhone, 'change', syncWorkspaceLayout);
  setupNavigationDrawer();

  let observedMainWidth;
  const mainLayoutObserver = new ResizeObserverCtor(([entry]) => {
    const {width} = entry.contentRect;
    if (width === observedMainWidth) return;
    observedMainWidth = width;
    main.classList.toggle('narrow-content', width < 600);
    scheduleTitleFit();
  });
  mainLayoutObserver.observe(mainWidth);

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
    libraryScroller,
    refresh: () => refreshFromMenu?.(),
    setEditorWidth,
    syncWorkspaceLayout,
    setNavigationWidth,
    updateDragNavigation,
    dispose,
  };
}
