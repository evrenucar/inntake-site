// One interrupted player in this tab. The catalog is always the authority for
// which tracks exist and what to show. Never store titles, notes or URLs.
const key = 'inntake:interrupted-playback:v1';
const maxAge = 24 * 60 * 60 * 1000;
const validPosition = value => Number.isInteger(value) && value >= 0 && value <= 2147483647;

function storage(win) {
  try {
    if (win?.inntakeViewerCapabilities?.readOnly !== true) return win?.sessionStorage;
  } catch { /* Browser storage is optional. */ }
}

export function forgetPlayback(win) {
  try { storage(win)?.removeItem(key); } catch { /* Keep in-memory playback available. */ }
}

export function rememberPlayback(win, scope, tracks, current, position) {
  const store = storage(win);
  if (!store || !current || !validPosition(position)) return;
  const rows = tracks.map(({id, videoId, start, included = true, failed = false}) =>
    [id, videoId, start, included, failed]);
  try {
    store.setItem(key,JSON.stringify({scope, at:Date.now(), position, current:current.id, rows}));
  } catch { forgetPlayback(win); }
}

// Reopening a player is a user action. A changed filter, removed video, edited
// start time or different collection invalidates the interrupted queue.
export function takePlayback(win, scope, candidates) {
  const store = storage(win);
  if (!store) return null;
  try {
    const raw = store.getItem(key);
    if (!raw) return null;
    store.removeItem(key);
    const saved = JSON.parse(raw);
    const age = Date.now() - saved.at;
    if (saved.scope !== scope || !Number.isFinite(age) || age < 0 || age > maxAge ||
        !validPosition(saved.position) || !Array.isArray(saved.rows) || saved.rows.length !== candidates.length) return null;
    const available = new Map(candidates.map(track => [track.id,track]));
    const tracks = [];
    let current;
    for (const [id, videoId, start, included, failed] of saved.rows) {
      const match = available.get(id);
      if (!match || match.videoId !== videoId || match.start !== start ||
          typeof included !== 'boolean' || typeof failed !== 'boolean') return null;
      available.delete(id);
      const track = {...match, included, failed};
      if (saved.current === id && included && !failed) current = track;
      tracks.push(track);
    }
    return current ? {tracks, current, position:saved.position} : null;
  } catch { return null; }
}
