export function createTouchDragController({
  getCancelCurrentDrag,
  setCancelCurrentDrag,
  document: doc = globalThis.document,
  window: win = globalThis.window,
  setTimeout: setT = globalThis.setTimeout,
  clearTimeout: clearT = globalThis.clearTimeout,
} = {}) {
  let localCancel = null;
  const getCancel = getCancelCurrentDrag || (() => localCancel);
  const setCancel = setCancelCurrentDrag || (fn => { localCancel = fn; });
  let gesture = null;
  const cleanups = [];
  const listen = (target, type, fn, opts) => {
    if (!target) return;
    target.addEventListener(type, fn, opts);
    cleanups.push(() => target.removeEventListener?.(type, fn, opts));
  };

  const cancel = () => {
    const held = gesture;
    gesture = null;
    if (!held) return;
    clearT(held.timer);
    if (held.active) held.callbacks.cancel();
    if (getCancel() === cancel) setCancel(null);
  };

  const point = (touch, event) => ({
    clientX: touch.clientX,
    clientY: touch.clientY,
    pointerType: 'touch',
    pointerId: `touch:${touch.identifier}`,
    altKey: Boolean(event.altKey),
  });

  // A stationary hold lifts before the first move, when touchmove can still cancel native panning on iOS.
  listen(doc, 'touchstart', event => {
    if (gesture && event.touches.length !== 1) cancel();
  }, {capture: true, passive: true});

  function disarmMovingHold(touch) {
    if (gesture && !gesture.active && Math.hypot(touch.clientX - gesture.x, touch.clientY - gesture.y) > 6) cancel();
  }
  // Some browsers send pointer movement before the first touchmove. A slow
  // swipe can otherwise lift the card while the finger is already moving.
  listen(doc, 'pointermove', event => {
    if (event.pointerType === 'touch' && event.isPrimary) disarmMovingHold(event);
  }, {capture: true, passive: true});

  listen(doc, 'touchmove', event => {
    const held = gesture;
    if (!held) return;
    const touch = [...event.touches].find(value => value.identifier === held.id);
    if (event.touches.length !== 1 || !touch || !event.cancelable || !held.node.isConnected) {
      cancel();
      return;
    }
    if (!held.active) {
      // Never cancel native scrolling until the hold lifts; movement beyond jitter disarms it.
      held.point = point(touch, event);
      disarmMovingHold(touch);
      return;
    }
    event.preventDefault();
    held.callbacks.move(point(touch, event));
  }, {capture: true, passive: false});

  listen(doc, 'touchend', event => {
    const held = gesture;
    if (!held) return;
    const touch = [...event.changedTouches].find(value => value.identifier === held.id);
    if (!touch) {
      if (![...event.touches].some(value => value.identifier === held.id)) cancel();
      return;
    }
    if (!held.node.isConnected || event.touches.length) { cancel(); return; }
    gesture = null;
    clearT(held.timer);
    if (getCancel() === cancel) setCancel(null);
    if (held.active) {
      if (event.cancelable) event.preventDefault();
      held.callbacks.drop(point(touch, event));
    }
  }, {capture: true, passive: false});

  listen(doc, 'touchcancel', cancel, {capture: true, passive: true});
  listen(doc, 'pointercancel', event => {
    if (event.pointerType === 'touch' && gesture && !gesture.active) cancel();
  }, {capture: true, passive: true});
  listen(doc, 'scroll', () => { if (gesture && !gesture.active) cancel(); }, {capture: true, passive: true});
  for (const type of ['selectstart', 'contextmenu']) {
    listen(doc, type, event => {
      if (gesture?.active || gesture?.node.contains(event.target) && gesture.callbacks.canStart(event.target)) {
        event.preventDefault();
      }
    }, {capture: true});
  }
  listen(doc, 'visibilitychange', () => { if (doc.hidden) cancel(); });
  listen(win, 'blur', cancel);

  return {
    get active() { return Boolean(gesture?.active); },
    bind(node, callbacks) {
      node.addEventListener('touchstart', event => {
        if (event.touches.length !== 1 || !callbacks.canStart(event.target)) return;
        getCancel()?.();
        const touch = event.touches[0];
        const held = {
          node,
          callbacks,
          id: touch.identifier,
          active: false,
          timer: 0,
          x: touch.clientX,
          y: touch.clientY,
          point: point(touch, event),
        };
        gesture = held;
        setCancel(cancel);
        held.timer = setT(() => {
          if (gesture !== held) return;
          if (!node.isConnected || doc.hidden || callbacks.lift(held.point) === false) { cancel(); return; }
          held.active = true;
          setCancel(cancel);
        }, 360);
      }, {passive: true});
    },
    dispose() {
      cancel();
      for (const off of cleanups) off();
      cleanups.length = 0;
    },
  };
}

