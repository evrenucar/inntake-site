import {fitVideoThumbnail, galleryLayout, moveCropRect, cropPixels, readEditorImageBlob,
  isProviderPreview, setDirectPreview, previewPixels} from '../items/entry-images.js';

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

// The entire card composition has one coordinate space. Keep the actual
// visible bounds of each image for hit testing, focal zoom and 1:1 sizing.
export function imageBoard(sizes) {
  const ratios = sizes.map(size => size.ratio || size.width / size.height);
  const layout = galleryLayout(ratios);
  const width = Math.max(...sizes.map(size => size.width));
  const gap = Math.min(5, width / 100);
  const height = layout === 'mosaic' ? width * 9 / 16 :
    ratios.reduce((total, ratio) => total + width / ratio, 0) + gap * (sizes.length - 1);
  let y = 0;
  const tiles = ratios.map((ratio, i) => {
    if (layout !== 'mosaic') {
      const tile = {x:0, y, width, height:width/ratio};
      y += tile.height + gap;
      return tile;
    }
    const half = (width-gap)/2, row = (height-gap)/2;
    const spans = sizes.length === 3 && i === 0;
    const column = sizes.length === 3 && i === 2 ? 1 : i%2;
    const boxHeight = spans || sizes.length === 2 ? height : row;
    const w = Math.min(half, boxHeight * ratio);
    const h = w/ratio;
    return {
      x: column*(half+gap) + (half-w)/2,
      y: (i >= 2 ? row+gap : 0) + (boxHeight-h)/2,
      width:w, height:h,
    };
  });
  return {layout, width, height, tiles};
}

export function zoomAt(offset, from, to, point, destination = point) {
  return {
    x: destination.x - (point.x - offset.x) * to / from,
    y: destination.y - (point.y - offset.y) * to / from,
  };
}

const zero = () => ({x:0,y:0});
const full = () => ({x:0,y:0,width:1,height:1});
const distance = (a,b) => Math.hypot(a.x-b.x,a.y-b.y);
const middle = (a,b) => ({x:(a.x+b.x)/2, y:(a.y+b.y)/2});
const px = value => value + 'px';
function place(element, box) {
  Object.assign(element.style,{left:px(box.x),top:px(box.y),width:px(box.width),height:px(box.height)});
}

