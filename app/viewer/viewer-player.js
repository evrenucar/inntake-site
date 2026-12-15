import {createFloatingPlayer} from './floating-player.js';
import {forgetPlayback, rememberPlayback, takePlayback} from './playback-session.js';

function httpUrl(value) {
  try {
    const url = new URL(value);
    return ['https:', 'http:'].includes(url.protocol) ? url : null;
  } catch { return null; }
}

export function videoStart(value) {
  const url = httpUrl(value);
  if (!url) return 0;
  const raw = url.searchParams.get('t') || url.searchParams.get('start') || new URLSearchParams(url.hash.slice(1)).get('t') || '';
  if (/^\d+$/.test(raw)) return Math.min(Number(raw), 2147483647);
  const units = /^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?$/.exec(raw);
  if (units && raw) return Math.min(Number(units[1] || 0) * 3600 + Number(units[2] || 0) * 60 + Number(units[3] || 0), 2147483647);
  const clock = /^(\d+):(\d{1,2})(?::(\d{1,2}))?$/.exec(raw);
  return clock ? Number(clock[1]) * (clock[3] ? 3600 : 60) + Number(clock[2]) * (clock[3] ? 60 : 1) + Number(clock[3] || 0) : 0;
}

export function timeLabel(seconds) {
  return [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60]
    .slice(seconds >= 3600 ? 0 : 1).map((value, index) => index ? String(value).padStart(2, '0') : String(value)).join(':');
}

const youtubeOrigin = 'https://www.youtube.com';

export function youtubeWatchUrl(videoId, position = 0) {
  const url = new URL(youtubeOrigin + '/watch');
  url.searchParams.set('v', videoId);
  if (Number.isFinite(position) && position >= 1) url.searchParams.set('t', Math.floor(position) + 's');
  return url.href;
}

// Keep the provider inside the cross-origin player. No provider script runs
// in the library's document.
export function youtubeFrame(element, videoId, title, start, eventOrigin, autoplay = true) {
  const frame = element('iframe', 'inline-video');
  const url = new URL(youtubeOrigin + '/embed/' + videoId);
  url.search = new URLSearchParams({autoplay:autoplay ? '1' : '0', playsinline:'1', controls:'1', fs:'1', start:String(start)});
  if (eventOrigin) {
    url.searchParams.set('enablejsapi', '1');
    url.searchParams.set('origin', eventOrigin);
  }
  frame.src = url.href;
  frame.title = 'Play ' + title;
  frame.allow = 'autoplay; encrypted-media; picture-in-picture; fullscreen';
  frame.allowFullscreen = true;
  frame.referrerPolicy = 'strict-origin-when-cross-origin';
  return frame;
}

// Subscribe to the IFrame player's widget messages. A fresh iframe per track
// gives every playback a distinct WindowProxy, even for two saved timestamps
// of the same video. Never accept messages from a previous or sibling frame.
export function watchYouTubeFrame(frame, {onEnd, onError, onBlocked, onPlaying, onTimeout, onPosition, videoId}, win = window) {
  let closed = false, ready = false, attempts = 0;
  const send = message => frame.contentWindow?.postMessage(JSON.stringify({...message, id:1, channel:'widget'}), youtubeOrigin);
  function listen() {
    if (closed || ready) return;
    if (++attempts > 48) {
      win.clearInterval(timer);
      onTimeout?.();
      return;
    }
    send({event:'listening'});
  }
  function message(event) {
    if (closed || event.origin !== youtubeOrigin || !event.source || event.source !== frame.contentWindow) return;
    let payload;
    try { payload = typeof event.data === 'string' ? JSON.parse(event.data) : event.data; }
    catch { return; }
    if (!payload || typeof payload !== 'object') return;
    if (payload.event === 'onReady' && !ready) {
      ready = true;
      win.clearInterval(timer);
      for (const name of ['onStateChange', 'onError', 'onAutoplayBlocked']) {
        send({event:'command', func:'addEventListener', args:[name]});
      }
    }
    if (payload.event === 'onAutoplayBlocked') onBlocked?.();
    const delivery = payload.event === 'initialDelivery' || payload.event === 'infoDelivery';
    const reportedId = delivery && payload.info?.videoData?.video_id;
    if (videoId && reportedId && reportedId !== videoId) return;
    const state = payload.event === 'onStateChange' ? payload.info :
      delivery ? payload.info?.playerState : null;
    const time = delivery ? payload.info?.currentTime : null;
    if (Number.isFinite(time) && time >= 0 && time <= 2147483647 && state !== -1) onPosition?.(Math.floor(time), state);
    if (state === 1) onPlaying?.();
    if ((payload.event === 'onError' && onError) || (state === 0 && onEnd)) {
      dispose();
      if (state === 0) onEnd();
      else onError(payload.info);
    }
  }
  function dispose() {
    closed = true;
    win.clearInterval(timer);
    frame.removeEventListener('load', listen);
    win.removeEventListener('message', message);
  }
  const timer = win.setInterval(listen, 250);
  win.addEventListener('message', message);
  frame.addEventListener('load', listen);
  return dispose;
}

