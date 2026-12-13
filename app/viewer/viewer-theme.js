export const palettes = {
  moss: ['#141b18', '#202723', '#b9cfaa', '#345540', '#656038', '#33474c'],
  ocean: ['#131b22', '#1e2831', '#a4ccd6', '#285e72', '#354c78', '#33574e'],
  ember: ['#211917', '#2c2320', '#e0b18f', '#79442c', '#685326', '#593e55'],
  violet: ['#1a1723', '#27222e', '#c4b2e2', '#5c3d7b', '#354c73', '#68424f'],
  graphite: ['#191b1c', '#242728', '#c1c9cc', '#41484d', '#444b43', '#4a4149']
};

// Palette slots are background, card, accent, then three ambient colours.
export const libraryStyles = {
  original: {label: 'Original'},
  pixel: {label: 'Pixel inntake', palette: ['#241a16', '#33261f', '#f6cd8b', '#7c5433', '#5e462d', '#44372d']},
  minimal: {label: 'Minimal', palette: ['#111214', '#181a1e', '#d4dbe3', '#38414d', '#2e3640', '#28313a']},
  pasteinn: {label: 'Party Pixel', palette: ['#15201b', '#202c23', '#eba46e', '#3b5a42', '#595130', '#2d473d']},
  apple: {label: 'Apple UI', palette: ['#161618', '#222225', '#0a84ff', '#1b4f8c', '#2c3f66', '#1f4d57']}
};

export const styleKey = 'inntake-library-style';

const soupBayer = [0, 8, 2, 10, 12, 4, 14, 6, 3, 11, 1, 9, 15, 7, 13, 5];