export function createImageViewer({
  $, resolvedLocalPath, copyImage, applyCrop, videoThumbnail = () => false,
  document:doc = globalThis.document,
  ResizeObserver:ResizeObserverCtor = globalThis.ResizeObserver,
} = {}) {
  const query = $ || (selector => doc.querySelector(selector));
  const dialog = query('#image-viewer'), stage = query('#image-stage'), board = query('#viewer-board');
  const caption = query('#viewer-caption');
  const cropFrame = query('#viewer-crop-frame'), selection = query('#viewer-selection');
  const cropButton = query('#viewer-crop'), save = query('#viewer-save-crop');
  const original = query('#viewer-original'), copy = query('#viewer-copy'), status = query('#viewer-status');
  const navigation = query('#viewer-navigation'), help = query('#viewer-help'), defaultHelp = help.textContent;
  const cleanups = [], pointers = new Map(), objectUrls = new Set();
  let source = null, index = 0, page = [], group = null, generation = 0;
  let scale = 1, offset = zero(), fitted = true, gesture, tap, lastTap, noticeTimer, lastTouch = 0;
  let crop = null, saving = false, beforeCrop, trackpad;
  const selected = () => page.find(item => item.index === index);
  const listen = (target, type, fn, options) => {
    target.addEventListener(type, fn, options);
    cleanups.push(() => target.removeEventListener(type, fn, options));
  };
  function notice(text, delay = 2400) {
    clearTimeout(noticeTimer);
    status.textContent = text;
    status.hidden = !text;
    if (text && delay) noticeTimer = setTimeout(() => { status.hidden = true; }, delay);
  }
  function fitScale(width = group.width, height = group.height) {
    return Math.min(8, Math.max(1, stage.clientWidth-24)/width, Math.max(1, stage.clientHeight-24)/height);
  }
  function actualSize() {
    const item = selected();
    return item?.image.naturalWidth && item.tile ? item.image.naturalWidth / item.tile.width : 1;
  }
  function limited(value) {
    return Math.max(Math.min(.05, fitScale()/2), Math.min(Math.max(16, 8*actualSize()), value));
  }
  function stagePoint(x, y) {
    if (!Number.isFinite(x) || !Number.isFinite(y)) return zero();
    const bounds = stage.getBoundingClientRect();
    return {x:x-bounds.left-bounds.width/2, y:y-bounds.top-bounds.height/2};
  }
  function drawCrop() {
    if (!crop || !group) return;
    const width = group.width*scale, height = group.height*scale;
    place(cropFrame, {x:(stage.clientWidth-width)/2+offset.x, y:(stage.clientHeight-height)/2+offset.y, width, height});
    place(selection, {x:crop.x*width, y:crop.y*height, width:crop.width*width, height:crop.height*height});
    const {width:w, height:h} = cropPixels(crop,group.width,group.height);
    save.disabled = saving || (w === group.width && h === group.height);
    caption.textContent = w + ' × ' + h + ' px · Drag the handles to crop';
  }
  function drawViewerImage() {
    if (!group || !source) return;
    offset = clampImageOffset(offset,scale,group.width,group.height,stage.clientWidth,stage.clientHeight);
    board.style.setProperty('--viewer-outline',px(2/scale));
    board.style.transform = 'translate3d(' + px(offset.x) + ',' + px(offset.y) + ',0) scale(' + scale + ')';
    const value = Math.round(scale/actualSize()*100) + '%', label = query('#viewer-scale');
    if (label.textContent !== value) label.textContent = value;
    drawCrop();
  }
  function fitViewerImage() {
    if (!group) return;
    scale = fitScale();
    offset = zero();
    fitted = true;
    drawViewerImage();
  }
  function zoomViewerImage(value, x = null, y = null) {
    if (!group) return;
    const next = limited(value);
    offset = zoomAt(offset,scale,next,x === null ? zero() : stagePoint(x,y));
    scale = next;
    fitted = false;
    drawViewerImage();
  }
  function focusTile(actual = false) {
    const tile = selected()?.tile;
    if (!tile || !group) return;
    scale = limited(actual ? actualSize() : Math.max(fitScale()*2, fitScale(tile.width,tile.height)));
    offset = {x:(group.width/2-tile.x-tile.width/2)*scale, y:(group.height/2-tile.y-tile.height/2)*scale};
    fitted = false;
    drawViewerImage();
  }

  function updateActions() {
    if (!source) return;
    const item = selected(), count = source.images.length;
    for (const tile of page) {
      tile.element.classList.toggle('is-selected', count > 1 && tile === item && !crop);
      tile.element.setAttribute('aria-current', String(tile === item));
    }
    navigation.hidden = count < 2 || Boolean(crop);
    query('#viewer-count').textContent = (index+1) + ' / ' + count;
    query('#viewer-previous').disabled = index === 0;
    query('#viewer-next').disabled = index === count-1;
    cropButton.hidden = !applyCrop;
    copy.disabled = cropButton.disabled = !item?.ready || item.opaque;
    if (item?.url) original.href = item.url;
    else original.removeAttribute('href');
    if (!crop) {
      caption.textContent = item?.error || (item?.ready ? source.title : 'Loading image…');
      copy.setAttribute('aria-label', count === 1 ? 'Copy image' : 'Copy image ' + (index+1) + ' of ' + count);
    }
  }

  function compose() {
    const visible = crop ? [selected()] : page;
    if (!visible.length) return;
    group = imageBoard(visible.map(item => ({
      width:item.image.naturalWidth || 640, height:item.image.naturalHeight || 360,
      ratio:crop ? null : item.ratio,
    })));
    board.dataset.layout = group.layout;
    Object.assign(board.style,{width:px(group.width),height:px(group.height),marginLeft:px(-group.width/2),marginTop:px(-group.height/2)});
    for (const item of page) item.element.hidden = !visible.includes(item);
    visible.forEach((item,i) => {
      item.tile = group.tiles[i];
      place(item.element,item.tile);
    });
    updateActions();
    if (fitted) fitViewerImage(); else drawViewerImage();
  }

  async function loadImage(item, token) {
    const live = () => token === generation && dialog.open;
    const fail = () => {
      if (!live()) return;
      item.error = 'Image ' + (item.index+1) + ' is unavailable on this device.';
      item.element.classList.add('unavailable');
      item.image.alt = item.error;
      compose();
    };
    try {
      let url = await resolvedLocalPath(item.attachment.path);
      if (!live()) return;
      if (!url) return fail();
      if (url.startsWith('data:')) {
        const blob = await readEditorImageBlob(url);
        if (!live()) return;
        url = URL.createObjectURL(blob);
        objectUrls.add(url);
      }
      item.url = url;
      item.image.onload = () => {
        if (!live()) return;
        item.ready = true;
        item.opaque = isProviderPreview(url) && !item.image.crossOrigin;
        if (item.opaque) item.error = 'Preview only. Open the original to save this image.';
        if (videoThumbnail(source,item.attachment)) item.ratio = fitVideoThumbnail(item.image);
        compose();
      };
      item.image.onerror = fail;
      if (isProviderPreview(url)) setDirectPreview(item.image,url,live);
      else item.image.src = url;
    } catch { fail(); }
  }
  function releasePointers() {
    for (const id of pointers.keys()) if (stage.hasPointerCapture?.(id)) stage.releasePointerCapture(id);
    pointers.clear();
    tap = gesture = lastTap = trackpad = null;
    stage.classList.remove('panning');
  }
  function clearPage() {
    generation++;
    releasePointers();
    for (const {image} of page) {
      image.onload = image.onerror = null;
      image.removeAttribute('src');
    }
    page = [];
    group = null;
    for (const url of objectUrls) URL.revokeObjectURL(url);
    objectUrls.clear();
    board.replaceChildren();
    original.removeAttribute('href');
    notice('');
  }
  function showViewerImage(next) {
    if (!source || crop || !source.images[next]) return;
    index = next;
    if (selected()) {
      updateActions();
      if (!fitted) focusTile(); else drawViewerImage();
      return;
    }
    clearPage();
    fitted = true;
    const first = Math.floor(index/4)*4;
    page = source.images.slice(first,first+4).map((attachment,i) => {
      const element = doc.createElement('div'), image = doc.createElement('img');
      element.className = 'viewer-tile';
      element.dataset.index = String(first+i);
      image.alt = attachment.title || source.title || 'Image ' + (first+i+1);
      image.draggable = false;
      image.decoding = 'async';
      element.append(image);
      board.append(element);
      return {element, image, attachment, index:first+i};
    });
    compose();
    for (const item of page) loadImage(item,generation);
  }
  function openImageViewer(next, at = 0) {
    if (!next.images?.length || saving) return;
    clearPage();
    source = next;
    cropMode(false);
    if (!dialog.open) dialog.showModal();
    showViewerImage(next.images[at] ? at : 0);
    stage.focus({preventScroll:true});
  }

  function cropMode(enabled) {
    releasePointers();
    notice('');
    query('#viewer-crop-actions').hidden = !enabled;
    query('#viewer-actions').hidden = enabled;
    cropFrame.hidden = !enabled;
    dialog.classList.toggle('is-cropping', enabled);
    help.textContent = enabled ? 'Drag to resize · arrow keys for fine adjustments' : defaultHelp;
    if (enabled) {
      beforeCrop = {scale,offset,fitted};
      fitted = true;
      crop = full();
      compose();
      selection.focus({preventScroll:true});
    } else {
      crop = null;
      if (beforeCrop && page.length) {
        ({scale,offset,fitted} = beforeCrop);
        compose();
        stage.focus({preventScroll:true});
      }
      beforeCrop = null;
    }
  }
  for (const [handle,label] of [['nw','top left'],['n','top'],['ne','top right'],['e','right'],['se','bottom right'],['s','bottom'],['sw','bottom left'],['w','left']]) {
    const button = doc.createElement('button');
    button.className = 'entry-crop-handle entry-crop-' + handle;
    button.type = 'button';
    button.dataset.cropHandle = handle;
    button.setAttribute('aria-label','Resize crop ' + label + ' with arrow keys');
    selection.append(button);
  }
  listen(cropButton,'click',() => {
    if (applyCrop && selected()?.ready) cropMode(true);
  });
  const cancel = query('#viewer-cancel-crop'), close = query('#viewer-close');
  listen(cancel,'click',() => { if (!saving) cropMode(false); });
  listen(save,'click',async () => {
    if (!crop || !applyCrop || saving || save.disabled) return;
    const token = generation, live = () => token === generation && dialog.open;
    saving = true;
    save.disabled = close.disabled = cancel.disabled = true;
    notice('Saving crop…',0);
    try {
      const item = selected();
      const preview = isProviderPreview(item.url) ? await previewPixels(item.image) : null;
      await applyCrop(source, index, {...crop}, live, preview);
      if (live()) dialog.close();
    } catch (error) {
      if (live()) notice(error.message || 'Could not save this crop. Try again.',0);
    } finally {
      saving = false;
      close.disabled = cancel.disabled = false;
      if (live()) drawCrop();
    }
  });
  listen(dialog,'cancel',event => {
    if (saving || crop) {
      event.preventDefault();
      if (!saving) cropMode(false);
    }
  });
  listen(close,'click',() => { if (!saving) dialog.close(); });
  listen(dialog,'click',event => { if (event.target === dialog && !saving && !crop) dialog.close(); });
  listen(dialog,'close',() => {
    if (dialog.open) return;
    clearPage();
    source = crop = beforeCrop = null;
  });

  function selectTile(item) {
    if (!item || index === item.index) return;
    index = item.index;
    updateActions();
    drawViewerImage();
  }
  async function copyTile(item) {
    if (crop || !item) return;
    selectTile(item);
    if (!item.ready) { notice('This image is not ready yet.'); return; }
    if (item.opaque) { notice(item.error); return; }
    const token = generation;
    try {
      await copyImage(item.attachment,item.image);
      if (generation === token) notice(page.length > 1 ? 'Image ' + (item.index+1) + ' copied' : 'Image copied');
    } catch {
      if (generation === token) notice('Copy failed. Allow clipboard access or open the original.',4200);
    }
  }
  listen(copy,'click',() => copyTile(selected()));
  listen(query('#viewer-zoom-in'),'click',() => zoomViewerImage(scale*1.35));
  listen(query('#viewer-zoom-out'),'click',() => zoomViewerImage(scale/1.35));
  listen(query('#viewer-fit'),'click',fitViewerImage);
  listen(query('#viewer-actual'),'click',() => focusTile(true));
  listen(query('#viewer-previous'),'click',() => showViewerImage(index-1));
  listen(query('#viewer-next'),'click',() => showViewerImage(index+1));

  function tileAt(point) {
    if (!group) return null;
    const x = (point.x-offset.x)/scale+group.width/2, y = (point.y-offset.y)/scale+group.height/2;
    return page.find(({tile,element}) => !element.hidden && tile && x>=tile.x && x<=tile.x+tile.width && y>=tile.y && y<=tile.y+tile.height);
  }
  function beginGesture(target) {
    const [a,b] = pointers.values();
    if (!a) { gesture = null; return; }
    if (b) {
      tap = lastTap = null;
      gesture = {kind:'pinch', distance:Math.max(1,distance(a,b)), point:middle(a,b), offset, scale};
    } else if (crop && target && selection.contains(target)) {
      gesture = {kind:'crop', handle:target.dataset.cropHandle || 'move', point:a, crop};
    } else {
      gesture = {kind:'pan', point:a, offset};
    }
  }
  const pointer = event => stagePoint(event.clientX,event.clientY);
  // WebKit can deliver a desktop trackpad pinch as a gesture rather than
  // wheel events. Touchscreen pinches already have their own pointer pair.
  listen(stage,'gesturestart',event => {
    if (!group || saving || pointers.size) return;
    event.preventDefault();
    trackpad = {scale, offset, point:pointer(event)};
  },{passive:false});
  listen(stage,'gesturechange',event => {
    if (!trackpad || !group || saving || pointers.size || !Number.isFinite(event.scale) || event.scale<=0) return;
    event.preventDefault();
    scale = limited(trackpad.scale*event.scale);
    offset = zoomAt(trackpad.offset,trackpad.scale,scale,trackpad.point,pointer(event));
    fitted = false;
    drawViewerImage();
  },{passive:false});
  listen(stage,'gestureend',() => { trackpad = null; });
  listen(stage,'wheel',event => {
    event.preventDefault();
    if (saving || !group || trackpad) return;
    const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? stage.clientHeight : 1;
    if (!event.ctrlKey && (event.shiftKey || Math.abs(event.deltaX)>Math.abs(event.deltaY))) {
      offset = {x:offset.x-(event.deltaX || event.deltaY)*unit, y:offset.y-(event.shiftKey ? 0 : event.deltaY*unit)};
      fitted = false;
      drawViewerImage();
    } else {
      const delta = event.deltaY * unit * (event.ctrlKey ? .012 : .0025);
      zoomViewerImage(scale*Math.exp(-Math.max(-1,Math.min(1,delta))),event.clientX,event.clientY);
    }
  },{passive:false});
  listen(stage,'contextmenu', event => {
    event.preventDefault();
    event.stopPropagation();
    if (crop || pointers.size || Date.now()-lastTouch < 600) return;
    const item = tileAt(pointer(event));
    if (item) copyTile(item);
  });
  function zoomHere(item,event) {
    if (!item || crop) return;
    selectTile(item);
    if (fitted) zoomViewerImage(Math.max(fitScale(item.tile.width,item.tile.height),scale*2.35),event.clientX,event.clientY);
    else fitViewerImage();
  }
  listen(stage,'dblclick',event => {
    // Mobile Chromium can synthesize a mouse double-click after both taps
    // have already been handled by pointerup.
    if (!crop && Date.now()-lastTouch >= 600) zoomHere(tileAt(pointer(event)),event);
  });
  listen(stage,'pointerdown',event => {
    if (event.pointerType === 'mouse') lastTouch = 0;
    if (saving || event.button !== 0 || (event.ctrlKey && event.pointerType === 'mouse') || !group) return;
    trackpad = null;
    const point = pointer(event);
    pointers.set(event.pointerId,point);
    tap = !crop && pointers.size === 1 ? {point,item:tileAt(point),time:Date.now()} : null;
    beginGesture(event.target);
    if (gesture.kind === 'crop') event.target.focus?.({preventScroll:true});
    else stage.focus({preventScroll:true});
    if (stage.isConnected) stage.setPointerCapture(event.pointerId);
    event.preventDefault();
  });
  listen(stage,'pointermove',event => {
    if (!group) return;
    const point = pointer(event);
    if (!pointers.has(event.pointerId) || !gesture || saving) return;
    pointers.set(event.pointerId,point);
    if (tap && distance(point,tap.point)<6) return;
    tap = null;
    const [a,b] = pointers.values();
    if (gesture.kind === 'pinch' && b) {
      scale = limited(gesture.scale*distance(a,b)/gesture.distance);
      offset = zoomAt(gesture.offset,gesture.scale,scale,gesture.point,middle(a,b));
    } else if (gesture.kind === 'crop') {
      crop = moveCropRect(gesture.crop,gesture.handle,(point.x-gesture.point.x)/(scale*group.width),(point.y-gesture.point.y)/(scale*group.height));
      drawCrop();
      return;
    } else {
      offset = {x:gesture.offset.x+point.x-gesture.point.x, y:gesture.offset.y+point.y-gesture.point.y};
    }
    fitted = false;
    stage.classList.add('panning');
    drawViewerImage();
  });
  function finishGesture(event) {
    if (!pointers.has(event.pointerId)) return;
    const point = pointer(event);
    const press = event.type === 'pointerup' && tap && distance(tap.point,point)<8 ? tap : null;
    if (event.type === 'pointercancel' && gesture?.kind === 'crop') { crop = gesture.crop; drawCrop(); }
    pointers.delete(event.pointerId);
    if (stage.hasPointerCapture(event.pointerId)) stage.releasePointerCapture(event.pointerId);
    tap = null;
    if (!pointers.size) stage.classList.remove('panning');
    beginGesture();
    if (!press || crop) return;
    if (!press.item) {
      if (Math.abs(point.x-offset.x) > group.width*scale/2 || Math.abs(point.y-offset.y) > group.height*scale/2) dialog.close();
      return;
    }
    selectTile(press.item);
    if (event.pointerType === 'mouse') return;
    const now = lastTouch = Date.now();
    if (now-press.time>=480) {
      lastTap = null;
      event.preventDefault();
      copyTile(press.item);
    } else if (lastTap && now-lastTap.time<320 && distance(lastTap.point,point)<30) {
      lastTap = null;
      event.preventDefault();
      zoomHere(press.item,event);
    } else lastTap = {point,time:now};
  }
  for (const type of ['pointerup','pointercancel','lostpointercapture']) listen(stage,type,finishGesture);
  listen(dialog,'keydown',event => {
    if (!group || saving || event.ctrlKey || event.metaKey || event.altKey) return;
    const key = event.key.toLowerCase();
    if (key === '+' || key === '=') zoomViewerImage(scale*1.35);
    else if (key === '-') zoomViewerImage(scale/1.35);
    else if (key === '0' || key === 'f') fitViewerImage();
    else if (key === '[' || key === ']') showViewerImage(index+(key === '[' ? -1 : 1));
    else if (key.startsWith('arrow')) {
      const x = Number(key==='arrowright')-Number(key==='arrowleft');
      const y = Number(key==='arrowdown')-Number(key==='arrowup');
      if (crop && selection.contains(event.target)) {
        const step = event.shiftKey ? .05 : .01;
        crop = moveCropRect(crop,event.target.dataset.cropHandle || 'move',x*step,y*step);
        drawCrop();
      } else {
        const step = event.shiftKey ? 100 : 40;
        offset = {x:offset.x-x*step,y:offset.y-y*step};
        fitted = false;
        drawViewerImage();
      }
    } else return;
    event.preventDefault();
    event.stopPropagation();
  });
  const observer = new ResizeObserverCtor(() => {
    if (!dialog.open) return;
    if (fitted) fitViewerImage(); else drawViewerImage();
  });
  observer.observe(stage);
  function dispose() {
    observer.disconnect();
    for (const off of cleanups) off();
    clearPage();
    selection.replaceChildren();
    if (dialog.open) dialog.close();
  }
  return {openImageViewer, showViewerImage, fitViewerImage, zoomViewerImage, drawViewerImage, dispose};
}