// Keep just the last reported time in this tab. The user can switch to the
// official YouTube app or come back to this same queue without a hidden embed.
export function mountYouTubePlayback({
  screen, original, element, videoId, title, start, resumeAt, document:doc, window:win, ...callbacks
}) {
  let position = resumeAt ?? start, unsubscribe, started = false, disposed = false, tooSmall = false;
  const undersized = box => box.width < 200 || box.height < 200;
  const updateLink = () => {
    original.href = youtubeWatchUrl(videoId, position);
    const label = 'Open on YouTube' + (position ? ' at ' + timeLabel(position) : '');
    original.setAttribute('aria-label', label);
    original.title = label + '. For screen-off playback, use the YouTube mobile app with Premium.';
  };
  function onPosition(seconds, state) {
    // An unstarted frame can report zero before seeking to a saved timestamp.
    if (seconds === 0 && position > 0 && !started && state !== 1) return;
    if (seconds === position) return;
    position = seconds;
    updateLink();
  }
  function suspend() {
    if (disposed || !unsubscribe) return;
    unsubscribe();
    unsubscribe = null;
    showResume();
  }
  function showResume() {
    tooSmall = undersized(screen.getBoundingClientRect());
    if (tooSmall) {
      const link = element('a', 'video-resume', 'Open on YouTube ↗');
      link.href = original.href;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      screen.replaceChildren(link);
    } else {
      const resume = element('button', 'video-resume', position ? 'Resume at ' + timeLabel(position) : 'Resume video');
      resume.type = 'button';
      resume.addEventListener('click', play);
      screen.replaceChildren(resume);
    }
    callbacks.onSuspend?.(position);
  }
  function play() {
    if (disposed || unsubscribe) return;
    const box = screen.getBoundingClientRect();
    if (doc.hidden || undersized(box)) { showResume(); return; }
    const width = Math.max(0, Math.min(box.right, win.innerWidth) - Math.max(box.left, 0));
    const height = Math.max(0, Math.min(box.bottom, win.innerHeight) - Math.max(box.top, 0));
    const visible = width * height > box.width * box.height / 2;
    callbacks.onStart?.();
    started = false;
    const frame = youtubeFrame(element, videoId, title, position, win.location.origin, visible);
    unsubscribe = watchYouTubeFrame(frame, {
      ...callbacks, videoId, onPosition,
      onPlaying() { started = true; callbacks.onPlaying?.(); },
    }, win);
    screen.replaceChildren(frame);
  }
  const visibility = () => { if (doc.hidden) suspend(); };
  // Rotation, split screen and floating-player resizing can change a running
  // player's usable viewport. Growing again must not start playback by itself.
  const observer = win.ResizeObserver && new win.ResizeObserver(() => {
    if (disposed || undersized(screen.getBoundingClientRect()) === tooSmall) return;
    if (unsubscribe) suspend();
    else showResume();
  });
  observer?.observe(screen);
  updateLink();
  doc.addEventListener('visibilitychange', visibility);
  win.addEventListener('pagehide', suspend);
  original.addEventListener('click', suspend);
  if (resumeAt != null) showResume();
  else play();
  return () => {
    disposed = true;
    observer?.disconnect();
    unsubscribe?.();
    doc.removeEventListener('visibilitychange', visibility);
    win.removeEventListener('pagehide', suspend);
    original.removeEventListener('click', suspend);
  };
}

