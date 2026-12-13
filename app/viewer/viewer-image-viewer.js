export function clampImageOffset(offset, scale, naturalWidth, naturalHeight, stageWidth, stageHeight) {
  const scaledW = naturalWidth * scale;
  const scaledH = naturalHeight * scale;
  const stageW = Math.max(1, stageWidth);
  const stageH = Math.max(1, stageHeight);
  // Keep at least 80px of the image reachable inside the stage while allowing drag-to-pan at fit scale.
  const keepX = Math.min(80, scaledW / 2);
  const keepY = Math.min(80, scaledH / 2);
  const maxX = Math.max(0, (stageW + scaledW) / 2 - keepX);
  const maxY = Math.max(0, (stageH + scaledH) / 2 - keepY);
  return {
    x: Math.max(-maxX, Math.min(maxX, offset.x)),
    y: Math.max(-maxY, Math.min(maxY, offset.y)),
  };
}

export function createImageViewer({
  $,
  resolvedLocalPath,
  contextCopyButton,
  document: doc = globalThis.document,
  ResizeObserver: ResizeObserverCtor = globalThis.ResizeObserver,
} = {}) {
  const query = $ || (selector => doc.querySelector(selector));
  const imageDialog = query('#image-viewer');
  const imageStage = query('#image-stage');
  const viewerImage = query('#viewer-image');
  let viewerSource = null, viewerIndex = 0, imageScale = 1, imageOffset = {x: 0, y: 0}, imageFits = true;
  const imagePointers = new Map();
  let imageGesture = null, imageBackdropTap = null;
  let viewerImageRequest = 0;
  const cleanups = [];
  const listen = (target, type, fn, opts) => {
    if (!target) return;
    target.addEventListener(type, fn, opts);
    cleanups.push(() => target.removeEventListener(type, fn, opts));
  };

  function outsideViewerImage(event) {
    if (viewerImage.hidden || !viewerImage.naturalWidth) return true;
    const bounds = viewerImage.getBoundingClientRect();
    return event.clientX < bounds.left || event.clientX > bounds.right || event.clientY < bounds.top || event.clientY > bounds.bottom;
  }

  function imageFitScale() {
    if (!viewerImage.naturalWidth) return 1;
    return Math.min(1, Math.max(1, imageStage.clientWidth - 36) / viewerImage.naturalWidth, Math.max(1, imageStage.clientHeight - 36) / viewerImage.naturalHeight);
  }

  function drawViewerImage() {
    imageOffset = clampImageOffset(imageOffset, imageScale, viewerImage.naturalWidth, viewerImage.naturalHeight, imageStage.clientWidth, imageStage.clientHeight);
    viewerImage.style.width = viewerImage.naturalWidth + 'px'; viewerImage.style.height = viewerImage.naturalHeight + 'px';
    viewerImage.style.marginLeft = -viewerImage.naturalWidth / 2 + 'px'; viewerImage.style.marginTop = -viewerImage.naturalHeight / 2 + 'px';
    viewerImage.style.transform = `translate(${imageOffset.x}px, ${imageOffset.y}px) scale(${imageScale})`;
    query('#viewer-scale').textContent = Math.round(imageScale * 100) + '%';
  }

  function fitViewerImage() {
    imageScale = imageFitScale();
    imageOffset = {x: 0, y: 0};
    imageFits = true;
    drawViewerImage();
  }

  function zoomViewerImage(scale, clientX = null, clientY = null) {
    if (!viewerImage.naturalWidth) return;
    const bounds = imageStage.getBoundingClientRect();
    const point = {x: clientX === null ? 0 : clientX - bounds.left - bounds.width / 2, y: clientY === null ? 0 : clientY - bounds.top - bounds.height / 2};
    const next = Math.max(Math.min(.05, imageFitScale() / 2), Math.min(8, scale)), ratio = next / imageScale;
    imageOffset = {x: point.x - (point.x - imageOffset.x) * ratio, y: point.y - (point.y - imageOffset.y) * ratio};
    imageScale = next; imageFits = false; drawViewerImage();
  }

  async function showViewerImage(index) {
    const request = ++viewerImageRequest, source = viewerSource;
    if (!source) return;
    viewerIndex = index; imagePointers.clear(); imageGesture = imageBackdropTap = null; imageStage.classList.remove('panning');
    const attachment = viewerSource.images[index];
    viewerImage.onload = null; viewerImage.onerror = null; viewerImage.removeAttribute('src');
    viewerImage.hidden = true; viewerImage.alt = viewerSource.title;
    query('#viewer-caption').textContent = `${viewerSource.images.length > 1 ? `${index + 1} / ${viewerSource.images.length} · ` : ''}${viewerSource.title}`;
    query('#viewer-original').removeAttribute('href');
    const copy = contextCopyButton({...viewerSource, url: null, images: [attachment]}); copy.textContent = 'Copy image'; query('#viewer-copy-slot').replaceChildren(copy);
    query('#viewer-previous').hidden = query('#viewer-next').hidden = viewerSource.images.length < 2;
    query('#viewer-previous').disabled = index === 0; query('#viewer-next').disabled = index === viewerSource.images.length - 1;
    try {
      const url = await resolvedLocalPath(attachment.path);
      if (viewerSource !== source || request !== viewerImageRequest) return;
      if (!url) throw Error('This image has not downloaded yet.');
      query('#viewer-original').href = url;
      viewerImage.onload = () => {
        if (viewerSource === source && request === viewerImageRequest) { viewerImage.hidden = false; fitViewerImage(); }
      };
      viewerImage.onerror = () => {
        if (viewerSource === source && request === viewerImageRequest) query('#viewer-caption').textContent = 'This image could not be loaded. Open the original file to check it.';
      };
      viewerImage.src = url;
    } catch (error) {
      if (viewerSource === source && request === viewerImageRequest) query('#viewer-caption').textContent = error.message || 'This image could not be loaded.';
    }
  }

  function openImageViewer(source, index = 0) {
    if (!source.images?.length) return;
    viewerSource = source;
    if (!imageDialog.open) imageDialog.showModal();
    showViewerImage(index); imageStage.focus({preventScroll: true});
  }

  function startImageGesture() {
    const points = [...imagePointers.values()];
    if (points.length === 1) imageGesture = {kind: 'pan', point: points[0], offset: {...imageOffset}};
    else if (points.length >= 2) imageGesture = {kind: 'pinch', distance: Math.max(1, Math.hypot(points[1].x - points[0].x, points[1].y - points[0].y)), midpoint: {x: (points[0].x + points[1].x) / 2, y: (points[0].y + points[1].y) / 2}, offset: {...imageOffset}, scale: imageScale};
    else imageGesture = null;
  }

  function finishImagePointer(event) {
    const dismiss = event.type === 'pointerup' && imageBackdropTap?.id === event.pointerId
      && Math.hypot(event.clientX - imageBackdropTap.x, event.clientY - imageBackdropTap.y) <= 8 && outsideViewerImage(event);
    imageBackdropTap = null;
    imagePointers.delete(event.pointerId);
    try { if (imageStage.hasPointerCapture(event.pointerId)) imageStage.releasePointerCapture(event.pointerId); } catch {}
    if (!imagePointers.size) imageStage.classList.remove('panning'); startImageGesture();
    if (dismiss) { event.preventDefault(); event.stopPropagation(); imageDialog.close(); }
  }

  function clearActiveImage() {
    for (const id of imagePointers.keys()) {
      try { if (imageStage.hasPointerCapture(id)) imageStage.releasePointerCapture(id); } catch {}
    }
    imagePointers.clear(); imageGesture = imageBackdropTap = null; viewerSource = null; viewerImageRequest++;
    viewerImage.onload = viewerImage.onerror = null; viewerImage.removeAttribute('src'); imageStage.classList.remove('panning');
  }

  listen(query('#viewer-close'), 'click', () => imageDialog.close());
  listen(imageDialog, 'click', event => { if (event.target === imageDialog) { event.stopPropagation(); imageDialog.close(); } });
  listen(imageDialog, 'close', clearActiveImage);
  listen(query('#viewer-zoom-in'), 'click', () => zoomViewerImage(imageScale * 1.35));
  listen(query('#viewer-zoom-out'), 'click', () => zoomViewerImage(imageScale / 1.35));
  listen(query('#viewer-fit'), 'click', fitViewerImage);
  listen(query('#viewer-actual'), 'click', () => zoomViewerImage(1));
  listen(query('#viewer-previous'), 'click', () => { if (viewerSource && viewerIndex > 0) showViewerImage(viewerIndex - 1); });
  listen(query('#viewer-next'), 'click', () => { if (viewerSource && viewerIndex < viewerSource.images.length - 1) showViewerImage(viewerIndex + 1); });
  listen(imageStage, 'wheel', event => { event.preventDefault(); zoomViewerImage(imageScale * Math.exp(-event.deltaY * .002), event.clientX, event.clientY); }, {passive: false});
  listen(imageStage, 'dblclick', event => { if (imageFits) zoomViewerImage(Math.max(1, imageScale * 2), event.clientX, event.clientY); else fitViewerImage(); });
  listen(imageStage, 'pointerdown', event => {
    if (event.button !== 0) return;
    const outside = outsideViewerImage(event);
    imageBackdropTap = !imagePointers.size && outside ? {id: event.pointerId, x: event.clientX, y: event.clientY} : null;
    if (outside && !imagePointers.size) return;
    if (!viewerImage.naturalWidth) return;
    imagePointers.set(event.pointerId, {x: event.clientX, y: event.clientY});
    try { imageStage.setPointerCapture(event.pointerId); } catch {}
    imageStage.classList.add('panning');
    startImageGesture();
    event.preventDefault();
  });
  listen(imageStage, 'pointermove', event => {
    if (!imagePointers.size) imageStage.classList.toggle('over-image', !outsideViewerImage(event));
    if (imageBackdropTap && Math.hypot(event.clientX - imageBackdropTap.x, event.clientY - imageBackdropTap.y) > 8) imageBackdropTap = null;
    if (!imagePointers.has(event.pointerId) || !imageGesture) return;
    imagePointers.set(event.pointerId, {x: event.clientX, y: event.clientY});
    const points = [...imagePointers.values()];
    if (imageGesture.kind === 'pinch' && points.length >= 2) {
      const bounds = imageStage.getBoundingClientRect(), center = {x: bounds.left + bounds.width / 2, y: bounds.top + bounds.height / 2};
      const mid = {x: (points[0].x + points[1].x) / 2, y: (points[0].y + points[1].y) / 2};
      imageScale = Math.max(Math.min(.05, imageFitScale() / 2), Math.min(8, imageGesture.scale * Math.hypot(points[1].x - points[0].x, points[1].y - points[0].y) / imageGesture.distance));
      const ratio = imageScale / imageGesture.scale;
      imageOffset = {x: mid.x - center.x - (imageGesture.midpoint.x - center.x - imageGesture.offset.x) * ratio, y: mid.y - center.y - (imageGesture.midpoint.y - center.y - imageGesture.offset.y) * ratio};
    } else imageOffset = {x: imageGesture.offset.x + event.clientX - imageGesture.point.x, y: imageGesture.offset.y + event.clientY - imageGesture.point.y};
    imageFits = false; drawViewerImage();
  });
  listen(imageStage, 'pointerup', finishImagePointer);
  listen(imageStage, 'pointercancel', finishImagePointer);
  listen(imageStage, 'keydown', event => {
    if (['+', '='].includes(event.key)) zoomViewerImage(imageScale * 1.35);
    else if (event.key === '-') zoomViewerImage(imageScale / 1.35);
    else if (event.key === '0' || event.key.toLowerCase() === 'f') fitViewerImage();
    else if (event.key.startsWith('Arrow')) {
      const move = event.shiftKey ? 100 : 40;
      if (event.key === 'ArrowLeft') imageOffset.x += move;
      if (event.key === 'ArrowRight') imageOffset.x -= move;
      if (event.key === 'ArrowUp') imageOffset.y += move;
      if (event.key === 'ArrowDown') imageOffset.y -= move;
      imageFits = false; drawViewerImage();
    } else return;
    event.preventDefault();
  });

  const viewerLayoutObserver = new ResizeObserverCtor(() => {
    if (imageDialog.open && viewerImage.naturalWidth) {
      if (imageFits) fitViewerImage(); else drawViewerImage();
    }
  });
  viewerLayoutObserver.observe(imageStage);

  const toolbar = query('#image-viewer .viewer-toolbar');
  const viewerToolbarObserver = new ResizeObserverCtor(() => {
    const bar = query('#image-viewer .viewer-toolbar');
    if (bar) imageStage.style.top = bar.offsetTop + Math.max(bar.offsetHeight, 44) + 16 + 'px';
  });
  if (toolbar) viewerToolbarObserver.observe(toolbar);

  function dispose() {
    viewerLayoutObserver.disconnect();
    viewerToolbarObserver.disconnect();
    for (const off of cleanups) off();
    cleanups.length = 0;
    clearActiveImage();
    if (imageDialog?.open) imageDialog.close();
  }

  return {
    openImageViewer,
    showViewerImage,
    fitViewerImage,
    zoomViewerImage,
    drawViewerImage,
    dispose,
  };
}
