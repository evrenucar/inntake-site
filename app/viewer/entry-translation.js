import {entryPlainText} from '../items/entry-presentation.js';

const fallback = 'Select the original and use Translate in your browser or device menu where available.';
const languageCodes = 'en tr nl de fr es it pt ja ko zh zh-Hant ar cs da el fi he hi hu id no pl ro ru sv th uk vi'.split(' ');
const canCreate = api => typeof api?.create === 'function' && typeof api?.availability === 'function';

export function detectedLanguage(results) {
  const best = results?.[0];
  if (!Number.isFinite(best?.confidence) || best.confidence < 0.6 || typeof best.detectedLanguage !== 'string') return '';
  try {
    const locale = new Intl.Locale(best.detectedLanguage);
    if (['und','zxx'].includes(locale.language) || !locale.language) return '';
    return locale.script ? locale.language + '-' + locale.script : locale.language;
  } catch { return ''; }
}

// Browser models can be unavailable or waiting for setup. Do not block the
// original text, and never initiate a download from an availability check.
export async function availability(api, pair, limit = 3000) {
  if (!canCreate(api)) return 'unavailable';
  let timer;
  try {
    return await Promise.race([
      api.availability(pair),
      new Promise(resolve => { timer = setTimeout(() => resolve('unknown'), limit); }),
    ]);
  } catch { return 'unknown'; }
  finally { clearTimeout(timer); }
}

// Some on-device models have small input quotas. Split at a paragraph or word
// boundary on quota errors and preserve the original separator between parts.
export async function translateText(model, text, signal, depth = 0) {
  signal.throwIfAborted();
  try {
    const result = await model.translate(text, {signal});
    signal.throwIfAborted();
    if (typeof result !== 'string' || !result.trim()) throw Error('Empty translation');
    return result;
  } catch (error) {
    if (signal.aborted || error.name !== 'QuotaExceededError' || depth >= 10 || text.length < 24) throw error;
    const mid = Math.floor(text.length / 2);
    let at = text.lastIndexOf('\n', mid);
    if (at < mid / 2) at = text.lastIndexOf(' ', mid);
    if (at < mid / 2) at = mid;
    if (/[\uDC00-\uDFFF]/.test(text[at])) at++;
    const left = text.slice(0,at).trimEnd(), right = text.slice(at).trimStart();
    if (!left || !right) throw error;
    const join = text.slice(left.length, text.length - right.length);
    return await translateText(model, left, signal, depth + 1) + join +
      await translateText(model, right, signal, depth + 1);
  }
}