export function createVideoPlayer({
  cards,
  libraryScroller = () => null,
  element,
  youtubeVideoId,
  externalButton,
  render,
  document: doc = globalThis.document,
  window: win = globalThis.window,
  ResizeObserver: ResizeObserverCtor = globalThis.ResizeObserver,
  requestAnimationFrame: raf = globalThis.requestAnimationFrame,
} = {}) {
  let activeVideo = null;

  function fitVideoCard(card) {
    if (card.classList.contains('floating-video')) return;
    // Release an old span before reading CSSOM so implicit tracks don't skew column counts.
    card.style.gridColumnEnd = '';
    const grid = win.getComputedStyle(cards);
    const columns = grid.gridTemplateColumns.split(/\s+/).map(Number.parseFloat).filter(width => Number.isFinite(width) && width > 0);
    const gap = Number.parseFloat(grid.columnGap) || 0;
    const style = win.getComputedStyle(card);
    const padding = (Number.parseFloat(style.paddingLeft) || 0) + (Number.parseFloat(style.paddingRight) || 0);
    let span = 0, width = -gap;
    do { width += (columns[span] || 0) + gap; span++; }
    while (span < columns.length && width - padding < 480);
    const value = `span ${span}`;
    if (card.style.gridColumnEnd !== value) card.style.gridColumnEnd = value;
  }

  function clearPlayer() {
    if (!activeVideo) return;
    forgetPlayback(win);
    activeVideo.layoutObserver.disconnect();
    activeVideo.releasePlayback?.();
    activeVideo.floating.dispose();
    activeVideo.exitViewport(false);
    activeVideo.media.replaceChildren();
    activeVideo.card.style.gridColumnEnd = '';
    activeVideo.card._renderKey = null;
    activeVideo = null;
  }

  function stopVideo() {
    clearPlayer();
    render();
  }

  const onKeydown = event => {
    if (event.key === 'Escape' && activeVideo?.media.classList.contains('viewport-player')) {
      event.stopImmediatePropagation();
      activeVideo.exitViewport(true);
    }
  };
  const onFullscreenChange = () => activeVideo?.updateFullscreen();
  doc.addEventListener('keydown', onKeydown, true);
  doc.addEventListener('fullscreenchange', onFullscreenChange);

  function playVideo(source, media, card) {
    const id = youtubeVideoId(source.url);
    if (!id) return;
    clearPlayer();
    const screen = element('div', 'video-screen');
    const toolbar = element('div', 'player-toolbar');
    const original = externalButton(source, 'player-handoff');
    original.textContent = 'YouTube ↗';
    const stop = element('button', 'player-stop', '×');
    stop.setAttribute('aria-label', `Stop ${source.title}`);
    stop.title = 'Stop video'; stop.addEventListener('click', stopVideo);
    const fullscreen = element('button', 'player-fullscreen', '⛶');
    const handle = element('button', 'player-move', source.title || 'Video'); handle.type = 'button'; handle.hidden = true; handle.title = 'Move video'; handle.setAttribute('aria-label', 'Move video (arrow keys also work)');
    const resize = element('button', 'player-resize', '◢'); resize.type = 'button'; resize.hidden = true; resize.title = 'Resize video'; resize.setAttribute('aria-label', 'Resize video (arrow keys also work)');
    const floating = createFloatingPlayer({card, handle, resize});
    let placeholder, previousScroll;
    function updateFullscreen() {
      const expanded = !!placeholder || doc.fullscreenElement === media;
      fullscreen.setAttribute('aria-label', expanded ? 'Exit fullscreen' : `Fullscreen ${source.title}`);
      fullscreen.title = expanded ? 'Exit fullscreen' : 'Fullscreen';
      fullscreen.textContent = placeholder ? 'Done' : '⛶';
    }
    function exitViewport(restoreFocus) {
      if (!placeholder) return;
      if (media.hasAttribute('popover')) {
        media.hidePopover();
        media.removeAttribute('popover');
      }
      media.classList.remove('viewport-player');
      doc.documentElement.classList.remove('video-expanded');
      placeholder.remove();
      placeholder = null;
      updateFullscreen();
      (libraryScroller() || win).scrollTo(previousScroll.x, previousScroll.y);
      if (restoreFocus) fullscreen.focus({preventScroll: true});
    }
    function enterViewport() {
      const list = libraryScroller();
      previousScroll = {x: list?.scrollLeft ?? win.scrollX, y: list?.scrollTop ?? win.scrollY};
      placeholder = element('div');
      placeholder.style.height = media.getBoundingClientRect().height + 'px';
      placeholder.style.marginBottom = win.getComputedStyle(media).marginBottom;
      media.before(placeholder);
      media.classList.add('viewport-player');
      doc.documentElement.classList.add('video-expanded');
      // Promote the existing iframe to the top layer without restarting playback.
      if (typeof media.showPopover === 'function') {
        media.setAttribute('popover', 'manual');
        try { media.showPopover(); } catch { media.removeAttribute('popover'); }
      }
      updateFullscreen();
      fullscreen.focus({preventScroll: true});
    }
    updateFullscreen();
    fullscreen.addEventListener('click', async () => {
      if (placeholder) return exitViewport(true);
      if (doc.fullscreenElement === media) return doc.exitFullscreen();
      if (doc.fullscreenEnabled && typeof media.requestFullscreen === 'function') {
        try { await media.requestFullscreen(); return; } catch {}
      }
      if (activeVideo?.media === media && !placeholder) enterViewport();
    });
    media.classList.add('playing');
    toolbar.append(handle, original, resize, fullscreen, stop);
    media.replaceChildren(toolbar, screen);
    const sizePlayer = () => fitVideoCard(card);
    const layoutObserver = new ResizeObserverCtor(sizePlayer);
    // Row spans change the grid height in another observer. The player
    // only needs the available width, which the main column already tracks.
    layoutObserver.observe(cards.parentElement?.querySelector(':scope > .layout-width-probe') || cards);
    const previousTop = media.getBoundingClientRect().top;
    const playback = {id: source.id, media, card, floating, exitViewport, updateFullscreen, sizePlayer, layoutObserver};
    activeVideo = playback;
    render();
    if (activeVideo !== playback) return;
    const track = {id:source.id, videoId:id, start:videoStart(source.url)};
    const saved = takePlayback(win, 'single', [track]);
    playback.releasePlayback = mountYouTubePlayback({
      screen, original, element, videoId:id, title:source.title, start:track.start, document:doc, window:win,
      resumeAt:saved?.position, onStart:() => forgetPlayback(win),
      onSuspend:seconds => rememberPlayback(win, 'single', [track], track, seconds),
    });
    raf(() => {
      if (activeVideo?.media === media && !placeholder && !floating.floating) {
        (libraryScroller() || win).scrollBy(0, media.getBoundingClientRect().top - previousTop);
      }
    });
  }

  function dispose() {
    clearPlayer();
    doc.removeEventListener('keydown', onKeydown, true);
    doc.removeEventListener('fullscreenchange', onFullscreenChange);
  }

  return {
    get activeVideo() { return activeVideo; },
    fitVideoCard,
    clearPlayer,
    stopVideo,
    playVideo,
    dispose,
  };
}
