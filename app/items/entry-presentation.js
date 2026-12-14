import {imageMarker, imageTokens} from './entry-images.js';

// The editing surface is a projection. Never put untrusted Markdown or hidden
// URLs in the editable DOM. Keep source offsets for edits to a formatted line.
const metadata = /^(?:sources?(?: and provenance)?|provenance|related(?: items)?|attachments?|tags?|hashtags?|links?|source urls?)$/i;
// Consume a complete backtick span before matching links or emphasis inside it.
const hidden = /(?<!\x60)(\x60+)(?!\x60)(.+?)(?<!\x60)\1(?!\x60)|<!--.*?-->|!?\[[^\[\]]*\]\((?:[^()]|\([^()]*\))*\)|<(?:https?:\/\/|mailto:)[^>]+>|(?:https?:\/\/|www\.)[^\s<>]+|(?<!\S)#[\p{L}\p{N}_][\p{L}\p{N}_-]*|<\/?[a-z][\w-]*(?:\s+[^>]*)?>|(?:\*\*|__|~~|\x60+)|(?<!\S)[*_](?=\S)|(?<=\S)[*_](?=\s|$)/giu;

function lineView(raw, {literal = false, title = false, cardTags = null} = {}) {
  if (literal) return {raw, text: raw};
  const ranges = [];
  if (!title) {
    const prefix = /^ {0,3}(?:#{1,6}(?:\s+|$)|>\s*|(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s+)?)/.exec(raw);
    if (prefix) ranges.push([0, prefix[0].length]);
  }
  for (const match of raw.matchAll(hidden)) {
    const start = match.index, end = start + match[0].length;
    if (match[1]) {
      const width = match[1].length;
      ranges.push([start, start + width, end - width], [end - width, end]);
      continue;
    }
    if (cardTags) {
      // The card may be the only place a bare address or an unindexed tag
      // is visible. Suppress only tags already shown as chips on this card.
      if (/^(?:https?:\/\/|www\.)/i.test(match[0])) continue;
      if (match[0].startsWith('#') && !cardTags.includes(match[0].slice(1))) continue;
      if (/^<(?:https?:\/\/|mailto:)/i.test(match[0])) {
        ranges.push([start,start+1], [end-1,end]);
        continue;
      }
    }
    if (match[0].startsWith('[')) {
      const label = match[0].slice(1, match[0].indexOf(']'));
      if (label) {
        const inner = lineView(label, {title:true, cardTags});
        let at = start;
        const visible = inner.slots || Array.from({length:label.length}, (_,i) => i);
        for (const i of visible) {
          if (at < start + i + 1) ranges.push([at,start+i+1]);
          at = start+i+2;
        }
        ranges.push([at,end]);
        continue;
      }
    }
    ranges.push([start, end]);
  }
  if (!ranges.length) return {raw, text:raw};
  const slots = [];
  let at = 0, literalUntil = 0, text = '';
  for (const [start, end, codeEnd] of [...ranges, [raw.length, raw.length]]) {
    for (; at < start; at++) {
      if (at >= literalUntil && raw[at] === ' ' && (!text || text.endsWith(' '))) continue;
      slots.push(at);
      text += raw[at];
    }
    at = Math.max(at, end);
    if (codeEnd) literalUntil = codeEnd;
  }
  text = text.trimEnd();
  return {raw, text, slots:slots.slice(0, text.length)};
}

export function cardPreviewText(value, tags = []) {
  // Keep numbered lists and original line breaks in the compact preview.
  return String(value || '').split('\n').map(line => lineView(line, {title:true, cardTags:tags}).text).join('\n').trim();
}

// Only splice visible characters. A change to a link label, for instance,
// leaves its original destination intact even when the whole label is selected.
function editLine(row, value) {
  if (value === row.text) return row.raw;
  const {slots, raw, text} = row;
  if (!slots?.length) return value;
  let left = 0, right = 0;
  while (left < text.length && text[left] === value[left]) left++;
  while (right < Math.min(text.length, value.length) - left && text.at(-1-right) === value.at(-1-right)) right++;
  const start = left < slots.length ? slots[left] : slots.at(-1) + 1;
  let result = raw.slice(0, start) + value.slice(left, value.length - right), at = start;
  for (let i = left; i < slots.length - right; i++) {
    result += raw.slice(at, slots[i]);
    at = slots[i] + 1;
  }
  const updated = result + raw.slice(at);
  // When a selection spans a complete emphasis run or link label, avoid
  // leaving empty formatting in the portable file. Retain the link itself.
  return updated.replace(/(?:\*{4}|_{4}|~{4})/g, '')
    .replace(/\[\]\((https?:\/\/(?:[^()]|\([^()]*\))*)\)/gi, '<$1>');
}

function trimRows(rows) {
  let first = 0, last = rows.length;
  while (first < last && !rows[first].text) first++;
  while (last > first && !rows[last - 1].text) last--;
  return rows.slice(first, last);
}

export function presentEntry(body, source = {}) {
  const clean = String(body || '').replaceAll(imageMarker, '').replace(/\r\n?/g, '\n');
  const heading = /^\s*#(?:[ \t]+([^\n]*)|(?=\n|$))(?:\n|$)/.exec(clean);
  const title = lineView(heading ? heading[1] || '' : source.title || '', {title:true});
  if (!title.text && title.raw.trim()) {
    title.text = 'Saved item';
    title.slots = null;
  }
  const lines = (heading ? clean.slice(heading[0].length) : clean).split('\n');
  const summary = [], content = [], previews = [], counts = new Map(), parts = [];
  let region = '', fence = '', hasSummary = false, endOfContent = lines.length;
  let afterMetadata = false, inlineImages = false;
  for (const [index, raw] of lines.entries()) {
    const marker = /^ {0,3}(\x60{3,}|~{3,})/.exec(raw)?.[1];
    if (marker) {
      if (!fence) fence = marker[0];
      else if (fence === marker[0]) fence = '';
      continue;
    }
    const label = !fence && /^##[ \t]+(.+?)\s*$/.exec(raw)?.[1]?.toLowerCase();
    if (label) {
      region = label;
      afterMetadata = false;
      if (region === 'summary') hasSummary = true;
      if (metadata.test(region)) endOfContent = Math.min(endOfContent, index);
      if (region === 'summary' || region === 'user notes' || metadata.test(region)) continue;
    }
    // Some clients append a new paragraph after the generated source block.
    // Keep that prose editable, without exposing other source URLs or credits.
    if (metadata.test(region) && !raw.trim()) afterMetadata = true;
    if (afterMetadata && raw.trim() && !imageTokens(raw).length && !/^(?:\s*(?:<|https?:|www\.|#|[-*] |Saved (?:from|links)|(?:Image|Note) saved))/i.test(raw)) {
      region = '';
      afterMetadata = false;
    }
    const concealed = metadata.test(region);
    const group = region === 'summary' ? summary : content;
    const add = (value, start, token) => {
      if (!token && (concealed || (!fence && /^\s*(?:---+|___+|\*\*\*+)\s*$/.test(value)))) return;
      const row = token ? {text:value, raw:value, token} : lineView(value, {literal:!!fence});
      if (!token && !row.text && value.trim()) return;
      row.index = index;
      row.start = start;
      row.region = region;
      parts.push(row);
      // Appended legacy previews belong under the summary. If a user already
      // placed images in the prose, preserve their order across every surface.
      if (token && concealed) (inlineImages ? content : previews).push(row);
      else {
        if (token) inlineImages = true;
        group.push(row);
      }
    };
    const tokens = fence ? [] : imageTokens(raw);
    let at = 0;
    for (const token of tokens) {
      if (token.start > at) add(raw.slice(at, token.start), at);
      token.occurrence = counts.get(token.path) || 0;
      counts.set(token.path, token.occurrence + 1);
      add(token.markdown, token.start, token);
      at = token.end;
    }
    if (!tokens.length || at < raw.length) add(raw.slice(at), at);
  }
  let noteRows = trimRows(content);
  const summaryRows = trimRows(summary);
  // Quick captures use the first note line as the title. Keep this line in
  // the source, but edit both occurrences through one visible title.
  const duplicate = noteRows[0]?.region === 'user notes' && noteRows[0].text.trim() === title.text.trim()
    ? noteRows.shift() : null;
  if (duplicate) noteRows = trimRows(noteRows);
  if (!hasSummary) {
    const fallback = String(source.linkPreview?.description || source.summary || '').replace(/\s+/g,' ').trim();
    const row = lineView(fallback);
    const prose = row.text && noteRows.filter(line => !line.token).map(line => line.text).join(' ').replace(/\s+/g,' ').trim();
    if (row.text && row.text !== title.text && row.text !== prose && !noteRows.some(line => line.text === row.text)) {
      summaryRows.push({...row, virtual:true, region:'summary'});
    }
  }
  const rows = [...summaryRows, ...previews, ...noteRows].filter((row,i,all) => {
    // Markdown separates successive pictures with an empty paragraph.
    // Keep it out of the arrow-key reorder sequence.
    if (!row.text && all[i-1]?.token && all[i+1]?.token) row.separator = true;
    return !row.separator;
  });
  return {title, rows, summaryLength:summaryRows.length, lines, heading, endOfContent, parts, duplicate, source};
}

export function entryPlainText(body, source = {}) {
  const {title, rows} = presentEntry(body, source);
  const text = rows.filter(row => !row.token).map(row => row.text);
  if (text[0]?.trim() === title.text.trim()) text.shift();
  return [title.text, ...text].join('\n').trim();
}

// Compare text independently from the image tokens. Moving a picture across
// formatted paragraphs must not turn those paragraphs into plain Markdown.
function alignText(before, after) {
  const match = new Map();
  let first = 0, end = before.length, last = after.length;
  while (first < end && before[first].text === after[first]?.text) {
    match.set(after[first], before[first]);
    first++;
  }
  while (end > first && last > first && before[end-1].text === after[last-1].text) {
    match.set(after[--last], before[--end]);
  }
  // Several edits can happen between renders. Preserve exact matches in the
  // middle too, so inserting a line and editing a later link in the same
  // session cannot transfer that link to the intervening paragraph.
  let old = first, fresh = first;
  function pairUntil(stop, limit) {
    // Match paragraph breaks only to other breaks. Pairing a blank line
    // with an old formatted line would delete it and move its formatting.
    while (old < stop && fresh < limit) {
      if (!after[fresh].text && before[old].text) fresh++;
      else if (after[fresh].text && !before[old].text) old++;
      else match.set(after[fresh++],before[old++]);
    }
    old = stop;
    fresh = limit;
  }
  if (end-first>1 && last-first>1) {
    const positions = new Map();
    for (let i=end-1; i>=first; i--) {
      const {text} = before[i];
      if (!text) continue;
      if (!positions.has(text)) positions.set(text,[]);
      positions.get(text).push(i);
    }
    for (let i=first; i<last; i++) {
      const matches = positions.get(after[i].text);
      while (matches?.length && matches.at(-1)<old) matches.pop();
      if (!matches?.length) continue;
      pairUntil(matches.pop(),i);
      match.set(after[fresh++],before[old++]);
    }
  }
  pairUntil(end,last);
  return match;
}

export function writeEntry(view, {title, body}) {
  const {rows, lines, heading, endOfContent} = view;
  const firstLine = editLine(view.title, title);
  const prefix = !heading && title === view.title.text ? '' : '# ' + firstLine + (heading ? '\n' : '\n\n');
  const next = body ? body.split('\n').map(text => ({text, image:text.startsWith('![') && imageTokens(text)[0]?.markdown === text})) : [];
  const sameLayout = rows.length === next.length && rows.every((row,i) =>
    row.token ? row.text === next[i].text : !next[i].image);
  if (!sameLayout && view.parts.some(row => row.token && lines[row.index] !== row.raw)) {
    // A picture originally embedded between words occupies its own block in
    // the editor. Only split the source line if those blocks move or split.
    const expanded = lines.flatMap(line => {
      const tokens = imageTokens(line);
      if (!tokens.length) return [line];
      const pieces = [];
      let start = 0;
      for (const token of tokens) {
        if (start < token.start) pieces.push(line.slice(start,token.start));
        pieces.push(token.markdown);
        start = token.end;
      }
      if (start < line.length) pieces.push(line.slice(start));
      return pieces;
    });
    const aligned = presentEntry((heading?.[0] || '') + expanded.join('\n'),view.source);
    return writeEntry(aligned,{title,body});
  }
  const oldText = rows.filter(row => !row.token);
  const match = alignText(oldText, next.filter(row => !row.image));
  const edits = new Map(), insertions = new Map();
  function insert(index, value) {
    if (!insertions.has(index)) insertions.set(index, []);
    insertions.get(index).push(value);
  }
  function change(row, value) {
    if (row.virtual) {
      if (value !== row.text) insert(0, '\n## Summary\n' + value + '\n');
    } else if (value !== row.text) edits.set(row, editLine(row, value));
  }
  const retained = new Set(match.values());
  if (view.duplicate && title !== view.title.text) change(view.duplicate,title);
  for (const row of oldText) if (!retained.has(row)) {
    if (!row.text) edits.set(row,'');
    else change(row,'');
  }
  let additions = [];
  for (const row of next) {
    if (row.image && sameLayout) continue;
    const original = match.get(row);
    if (!original) {
      additions.push(row.text);
      continue;
    }
    if (additions.length) {
      insert(original.index ?? 0, additions.join('\n'));
      additions = [];
    }
    change(original, row.text);
  }
  if (additions.length) {
    const previous = oldText.findLast(row => row.region !== 'summary') || view.duplicate;
    const notesHeading = lines.findIndex(line => /^##\s+User notes\s*$/i.test(line));
    const at = previous ? previous.index + 1 : notesHeading >= 0 ? notesHeading + 1 : endOfContent;
    if (!previous && notesHeading === -1 && view.summaryLength) insert(at, '\n## User notes');
    insert(at, additions.join('\n'));
  }
  const output = [...lines];
  // Reverse source offsets also cover identical inline links or images.
  for (let i = view.parts.length - 1; i >= 0; i--) {
    const row = view.parts[i];
    if (!sameLayout && (row.token || row.separator)) edits.set(row, '');
    if (!edits.has(row)) continue;
    const {index, start, raw} = row;
    const value = output[index];
    output[index] = value.slice(0, start) + edits.get(row) + value.slice(start + raw.length);
    if (!output[index]) output[index] = null;
  }
  for (const [at, values] of [...insertions].sort(([a],[b]) => b - a)) output.splice(at, 0, values.join('\n'));
  return prefix + output.filter(line => line !== null).join('\n');
}