export function hexRgb(hex, fallback) {
  if (typeof hex !== 'string' || !/^#[0-9a-f]{6}$/i.test(hex.trim())) return fallback;
  const h = hex.trim();
  return [parseInt(h.slice(1, 3), 16), parseInt(h.slice(3, 5), 16), parseInt(h.slice(5, 7), 16)];
}

export function paintPixelLight(canvas, colors, time, accentHex = '#f6cd8b') {
  const ctx = canvas.getContext('2d');
  const w = canvas.width, h = canvas.height;
  if (w < 1 || h < 1) return;
  ctx.clearRect(0, 0, w, h);
  const glowCols = [
    hexRgb(colors[0], [160, 118, 72]),
    hexRgb(colors[1], [136, 108, 68]),
    hexRgb(colors[2], [116, 94, 72]),
  ];
  const ac = hexRgb(accentHex, [246, 205, 139]);
  const rgbCss = (c, a) => `rgba(${c[0]},${c[1]},${c[2]},${a.toFixed(3)})`;
  const mix = (a, b, f) => [Math.round(a[0] + (b[0] - a[0]) * f), Math.round(a[1] + (b[1] - a[1]) * f), Math.round(a[2] + (b[2] - a[2]) * f)];
  const sunWarm = mix([255, 234, 180], ac, .36);
  const t = time / 3;
  const drift = Math.sin(t * .16) * .038 + Math.sin(t * .07) * .018;
  const baseLean = .29 + Math.sin(t * .12) * .052;
  const rays = [
    {pos: .05, spread: .048, flare: .08, lean: -.02, strength: .85, col: 0, warm: .040},
    {pos: .17, spread: .105, flare: .13, lean:  .01, strength: 1.05, col: 1, warm: .052},
    {pos: .33, spread: .034, flare: .06, lean:  .03, strength: .75, col: 2, warm: .036},
    {pos: .52, spread: .082, flare: .11, lean: -.01, strength: .92, col: 0, warm: .046},
    {pos: .67, spread: .030, flare: .05, lean:  .02, strength: .70, col: 1, warm: .032},
    {pos: .81, spread: .064, flare: .09, lean: -.02, strength: .80, col: 2, warm: .038},
  ];
  for (let i = 0; i < rays.length; i++) {
    const ray = rays[i];
    const beamCol = mix(glowCols[ray.col], sunWarm, .44);
    const shimmer = .88 + .12 * Math.sin(t * (.35 + i * .09) + i * 1.7);
    const x = w * (ray.pos + drift * (.75 + (i % 3) * .2));
    const spread = w * ray.spread;
    const lean = baseLean + ray.lean;
    for (let band = 0; band < 5; band++) {
      const half = spread * (1 - band * .18);
      ctx.fillStyle = rgbCss(beamCol, (.022 + band * .009) * ray.strength * shimmer);
      ctx.beginPath();
      ctx.moveTo(Math.round(x - half), 0);
      ctx.lineTo(Math.round(x + half), 0);
      ctx.lineTo(Math.round(x + (lean + ray.flare) * w + half * 1.35), h);
      ctx.lineTo(Math.round(x + lean * w - half * 1.35), h);
      ctx.fill();
    }
    const foot = x + lean * w;
    ctx.fillStyle = rgbCss(sunWarm, ray.warm * shimmer);
    ctx.beginPath();
    ctx.moveTo(Math.round(x - spread * .22), 0);
    ctx.lineTo(Math.round(x + spread * .16), 0);
    ctx.lineTo(Math.round(foot + spread * .36), h);
    ctx.lineTo(Math.round(foot - spread * .18), h);
    ctx.fill();
  }
  for (let i = 0; i < 28; i++) {
    const ray = rays[i % rays.length];
    const isFirefly = i % 4 === 0;
    const speed = isFirefly ? .012 + (i % 5) * .003 : .005 + (i % 4) * .002;
    const progress = (i * .381966 + t * speed) % 1;
    const y = isFirefly ? (1 - progress) : progress;
    const lean = baseLean + ray.lean;
    const beamBase = w * (ray.pos + drift) + y * lean * w;
    const sway = Math.sin(t * (isFirefly ? .85 : .42) + i * 2.3) * (isFirefly ? w * .085 : w * .045)
      + Math.cos(t * .37 + i * 5.1) * (isFirefly ? w * .038 : w * .02);
    const fx = Math.floor(beamBase + sway + ((i * 37) % 19 - 9) * (w / 140));
    const fy = Math.floor(y * h + Math.sin(t * 1.4 + i * 3.1) * (isFirefly ? 2.0 : .7));
    if (fx < 0 || fx >= w || fy < 0 || fy >= h) continue;
    const pulse = isFirefly
      ? .34 + .60 * (.5 + .5 * Math.sin(t * (1.7 + (i % 3) * .45) + i * 1.9))
      : .20 + .28 * (.5 + .5 * Math.sin(t * .9 + i * 2.7));
    const col = isFirefly ? sunWarm : (i % 3 === 1 ? ac : mix(glowCols[ray.col], sunWarm, .55));
    if (isFirefly && pulse > .52) {
      const halo = (pulse - .42) * .40;
      ctx.fillStyle = rgbCss(col, halo);
      ctx.fillRect(fx - 1, fy, 3, 1);
      ctx.fillRect(fx, fy - 1, 1, 3);
    }
    ctx.fillStyle = rgbCss(col, pulse);
    ctx.fillRect(fx, fy, 1, 1);
  }
}

export function paintInnLight(canvas, colors, time, bgHex = '#15201b', accentHex = '#eba46e') {
  const ctx = canvas.getContext('2d');
  const w = canvas.width, h = canvas.height;
  if (w < 1 || h < 1) return;
  const img = ctx.createImageData(w, h), data = img.data;
  const bg = hexRgb(bgHex, [21, 32, 27]);
  const c0 = hexRgb(colors[0], [59, 90, 66]);
  const c1 = hexRgb(colors[1], [89, 81, 48]);
  const c2 = hexRgb(colors[2], [45, 71, 61]);
  const ac = hexRgb(accentHex, [235, 164, 110]);
  const mix = (a, b, f) => [Math.round(a[0] + (b[0] - a[0]) * f), Math.round(a[1] + (b[1] - a[1]) * f), Math.round(a[2] + (b[2] - a[2]) * f)];
  const tame = (rgb, baseWeight) => {
    const lum = (rgb[0] * .299 + rgb[1] * .587 + rgb[2] * .114) / 255;
    const scale = lum > .36 ? Math.max(.42, 1 - (lum - .36) * 1.15) : 1;
    return mix(bg, rgb, Math.min(.62, baseWeight * scale));
  };
  const deep = mix(bg, [10, 14, 12], .22);
  const ramp = [
    deep,
    bg,
    tame(c2, .34),
    tame(c0, .44),
    tame(c2, .54),
    tame(c1, .50),
    mix(tame(c1, .42), tame(ac, .34), .48),
    tame(ac, .36),
  ];
  const t = time * .104;
  const ax1 = .24 + Math.sin(t * .71) * .24, ay1 = .30 + Math.cos(t * .53) * .25;
  const ax2 = .76 + Math.cos(t * .61) * .22, ay2 = .68 + Math.sin(t * .47) * .23;
  const ax3 = .50 + Math.sin(t * .39 + 1.4) * .30, ay3 = .48 + Math.cos(t * .67 + .8) * .28;
  const ax4 = .35 + Math.cos(t * .83 + 2.3) * .26, ay4 = .72 + Math.sin(t * .59 + 1.1) * .22;
  const levels = ramp.length - 1;
  let ptr = 0;
  for (let y = 0; y < h; y++) {
    const ny = y / h, rowOff = (y & 3) << 2;
    for (let x = 0; x < w; x++) {
      const nx = x / w;
      const wx = nx + Math.sin(ny * 4.4 + t * .95) * .12 + Math.cos((nx + ny) * 3.3 - t * .65) * .08;
      const wy = ny + Math.cos(nx * 4.1 - t * .85) * .12 + Math.sin((nx - ny) * 3.5 + t * .75) * .08;
      const d1 = (wx - ax1) ** 2 + (wy - ay1) ** 2 + .048;
      const d2 = (wx - ax2) ** 2 + (wy - ay2) ** 2 + .052;
      const d3 = (wx - ax3) ** 2 + (wy - ay3) ** 2 + .056;
      const d4 = (wx - ax4) ** 2 + (wy - ay4) ** 2 + .062;
      const blobs = .054 / d1 + .048 / d2 + .044 / d3 + .038 / d4;
      const filament = .5 + .25 * Math.sin(wx * 6.2 + Math.cos(wy * 4.8 - t * .9) + t * 1.15)
        + .18 * Math.cos((wx * 4.9 - wy * 5.4) + t * 1.3);
      const v = Math.max(0, Math.min(1, blobs * .42 + filament * .50 - .14));
      const dither = (soupBayer[rowOff + (x & 3)] / 16 - .5) * .14;
      const idx = Math.max(0, Math.min(levels, Math.round((v + dither) * levels)));
      const rgb = ramp[idx];
      data[ptr++] = rgb[0]; data[ptr++] = rgb[1]; data[ptr++] = rgb[2]; data[ptr++] = 255;
    }
  }
  ctx.putImageData(img, 0, 0);
  const spAc = tame(ac, .62), spC0 = tame(c0, .62);
  for (let i = 0; i < 24; i++) {
    const sx = Math.floor(((Math.sin(i * 12.7 + t * (.24 + (i % 4) * .08)) * .5 + .5) * w));
    const sy = Math.floor((((i * .618 + (1 - ((t * (.045 + (i % 3) * .02)) % 1))) % 1) * h));
    const pulse = .28 + .26 * Math.sin(t * 2.2 + i * 1.7);
    const sp = i % 3 === 0 ? spAc : spC0;
    ctx.fillStyle = `rgba(${sp[0]},${sp[1]},${sp[2]},${pulse.toFixed(2)})`;
    ctx.fillRect(sx, sy, 1, 1);
  }
}

export function glowSurface(base, color, amount) {
  return `color-mix(in srgb, ${base} ${100 - amount}%, ${color})`;
}

// Keep the chosen colour when it reads clearly; otherwise move toward the
// higher-contrast endpoint just far enough for small labels on this surface.
export function accentOn(hex, surface) {
  const rgb = value => [1, 3, 5].map(i => parseInt(value.slice(i, i + 2), 16));
  const luminance = values => values.reduce((sum, byte, i) => {
    const n = byte / 255;
    return sum + [0.2126, 0.7152, 0.0722][i] * (n <= 0.04045 ? n / 12.92 : ((n + 0.055) / 1.055) ** 2.4);
  }, 0);
  const bg = luminance(rgb(surface)), source = rgb(hex);
  const end = bg < 0.179 ? 255 : 0;
  for (let step = 0; step <= 20; step++) {
    const channels = source.map(byte => Math.round(byte + (end - byte) * step / 20));
    const fg = luminance(channels);
    if ((Math.max(fg, bg) + 0.05) / (Math.min(fg, bg) + 0.05) >= 4.5)
      return '#' + channels.map(byte => byte.toString(16).padStart(2, '0')).join('');
  }
  return end ? '#ffffff' : '#000000';
}

export function createThemeController({
  stylePicker,
  innLightCanvas,
  innLightPrevious,
  element,
  storage,
  collectionPath,
  getCollectionAppearance,
  getActiveCollection,
  scheduleTitleFit,
  document: doc = globalThis.document,
  window: win = globalThis.window,
} = {}) {
  let currentStyle = 'original';
  const cleanups = [];
  const listen = (target, type, fn, opts) => {
    if (!target) return;
    target.addEventListener(type, fn, opts);
    cleanups.push(() => target.removeEventListener(type, fn, opts));
  };

  if (stylePicker) {
    for (const [value, style] of Object.entries(libraryStyles)) {
      const choice = element('label', 'style-choice');
      const radio = element('input');
      radio.type = 'radio'; radio.name = 'library-style'; radio.value = value;
      const sample = element('span', 'style-sample');
      sample.dataset.sample = value;
      sample.setAttribute('aria-hidden', 'true');
      choice.append(radio, sample, element('span', '', style.label));
      stylePicker.append(choice);
    }
  }

  function selectLibraryStyle(value) {
    currentStyle = Object.hasOwn(libraryStyles, value) ? value : 'original';
    doc.documentElement.dataset.libraryStyle = currentStyle;
    const radio = stylePicker?.querySelector(`input[value="${currentStyle}"]`);
    if (radio) radio.checked = true;
    applyAppearance();
    scheduleTitleFit?.();
  }

  listen(stylePicker, 'change', event => {
    selectLibraryStyle(event.target.value);
    try { storage?.setItem(styleKey, currentStyle); } catch {}
  });
  listen(win, 'storage', event => {
    if (event.key === styleKey || event.key === null) selectLibraryStyle(event.newValue);
  });

  function appearanceFor(name) {
    const path = collectionPath(name);
    const appearances = getCollectionAppearance() || {};
    for (const ancestor of [...path].reverse()) {
      if (appearances[ancestor]) return {...appearances[ancestor], seed: ancestor};
    }
    return {theme: name ? 'auto' : 'moss', motion: true, motionOverride: true, seed: path[0] || ''};
  }

  function paletteFor(name, appearance = appearanceFor(name)) {
    const index = [...(appearance.seed || name)].reduce((value, char) => ((value * 31 + char.codePointAt(0)) >>> 0), 0) % 4;
    const palette = [...(palettes[appearance.theme === 'auto' ? ['moss', 'ocean', 'ember', 'violet'][index] : appearance.theme] || palettes.moss)];
    const style = libraryStyles[currentStyle];
    if (style?.palette) {
      for (let i = 0; i < palette.length; i++) {
        const base = style.palette[i];
        if (!name) { palette[i] = base; continue; }
        if (i === 3) continue; // Keep collection colour consistent across library styles.
        const weight = i < 2 ? .18 : .40;
        palette[i] = '#' + [1, 3, 5].map(start => {
          const channel = hex => parseInt(hex.slice(start, start + 2), 16);
          return Math.round(channel(base) * (1 - weight) + channel(palette[i]) * weight).toString(16).padStart(2, '0');
        }).join('');
      }
    }
    if (appearance.colors) palette.splice(3, 3, ...appearance.colors);
    return palette;
  }

  const innLightScratch = doc.createElement('canvas');
  const motionPreference = win.matchMedia('(prefers-reduced-motion: reduce)');
  let innLightTimer, innLightKey = '';
  let innLightFade, innLightColors = '', innLightActive = false;

  function snapshotInnLight() {
    // Capture the current blend once when retargeted, including an interrupted
    // fade. The browser animates opacity; no extra draw loop is introduced.
    innLightScratch.width = innLightCanvas.width; innLightScratch.height = innLightCanvas.height;
    const ctx = innLightScratch.getContext('2d');
    ctx.globalAlpha = Number(win.getComputedStyle(innLightCanvas).opacity); ctx.drawImage(innLightCanvas, 0, 0);
    ctx.globalAlpha = Number(win.getComputedStyle(innLightPrevious).opacity); ctx.drawImage(innLightPrevious, 0, 0);
    innLightFade?.forEach(animation => animation.cancel()); innLightFade = null;
    innLightPrevious.width = innLightScratch.width; innLightPrevious.height = innLightScratch.height;
    innLightPrevious.getContext('2d').drawImage(innLightScratch, 0, 0);
  }

  function fadeInnLight() {
    const frames = [
      innLightCanvas.animate([{opacity: 0}, {opacity: 1}], {duration: 180, easing: 'ease-out'}),
      innLightPrevious.animate([{opacity: 1}, {opacity: 0}], {duration: 180, easing: 'ease-out'}),
    ];
    innLightFade = frames;
    frames[0].finished.then(() => {
      if (innLightFade === frames) {
        frames.forEach(animation => animation.cancel());
        innLightFade = null;
        innLightPrevious.width = innLightScratch.width = 1;
        innLightPrevious.height = innLightScratch.height = 1;
      }
    }).catch(() => {});
  }

  function updateInnLight() {
    const mode = (currentStyle === 'pixel' || currentStyle === 'pasteinn') ? currentStyle : '';
    const active = Boolean(mode) && !doc.hidden;
    const root = doc.documentElement.style;
    const colors = ['--glow-a', '--glow-b', '--glow-c'].map(key => root.getPropertyValue(key));
    const bgHex = root.getPropertyValue('--background');
    const accentHex = root.getPropertyValue('--accent');
    const moving = !doc.body.classList.contains('still-background') &&
      (!motionPreference.matches || doc.body.classList.contains('motion-explicit'));
    const width = mode === 'pixel'
      ? Math.max(140, Math.min(280, Math.round(win.innerWidth / 5)))
      : Math.max(112, Math.min(240, Math.round(win.innerWidth / 6)));
    const height = Math.max(48, Math.round(win.innerHeight * width / Math.max(win.innerWidth, 1)));
    const key = JSON.stringify([mode, active, moving, colors, bgHex, accentHex, width, height]);
    if (key === innLightKey) return;
    const nextColors = JSON.stringify([mode, colors, bgHex, accentHex]);
    const fade = active && innLightActive && innLightPrevious && nextColors !== innLightColors &&
      width === innLightCanvas.width && height === innLightCanvas.height && typeof innLightCanvas.animate === 'function';
    if (fade) snapshotInnLight();
    else {
      innLightFade?.forEach(animation => animation.cancel());
      innLightFade = null;
      if (innLightPrevious) innLightPrevious.width = innLightPrevious.height = 1;
      innLightScratch.width = innLightScratch.height = 1;
    }
    innLightActive = active; innLightColors = nextColors;
    innLightKey = key;
    clearTimeout(innLightTimer);
    if (!active) return;
    innLightCanvas.width = width; innLightCanvas.height = height;
    const frameDelay = mode === 'pixel' ? 100 : 120;
    function draw() {
      const now = moving ? win.performance.now() / 1000 : 1.7;
      if (mode === 'pixel') paintPixelLight(innLightCanvas, colors, now, accentHex);
      else paintInnLight(innLightCanvas, colors, now, bgHex, accentHex);
      if (moving) innLightTimer = setTimeout(draw, frameDelay);
    }
    draw();
    if (fade) fadeInnLight();
  }

  listen(win, 'resize', updateInnLight);
  listen(doc, 'visibilitychange', updateInnLight);
  listen(motionPreference, 'change', updateInnLight);

  function applyAppearance() {
    const name = getActiveCollection();
    const appearance = appearanceFor(name), palette = paletteFor(name, appearance);
    doc.documentElement.toggleAttribute('data-collection-active', Boolean(name));
    if (name) {
      palette[2] = accentOn(palette[3], palette[1]);
      doc.documentElement.style.setProperty('--paper-accent', accentOn(palette[3], '#d7c4a6'));
    }
    for (const [index, variable] of ['--background', '--card', '--accent', '--glow-a', '--glow-b', '--glow-c'].entries()) {
      doc.documentElement.style.setProperty(variable, palette[index]);
    }
    doc.documentElement.style.setProperty('--capture-ink', accentOn('#171a18', palette[2]));
    if (name && (appearance.colors || currentStyle === 'pixel' || currentStyle === 'pasteinn' || currentStyle === 'apple')) {
      const root = doc.documentElement.style;
      const bgWeight = currentStyle === 'apple' ? 14 : 20;
      const cardWeight = currentStyle === 'apple' ? 9 : 14;
      root.setProperty('--background', glowSurface(glowSurface(palette[0], palette[3], bgWeight), palette[4], 7));
      root.setProperty('--card', glowSurface(palette[1], palette[3], cardWeight));
    }
    const staticStyle = currentStyle === 'minimal' || currentStyle === 'apple';
    doc.body.classList.toggle('still-background', staticStyle || !appearance.motion);
    doc.body.classList.toggle('motion-explicit', !staticStyle && Boolean(appearance.motionOverride));
    updateInnLight();
  }

  function dispose() {
    clearTimeout(innLightTimer);
    innLightTimer = undefined;
    innLightFade?.forEach(animation => animation.cancel());
    innLightFade = null;
    for (const off of cleanups) off();
    cleanups.length = 0;
  }

  return {
    get currentStyle() { return currentStyle; },
    selectLibraryStyle,
    appearanceFor,
    paletteFor,
    snapshotInnLight,
    fadeInnLight,
    updateInnLight,
    applyAppearance,
    dispose,
  };
}
