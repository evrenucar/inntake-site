// Distances are finger travel in CSS pixels. Take a snapshot at touchstart so
// changes in toolbar height or preferences cannot move a target mid-gesture.
export const pullDefaults = Object.freeze({
  refresh: 64, resistance: 98, band: 54, menuTravel: 84,
  follow: 140, flick: 1450, returnMs: 410, bounce: 11,
});
export const pullSettings = {...pullDefaults};
export const pullSlop = 6;

export function pullProfile(landscape = false, settings = pullSettings) {
  const drawerStart = settings.refresh + settings.band;
  const menuAt = drawerStart + Math.round(settings.menuTravel * (landscape ? .52 : 1));
  return {...settings, drawerStart, menuAt};
}

// Integrate a changing slope rather than jumping between offsets. Movement
// gets harder near refresh, stays firm for a little longer, then loosens as
// the actual drawer takes the place of the space above the list.
export function pullPosition(distance, profile, height) {
  const {refresh, resistance, drawerStart, follow} = profile;
  const x = Math.max(0, Math.min(distance, refresh) - pullSlop);
  const grip = resistance / 100;
  const firm = .9 * (1 - grip);
  const initial = .9 * x * (1 - .5 * grip * x / (refresh - pullSlop));
  const extra = Math.max(0, Math.min(distance, drawerStart) - refresh);
  const past = Math.max(0, distance - drawerStart);
  const ramp = 36;
  const gain = past < ramp ? past * past / (2 * ramp) : past - ramp / 2;
  const travel = initial + firm * (extra + past) + (follow / 100 - firm) * gain;
  const fraction = Math.min(1, past / 60);
  const reveal = fraction * fraction * (3 - 2 * fraction);
  const drawer = Math.min(height, travel * reveal);
  return {drawer, gap: travel * (1 - reveal)};
}

// Estimate the final stroke, including time spent waiting before release.
// A fast early movement followed by a pause or reversal is not a flick.
export function trackPull(samples, distance, time) {
  if (!Number.isFinite(time)) return;
  const last = samples.at(-1);
  if (last && (time < last.time || distance < last.distance - 3)) samples.length = 0;
  samples.push({distance, time});
  while (samples.length > 1 && samples[0].time < time - 100) samples.shift();
}

export function pullSpeed(samples, time) {
  if (!Number.isFinite(time) || samples.length < 2) return 0;
  const last = samples.at(-1);
  if (time < last.time || time - last.time > 70) return 0;
  const first = samples.find(sample => sample.time >= time - 100);
  if (!first || time - first.time < 12) return 0;
  return Math.max(0, (last.distance - first.distance) * 1000 / (time - first.time));
}

export function pullAction(distance, profile, previous, busy, speed = 0) {
  // Slight movement while lifting should not turn a menu pull into a sync.
  const menuAt = profile.menuAt - (previous === 'menu' ? 16 : 0);
  const flick = profile.flick > 0 && distance >= Math.max(46, profile.refresh * .75) && speed >= profile.flick;
  if (distance >= menuAt || flick) return 'menu';
  return !busy && distance >= profile.refresh ? 'refresh' : '';
}

// The list springs a little past rest, then settles with zero final velocity.
export function returnOffset(progress, bounce) {
  if (progress >= 1) return 0;
  const amount = bounce / 100;
  if (progress < .54) return (1 + amount) * (1 - progress / .54) ** 2 - amount;
  const t = (progress - .54) / .46;
  return -amount * (1 - t * t * (3 - 2 * t));
}