export function setupEntryTranslation({query, doc, win, listen, sourceLink, entryProjection, state}) {
  const trigger = query('#entry-translate'), dialog = query('#translation-dialog');
  if (!trigger || !dialog?.showModal || !win) return;
  const get = id => query('#translation-' + id);
  const original = get('original'), output = get('output'), result = get('result');
  const source = get('source'), target = get('target'), status = get('status');
  const detect = get('detect'), run = get('run'), select = get('select'), publisher = get('publisher');
  const detector = win.LanguageDetector, translator = win.Translator;
  let active;
  const labels = typeof Intl.DisplayNames === 'function' && new Intl.DisplayNames(['en'], {type:'language'});
  const label = code => labels ? labels.of(code) : code;
  const addLanguage = (list, code) => list.add(new win.Option(label(code), code));
  for (const code of languageCodes) { addLanguage(source, code); addLanguage(target, code); }
  trigger.hidden = false;

  function resetResult() {
    active?.abort();
    active = null;
    result.hidden = true;
    output.textContent = '';
    run.disabled = true;
    detect.disabled = false;
  }
  function begin() {
    resetResult();
    active = new AbortController();
    return active.signal;
  }
  const current = signal => dialog.open && !signal.aborted;
  function clear() {
    resetResult();
    original.textContent = status.textContent = '';
    publisher.replaceChildren();
    source.value = '';
    target.value = 'en';
  }
  function close() {
    if (dialog.open) dialog.close();
    clear();
  }
  function monitor(signal) {
    return events => events.addEventListener('downloadprogress', event => {
      if (!current(signal)) return;
      const percent = Number.isFinite(event.loaded) ? ' ' + Math.round(100 * event.loaded) + '%' : '';
      status.textContent = 'Downloading browser language files…' + percent;
    });
  }
  async function checkPair() {
    const signal = begin();
    const sourceLanguage = source.value, targetLanguage = target.value;
    original.lang = sourceLanguage;
    if (!sourceLanguage) { status.textContent = 'Choose the original language.'; return; }
    if (sourceLanguage === targetLanguage) {
      status.textContent = 'The original is already in ' + label(targetLanguage) + '. Choose another target language.';
      return;
    }
    status.textContent = 'Checking this language pair…';
    const available = await availability(translator, {sourceLanguage, targetLanguage});
    if (!current(signal)) return;
    if (available === 'unavailable') {
      status.textContent = 'This browser cannot translate this language pair. ' + fallback;
      return;
    }
    run.disabled = false;
    status.textContent = available === 'available' ? 'Ready to translate on this device.' :
      'Your browser may download language files when you choose Translate. ' + fallback;
  }
  async function detectSource() {
    const signal = begin();
    detect.disabled = true;
    status.textContent = 'Detecting the original language…';
    let model;
    try {
      model = await detector.create({signal, monitor:monitor(signal)});
      if (!current(signal)) return;
      const matches = await model.detect(original.textContent.slice(0, 3000), {signal});
      if (!current(signal)) return;
      const code = detectedLanguage(matches);
      if (!code) throw Error('Uncertain language');
      if (![...source.options].some(option => option.value === code)) addLanguage(source, code);
      source.value = code;
      get('from').textContent = 'From · detected';
      void checkPair();
    } catch {
      if (!current(signal)) return;
      source.value = '';
      detect.disabled = false;
      status.textContent = 'Could not identify the language. Choose it from the list.';
    } finally { model?.destroy?.(); }
  }
  async function show() {
    if (dialog.open || !state.editing) return;
    clear();
    const item = state.editing, entry = entryProjection(item);
    const text = entryPlainText(entry.body, {...item, title:entry.title});
    original.textContent = text;
    original.removeAttribute('lang');
    original.scrollTop = 0;
    get('from').textContent = 'From';
    try {
      const url = new URL(item.url);
      if (['https:','http:'].includes(url.protocol) && !url.username && !url.password && sourceLink) {
        publisher.append(sourceLink({url:url.href}, 'Check the original site for translations ↗'));
      }
    } catch { /* Local notes have no publisher. */ }
    const supported = Boolean(text && canCreate(translator));
    get('controls').hidden = !supported;
    select.hidden = !text;
    detect.hidden = !canCreate(detector);
    dialog.showModal();
    dialog.scrollTop = 0;
    if (!text) { status.textContent = 'This entry has no text to translate.'; return; }
    if (!supported) { status.textContent = 'On-device translation is unavailable here. ' + fallback; return; }
    status.textContent = 'Choose the original language.';
    const signal = begin();
    const available = await availability(detector);
    if (!current(signal)) return;
    if (available === 'available') { void detectSource(); return; }
    detect.hidden = available === 'unavailable';
    if (!detect.hidden) status.textContent = 'Choose a language or detect it. Your browser may download language files for detection.';
  }
  async function translate() {
    if (run.disabled || !dialog.open) return;
    const signal = begin();
    const sourceLanguage = source.value, targetLanguage = target.value;
    status.textContent = 'Translating on this device…';
    let model;
    try {
      model = await translator.create({sourceLanguage, targetLanguage, signal, monitor:monitor(signal)});
      if (!current(signal)) return;
      const text = await translateText(model, original.textContent, signal);
      if (!current(signal)) return;
      output.textContent = text;
      output.lang = targetLanguage;
      result.hidden = false;
      get('result-title').textContent = label(targetLanguage) + ' translation';
      output.scrollTop = 0;
      status.textContent = 'Machine translation. Check it against the original.';
    } catch {
      if (current(signal)) status.textContent = 'Translation could not finish on this device. ' + fallback;
    } finally {
      model?.destroy?.();
      if (current(signal)) run.disabled = false;
    }
  }
  listen(trigger, 'click', show);
  listen(source, 'change', () => { get('from').textContent = 'From'; void checkPair(); });
  listen(target, 'change', checkPair);
  listen(detect, 'click', detectSource);
  listen(run, 'click', translate);
  listen(get('close'), 'click', close);
  listen(dialog, 'close', () => { if (!dialog.open) clear(); });
  listen(win, 'pagehide', close);
  listen(select, 'click', () => {
    original.focus();
    const range = doc.createRange();
    range.selectNodeContents(original);
    const selection = win.getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
  });
  return {close};
}
