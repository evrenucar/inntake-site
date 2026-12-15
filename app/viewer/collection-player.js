import {fitVideoThumbnail} from '../items/entry-images.js';
import {youtubeVideoId} from '../links/link-metadata.js';
import {mountYouTubePlayback, timeLabel, videoStart} from './viewer-player.js';
import {forgetPlayback, rememberPlayback, takePlayback} from './playback-session.js';

// A queue is a snapshot of the visible collection in its current sort order.
// Copies keep moves, errors and exclusions out of both the catalog and sync.
export function collectionVideos(sources, itemData) {
  const videos = [];
  for (const source of sources) {
    const videoId = youtubeVideoId(source.url);
    if (!videoId) continue;
    const item = itemData(source);
    if (!item.archived && !item.trashed) videos.push({source, videoId});
  }
  return videos;
}

export function createPlaybackQueue(videos, saved = null) {
  const tracks = saved?.tracks ?? videos.map(video => ({...video, included:true, failed:false}));
  let current = saved?.current ?? tracks[0] ?? null;

  function adjacent(direction) {
    if (direction !== 1 && direction !== -1) return null;
    let index = current ? tracks.indexOf(current) : direction === 1 ? -1 : tracks.length;
    for (index += direction; index >= 0 && index < tracks.length; index += direction) {
      if (tracks[index].included && !tracks[index].failed) return tracks[index];
    }
    return null;
  }

  return {
    tracks,
    get current() { return current; },
    adjacent,
    advance(failed = false) {
      if (!current) return;
      current.failed = failed;
      current = adjacent(1);
    },
    select(track) {
      if (!tracks.includes(track)) return;
      track.included = true;
      track.failed = false;
      current = track;
    },
    include(track, enabled) {
      if (!tracks.includes(track)) return;
      track.included = enabled;
      if (track === current && !enabled) current = adjacent(1);
    },
    move(track, to) {
      const from = tracks.indexOf(track);
      if (from < 0 || !Number.isInteger(to) || to < 0 || to >= tracks.length || from === to) return false;
      tracks.splice(from, 1);
      tracks.splice(to, 0, track);
      return true;
    },
    shuffleUpNext(random = Math.random) {
      if (!current) return false;
      const positions = [];
      for (let index = tracks.indexOf(current) + 1; index < tracks.length; index++) {
        if (tracks[index].included && !tracks[index].failed) positions.push(index);
      }
      if (positions.length < 2) return false;
      // Fisher-Yates over playable positions leaves history, current track,
      // exclusions and failed rows exactly where they were.
      for (let index = positions.length - 1; index > 0; index--) {
        const other = Math.floor(random() * (index + 1));
        const left = positions[index], right = positions[other];
        [tracks[left], tracks[right]] = [tracks[right], tracks[left]];
      }
      return true;
    },
    replay() {
      for (const track of tracks) track.failed = false;
      current = tracks.find(track => track.included) || null;
    },
    includeAll() {
      for (const track of tracks) track.included = true;
    },
  };
}