export function createDragController({
  $,
  element,
  state,
  isReadOnly = () => globalThis.inntakeViewerCapabilities?.readOnly === true,
  inCollection = () => false,
  orderedChildren = () => [],
  moveCollection = () => {},
  movePatch = () => ({}),
  removeFromViewPatch = () => ({}),
  changeItem = async () => false,
  navigationScrollerAt = () => null,
  libraryScroller = () => null,
  updateDragNavigation = () => {},
  document: doc = globalThis.document,
  window: win = globalThis.window,
  requestAnimationFrame: raf = globalThis.requestAnimationFrame,
  cancelAnimationFrame: cancelRaf = globalThis.cancelAnimationFrame,
  setTimeout: setT = globalThis.setTimeout,
  clearTimeout: clearT = globalThis.clearTimeout,
} = {}) {
  const query = $ || (selector => doc.querySelector(selector));
  let touchDragController = null;
  let cancelCurrentDragFn = null;

  function setupDropTarget(node, destination) {
    if (isReadOnly()) return;
    node.dataset.dropCollection = destination;
    node.addEventListener('dragover', event => {
      if (!state.draggingItem) return;
      event.preventDefault();
      event.dataTransfer.dropEffect = 'move';
      node.classList.add('drop-target');
    });
    node.addEventListener('dragleave', event => {
      if (!node.contains(event.relatedTarget)) node.classList.remove('drop-target');
    });
    node.addEventListener('drop', async event => {
      if (!state.draggingItem) return;
      event.preventDefault();
      node.classList.remove('drop-target');
      const source = state.sources.find(s => s.id === state.draggingItem);
      state.draggingItem = null;
      doc.body.classList.remove('dragging-card');
      if (source) await changeItem(source, movePatch(source, destination));
    });
  }

  function liftDragPreview(node, name, visual, grip) {
    const preview = query('#drag-feedback');
    const label = element('strong', '', name);
    const destination = element('small');
    const caption = element('span', 'drag-caption');
    caption.append(label, destination);
    preview.replaceChildren();
    if (visual) preview.append(visual.cloneNode(true));
    preview.append(caption);
    preview.hidden = false;
    node.classList.add('drag-source');
    const bounds = node.getBoundingClientRect();
    const offsetX = (grip.x - bounds.left) / Math.max(1, bounds.width) * preview.offsetWidth;
    const offsetY = (grip.y - bounds.top) / Math.max(1, bounds.height) * preview.offsetHeight;
    return {
      move(event, hint) {
        preview.style.transform = `translate3d(${event.clientX - offsetX}px,${event.clientY - offsetY}px,0)`;
        if (destination.textContent !== hint) destination.textContent = hint;
      },
      close() {
        node.classList.remove('drag-source');
        node.dataset.skipClick = 'true';
        setT(() => delete node.dataset.skipClick, 300);
        preview.hidden = true;
        preview.replaceChildren();
      },
    };
  }

  function setupTouchDrag(node, callbacks) {
    if (isReadOnly()) return;
    touchDragController ||= createTouchDragController({
      getCancelCurrentDrag: () => cancelCurrentDragFn,
      setCancelCurrentDrag: fn => { cancelCurrentDragFn = fn; },
      document: doc,
      window: win,
      setTimeout: setT,
      clearTimeout: clearT,
    });
    touchDragController.bind(node, callbacks);
  }

  function setupCardDrag(card, source) {
    if (isReadOnly()) return;
    let start = null, target = null;
    let preview = null, lastPoint = null, scrollFrame = 0;
    const targetAt = event => doc.elementFromPoint(event.clientX, event.clientY)?.closest('[data-drop-collection], [data-drop-remove]');

    function updateTarget(point) {
      const next = targetAt(point);
      if (target !== next) {
        target?.classList.remove('drop-target');
        target = next;
        target?.classList.add('drop-target');
      }
      preview.move(
        point,
        next?.dataset.dropRemove
          ? 'Remove from this collection'
          : next
            ? `${point.altKey || !query('#collection-filter').value ? 'Add' : 'Move'} to ${next.dataset.dropCollection}`
            : ''
      );
    }

    function scrollWhileHeld() {
      scrollFrame = 0;
      const scroller = navigationScrollerAt(lastPoint) || libraryScroller() || doc.scrollingElement;
      const bounds = scroller === doc.scrollingElement ? {top: 0, bottom: win.innerHeight} : scroller.getBoundingClientRect();
      const delta = lastPoint.clientY < bounds.top + 30 ? -7 : lastPoint.clientY > bounds.bottom - 30 ? 7 : 0;
      const before = scroller.scrollTop;
      if (delta) scroller.scrollTop += delta;
      if (before !== scroller.scrollTop) {
        updateDragNavigation(lastPoint);
        updateTarget(lastPoint);
        scrollFrame = raf(scrollWhileHeld);
      }
    }

    const clear = () => {
      cancelRaf(scrollFrame);
      scrollFrame = 0;
      lastPoint = null;
      doc.body.classList.remove('dragging-card');
      doc.querySelectorAll('.drop-target').forEach(node => node.classList.remove('drop-target'));
      preview?.close();
      preview = null;
      query('#remove-drop').hidden = true;
      if (start?.capture?.hasPointerCapture(start.pointerId)) start.capture.releasePointerCapture(start.pointerId);
      start = target = null;
      state.draggingItem = null;
      cancelCurrentDragFn = null;
      updateDragNavigation(null);
    };

    function lift() {
      const latest = state.sources.find(value => value.id === source.id);
      if (!latest) return false;
      state.draggingItem = latest.id;
      doc.body.classList.add('dragging-card');
      preview = liftDragPreview(
        card,
        latest.title || card.querySelector('.card-title')?.textContent || 'Untitled',
        card.querySelector('.card-media img:not([hidden])'),
        start
      );
    }

    function move(event) {
      if (!preview && lift() === false) return;
      query('#remove-drop').hidden = !query('#collection-filter').value;
      lastPoint = event;
      updateDragNavigation(event);
      updateTarget(event);
      if (!scrollFrame) scrollFrame = raf(scrollWhileHeld);
    }

    async function drop(event) {
      const wasDragging = state.draggingItem === source.id;
      const destination = wasDragging ? targetAt(event) : null;
      const latest = state.sources.find(value => value.id === source.id);
      const patch = latest && destination
        ? (destination.dataset.dropRemove ? removeFromViewPatch(latest) : movePatch(latest, destination.dataset.dropCollection, event.altKey))
        : null;
      clear();
      if (patch) await changeItem(latest, patch);
    }

    const targetElement = target => target?.nodeType === 1 ? target : target?.parentElement || null;
    const canStart = target => {
      const node = targetElement(target);
      return Boolean(node)
        && !card.classList.contains('floating-video')
        && !node.closest('.card-media.playing, .viewport-player, a, input, textarea, select, iframe, audio, video, summary, details, [contenteditable], [role="textbox"]')
        && (!node.closest('button') || Boolean(node.closest('.drag-handle, .card-title, .entry-gallery-item, .media-play')));
    };

    setupTouchDrag(card, {
      canStart: target => canStart(target) && !targetElement(target)?.closest('.drag-handle'),
      lift(event) {
        start = {x: event.clientX, y: event.clientY};
        if (lift() === false) { clear(); return false; }
        move(event);
      },
      move,
      drop,
      cancel: clear,
    });

    card.addEventListener('click', event => {
      if (card.dataset.skipClick) { event.preventDefault(); event.stopImmediatePropagation(); }
    }, true);
    card.addEventListener('dragstart', event => event.preventDefault());
    card.addEventListener('pointerdown', event => {
      const node = targetElement(event.target);
      if (!event.isPrimary || event.button !== 0 || !canStart(node)) return;
      if (event.pointerType === 'touch' && !node.closest('.drag-handle')) return;
      const capture = node.closest('button') || card;
      start = {x: event.clientX, y: event.clientY, pointerId: event.pointerId, capture};
      cancelCurrentDragFn = clear;
      capture.setPointerCapture(event.pointerId);
    });
    card.addEventListener('pointermove', event => {
      if (!start || event.pointerId !== start.pointerId) return;
      if (!state.draggingItem && Math.hypot(event.clientX - start.x, event.clientY - start.y) < 8) return;
      move(event);
      event.preventDefault();
    });
    card.addEventListener('pointerup', async event => {
      if (!start || event.pointerId !== start.pointerId) return;
      await drop(event);
    });
    for (const type of ['pointercancel', 'lostpointercapture']) {
      card.addEventListener(type, event => {
        if (start?.pointerId === event.pointerId) clear();
      });
    }
  }

  function setupCollectionDrag(row, name) {
    if (isReadOnly()) return;
    let start = null, destination = null, scrollFrame = null, lastPoint = null;
    let preview = null;

    function targetAt(event) {
      const target = doc.elementFromPoint(event.clientX, event.clientY)?.closest('[data-folder], [data-folder-root]');
      if (!target) return null;
      if (target.dataset.folderRoot) return {row: target, name: null, position: 'inside'};
      const targetName = target.dataset.folder;
      if (name === targetName || inCollection(targetName, name)) return null;
      const rect = target.getBoundingClientRect();
      const ratio = (event.clientY - rect.top) / rect.height;
      return {row: target, name: targetName, position: ratio < .25 ? 'before' : ratio > .75 ? 'after' : 'inside'};
    }

    function clear() {
      if (start?.capture?.hasPointerCapture(start.id)) start.capture.releasePointerCapture(start.id);
      start = null;
      state.draggingCollection = null;
      lastPoint = null;
      cancelRaf(scrollFrame);
      scrollFrame = null;
      preview?.close();
      preview = null;
      doc.body.classList.remove('dragging-collection');
      doc.querySelectorAll('.folder-before, .folder-after, .folder-inside').forEach(node => {
        node.classList.remove('folder-before', 'folder-after', 'folder-inside');
      });
      destination = null;
      cancelCurrentDragFn = null;
      updateDragNavigation(null);
    }

    function updateTarget(event) {
      doc.querySelectorAll('.folder-before, .folder-after, .folder-inside').forEach(node => {
        node.classList.remove('folder-before', 'folder-after', 'folder-inside');
      });
      destination = targetAt(event);
      destination?.row.classList.add('folder-' + destination.position);
      preview.move(
        event,
        !destination
          ? ''
          : !destination.name
            ? 'Move to top level'
            : `${destination.position === 'inside' ? 'Nest inside' : destination.position === 'before' ? 'Place before' : 'Place after'} ${destination.name}`
      );
    }

    function autoscroll() {
      if (!state.draggingCollection || !lastPoint) return;
      const p = lastPoint;
      const scroller = navigationScrollerAt(p);
      const bounds = scroller?.getBoundingClientRect();
      if (scroller && p.clientX >= bounds.left && p.clientX <= bounds.right && p.clientY >= bounds.top && p.clientY <= bounds.bottom) {
        const delta = p.clientY < bounds.top + 28 ? -7 : p.clientY > bounds.bottom - 28 ? 7 : 0;
        if (delta) {
          scroller.scrollTop += delta;
          updateDragNavigation(p);
          updateTarget(p);
        }
      }
      scrollFrame = raf(autoscroll);
    }

    function lift() {
      state.draggingCollection = name;
      doc.body.classList.add('dragging-collection');
      preview = liftDragPreview(row, name, row.querySelector('.collection-icon'), start);
      doc.querySelectorAll('.collection-menu[open]').forEach(menu => { menu.open = false; });
      scrollFrame = raf(autoscroll);
    }

    function move(event) {
      if (!preview) lift();
      lastPoint = event;
      updateDragNavigation(event);
      updateTarget(event);
    }

    async function drop(event) {
      const wasDragging = state.draggingCollection === name;
      const target = wasDragging ? targetAt(event) : null;
      clear();
      if (target) await moveCollection(name, target.name, target.position);
    }

    const canStart = target => !state.organizing && !target.closest('.collection-menu, .collection-toggle, a, input, textarea, select, iframe, audio, video, summary, details, [contenteditable], [role="textbox"]');

    setupTouchDrag(row, {
      canStart: target => canStart(target) && !target.closest('.collection-icon'),
      lift(event) {
        if (state.organizing) return false;
        start = {x: event.clientX, y: event.clientY};
        lift();
        move(event);
      },
      move,
      drop,
      cancel: clear,
    });

    row.addEventListener('dragstart', event => event.preventDefault());
    row.addEventListener('pointerdown', event => {
      if (!event.isPrimary || event.button !== 0 || !canStart(event.target)) return;
      if (event.pointerType === 'touch' && !event.target.closest('.collection-icon')) return;
      const capture = event.target.closest('.collection-chip') || row;
      start = {x: event.clientX, y: event.clientY, id: event.pointerId, capture};
      capture.setPointerCapture(event.pointerId);
      cancelCurrentDragFn = clear;
    });
    row.addEventListener('pointermove', event => {
      if (!start || event.pointerId !== start.id) return;
      if (!state.draggingCollection && Math.hypot(event.clientX - start.x, event.clientY - start.y) < 8) return;
      move(event);
      event.preventDefault();
    });
    row.addEventListener('pointerup', async event => {
      if (!start || event.pointerId !== start.id) return;
      await drop(event);
    });
    row.addEventListener('click', event => {
      if (row.dataset.skipClick) { event.preventDefault(); event.stopImmediatePropagation(); }
    }, true);
    for (const type of ['pointercancel', 'lostpointercapture']) {
      row.addEventListener(type, event => {
        if (start?.id === event.pointerId) clear();
      });
    }
    row.addEventListener('keydown', event => {
      if (!event.altKey || !['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'].includes(event.key) || event.target.closest('.collection-menu, .collection-toggle')) return;
      event.preventDefault();
      const parent = state.collectionParents[name] || null;
      const siblings = orderedChildren(parent);
      const index = siblings.indexOf(name);
      if (event.key === 'ArrowUp' && index > 0) moveCollection(name, siblings[index - 1], 'before');
      if (event.key === 'ArrowDown' && index < siblings.length - 1) moveCollection(name, siblings[index + 1], 'after');
      if (event.key === 'ArrowLeft' && parent) moveCollection(name, parent, 'after');
      if (event.key === 'ArrowRight' && index > 0) moveCollection(name, siblings[index - 1], 'inside');
    });
  }

  function dispose() {
    cancelCurrentDragFn?.();
    cancelCurrentDragFn = null;
    touchDragController?.dispose();
    touchDragController = null;
  }

  return {
    setupDropTarget,
    liftDragPreview,
    setupTouchDrag,
    setupCardDrag,
    setupCollectionDrag,
    cancelCurrentDrag: () => cancelCurrentDragFn?.(),
    get hasCancelCurrentDrag() { return Boolean(cancelCurrentDragFn); },
    get touchDragActive() { return Boolean(touchDragController?.active); },
    dispose,
  };
}