export function createCollectionPlayer({
  button, dialog, element, videoPlayer, getPreview, setSavedImage, lazyPreviewObserver,
  document:doc = document, window:win = window,
}) {
  const get = selector => dialog.querySelector(selector);
  const screen = get('#queue-screen'), list = get('#queue-list');
  const previous = get('#queue-previous'), next = get('#queue-next'), includeAll = get('#queue-include-all');
  const shuffle = get('#queue-shuffle');
  const notice = get('#queue-notice'), original = get('#queue-original');
  const rows = new Map();
  let collection = '', scope, candidates = [], queue, unsubscribe, pendingAdvance, dragged, dropTarget, suspendedAt;

  function announce(text = '') {
    notice.textContent = text;
    notice.hidden = !text;
  }

  function clearFrame() {
    unsubscribe?.();
    unsubscribe = null;
    pendingAdvance = null;
    if (suspendedAt != null) forgetPlayback(win);
    suspendedAt = null;
    screen.replaceChildren();
  }

  function reset() {
    clearFrame();
    for (const img of list.querySelectorAll('img')) lazyPreviewObserver?.unobserve(img);
    list.replaceChildren();
    rows.clear();
    queue = dragged = dropTarget = null;
    announce();
  }

  function close() {
    if (dialog.open) dialog.close();
    reset();
  }

  function update(name, videos, collectionId) {
    if (queue) {
      // Ignore background metadata updates and additions during playback.
      // A removed entry, changed URL or collection change invalidates the snapshot.
      const urls = new Map(videos.map(({source}) => [source.id, source.url]));
      if (name !== collection || queue.tracks.some(track => urls.get(track.id) !== track.url)) close();
    }
    collection = name;
    scope = 'queue:' + (collectionId || '');
    const countChanged = candidates.length !== videos.length;
    candidates = videos;
    if (!countChanged) return;
    button.hidden = videos.length === 0;
    button.querySelector('span').textContent = String(videos.length);
    button.title = 'Play ' + videos.length + (videos.length === 1 ? ' visible video' : ' visible videos') + ' in order';
  }

  function showCurrentRow() {
    const row = rows.get(queue.current)?.row;
    if (!row) return;
    const item = row.getBoundingClientRect(), box = list.getBoundingClientRect();
    if (item.top < box.top) list.scrollTop += item.top - box.top;
    else if (item.bottom > box.bottom) list.scrollTop += item.bottom - box.bottom;
  }

  function refresh() {
    const {tracks, current} = queue;
    if (suspendedAt != null) rememberPlayback(win, scope, tracks, current, suspendedAt);
    const included = tracks.filter(track => track.included);
    const upNext = current && queue.adjacent(1);
    const selected = included.length;
    includeAll.hidden = selected === tracks.length;
    get('#queue-count').textContent = selected + ' of ' + tracks.length + ' included';
    get('#queue-position').textContent = current
      ? 'Video ' + (included.indexOf(current) + 1) + ' of ' + selected
      : selected ? 'End of queue' : 'Queue paused';
    get('#queue-title').textContent = current?.title || (selected ? 'No more videos' : 'No videos selected');
    original.hidden = !current;
    shuffle.disabled = !current || tracks.slice(tracks.indexOf(current) + 1)
      .filter(track => track.included && !track.failed).length < 2;
    previous.disabled = !queue.adjacent(-1);
    next.disabled = !upNext;
    for (const [index, track] of tracks.entries()) {
      const {row, up, down, check, status, number, jump} = rows.get(track);
      const active = track === current;
      if (active) row.setAttribute('aria-current', 'true');
      else row.removeAttribute('aria-current');
      row.classList.toggle('excluded', !track.included);
      check.checked = track.included;
      number.textContent = (index + 1) + '. ';
      up.disabled = index === 0;
      down.disabled = index === tracks.length - 1;
      jump.disabled = !track.included;
      const label = !track.included ? 'Excluded' : track.failed ? 'Unavailable · Retry' :
        active ? (suspendedAt != null ? 'Paused' : 'Now playing') : track === upNext ? 'Up next' : '';
      const offset = track.start ? 'From ' + timeLabel(track.start) : '';
      status.textContent = [label, offset].filter(Boolean).join(' · ');
      status.hidden = !status.textContent;
    }
    if (!current) {
      const replay = element('button', 'queue-replay', selected ? 'Play again' : 'Include all and play');
      replay.type = 'button';
      replay.addEventListener('click', () => {
        if (!selected) queue.includeAll();
        queue.replay();
        play();
      });
      screen.replaceChildren(replay);
    }
  }

  function advance(failed = false) {
    if (!queue?.current) return;
    if (doc.hidden) {
      pendingAdvance = () => advance(failed);
      return;
    }
    const last = queue.current;
    queue.advance(failed);
    play();
    if (failed) announce('YouTube could not play “' + last.title + '”. Select it in the queue to retry.');
  }

  function play(resumeAt) {
    clearFrame();
    announce();
    refresh();
    const track = queue.current;
    if (!track) return;
    showCurrentRow();
    unsubscribe = mountYouTubePlayback({
      screen, original, element, videoId:track.videoId, title:track.title, start:track.start, resumeAt, document:doc, window:win,
      onEnd: () => advance(),
      onError: code => {
        if (code === 153) announce('YouTube blocked embedded playback. Open on YouTube or choose another video.');
        else advance(true);
      },
      onBlocked: () => announce('Press Play in the video to continue.'),
      onTimeout: () => announce('No response from YouTube. Check your connection, select this video to retry or choose Next.'),
      onSuspend: seconds => { suspendedAt = seconds; refresh(); announce(); },
      onStart: () => {
        if (suspendedAt != null) { forgetPlayback(win); suspendedAt = null; refresh(); }
      },
      onPlaying: () => announce(),
    });
  }

  function move(track, index) {
    if (!queue.move(track, index)) return;
    const {row} = rows.get(track);
    list.insertBefore(row, rows.get(queue.tracks[index + 1])?.row || null);
    refresh();
    row.scrollIntoView({block:'nearest'});
    announce('Moved “' + track.title + '” to position ' + (index + 1) + '.');
  }

  function moveButton(track, direction) {
    const label = direction < 0 ? 'up' : 'down';
    const control = element('button', 'queue-move queue-' + label);
    control.type = 'button';
    control.title = 'Move ' + label;
    control.setAttribute('aria-label', 'Move ' + track.title + ' ' + label);
    control.addEventListener('click', () => {
      move(track, queue.tracks.indexOf(track) + direction);
      const {up, down} = rows.get(track);
      (control.disabled ? direction < 0 ? down : up : control).focus({preventScroll:true});
    });
    return control;
  }

  function dropHint(target) {
    dropTarget?.row.classList.remove('drop-before', 'drop-after');
    dropTarget = target;
    if (target) {
      const after = queue.tracks.indexOf(dragged) < queue.tracks.indexOf(target.track);
      target.row.classList.add(after ? 'drop-after' : 'drop-before');
    }
  }

  function buildRow(track) {
    const row = element('li', 'queue-row');
    const order = element('div', 'queue-order');
    const up = moveButton(track, -1), down = moveButton(track, 1);
    order.append(up, down);
    const jump = element('button', 'queue-jump');
    jump.type = 'button';
    jump.setAttribute('aria-label', 'Play ' + track.title);
    const poster = element('span', 'queue-thumbnail');
    if (track.path) {
      const image = element('img');
      image.alt = '';
      image.draggable = false;
      if (track.provider) image.addEventListener('load', () => fitVideoThumbnail(image));
      image.addEventListener('error', () => image.remove(), {once:true});
      // Queue posters only use the attachment the viewer already owns.
      setSavedImage(image, track.path);
      poster.append(image);
    }
    const label = element('span', 'queue-label');
    const heading = element('span', 'queue-name'), number = element('span');
    const status = element('small');
    heading.append(number, track.title);
    label.append(heading, status);
    jump.append(poster, label);
    jump.addEventListener('click', () => { queue.select(track); play(); });
    const toggle = element('label', 'queue-include');
    const check = element('input');
    check.type = 'checkbox';
    check.setAttribute('aria-label', 'Include ' + track.title);
    check.addEventListener('change', () => {
      const playing = queue.current;
      queue.include(track, check.checked);
      if (queue.current !== playing) play();
      else refresh();
    });
    toggle.append(check);
    row.append(order, jump, toggle);
    const controls = {row, track, up, down, check, status, number, jump};
    rows.set(track, controls);
    row.draggable = true;
    row.addEventListener('dragstart', event => {
      dragged = track;
      event.dataTransfer.effectAllowed = 'move';
      event.dataTransfer.setData('text/plain', String(queue.tracks.indexOf(track) + 1));
    });
    row.addEventListener('dragover', event => {
      if (!dragged || dragged === track) return;
      event.preventDefault();
      event.dataTransfer.dropEffect = 'move';
      if (dropTarget !== controls) dropHint(controls);
    });
    row.addEventListener('drop', event => {
      if (!dragged) return;
      event.preventDefault();
      event.stopPropagation();
      move(dragged, queue.tracks.indexOf(track));
    });
    row.addEventListener('dragend', () => { dropHint(null); dragged = null; });
    return row;
  }

  function open() {
    if (!candidates.length || dialog.open) return;
    if (videoPlayer.activeVideo) videoPlayer.stopVideo();
    const videos = candidates.map(({source, videoId}) => ({
      ...getPreview(source), id:source.id, videoId, url:source.url, start:videoStart(source.url),
    }));
    const saved = takePlayback(win, scope, videos);
    queue = createPlaybackQueue(videos,saved);
    get('#queue-collection').textContent = collection;
    const fragment = doc.createDocumentFragment();
    for (const track of queue.tracks) fragment.append(buildRow(track));
    list.replaceChildren(fragment);
    list.scrollTop = 0;
    dialog.showModal();
    play(saved?.position);
  }

  const handlers = new AbortController();
  const listen = (target, type, fn) => target.addEventListener(type, fn, {signal:handlers.signal});
  listen(button, 'click', open);
  listen(get('#queue-close'), 'click', close);
  listen(dialog, 'close', () => { if (!dialog.open) reset(); });
  listen(dialog, 'cancel', event => { event.preventDefault(); close(); });
  listen(previous, 'click', () => { queue.select(queue.adjacent(-1)); play(); });
  listen(next, 'click', () => advance());
  listen(shuffle, 'click', () => {
    if (!queue?.shuffleUpNext()) return;
    const scrollTop = list.scrollTop;
    list.replaceChildren(...queue.tracks.map(track => rows.get(track).row));
    list.scrollTop = scrollTop;
    refresh();
    announce('Shuffled upcoming videos. The current video stays in place.');
  });
  listen(includeAll, 'click', () => {
    queue.includeAll();
    refresh();
  });
  listen(doc, 'visibilitychange', () => { if (!doc.hidden) pendingAdvance?.(); });

  return {update, dispose() { handlers.abort(); close(); }};
}
