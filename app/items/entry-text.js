// Shared plain-text projection for saved records and unsaved writing drafts.
(() => {
  function leadingTitle(body) {
    const line = String(body || '').split(/\r?\n/).find(line => line.trim()) || '';
    const match = /^ {0,3}#[ \t]+(.+?)(?:[ \t]+#+)?[ \t]*$/.exec(line);
    return match ? match[1].replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 200) : '';
  }
  function editedTitle(before, after) {
    const title = leadingTitle(after);
    // Metadata can have improved the saved title while an old generated H1 remains.
    return title && title !== leadingTitle(before) ? title : null;
  }
  function bodyText(body) {
    const main = [], notes = [];
    let region = '', fence = '';
    const lines = String(body || '').split(/\r?\n/);
    const first = lines.findIndex(line => line.trim());
    for (const [index, line] of lines.entries()) {
      if (index === first && leadingTitle(line)) continue;
      const marker = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1];
      if (marker) { if (!fence) fence = marker[0]; else if (marker[0] === fence) fence = ''; continue; }
      const heading = !fence && /^ {0,3}##[ \t]+(.+?)[ \t]*$/.exec(line)?.[1]?.toLowerCase();
      if (heading) { region = heading; if (region === 'summary' || region === 'user notes' || /^(?:sources(?: and provenance)?|provenance|related(?: items)?|attachments)$/.test(region)) continue; }
      if (/^(?:sources(?: and provenance)?|provenance|related(?: items)?|attachments)$/.test(region)) continue;
      if (region === 'user notes') notes.push(line);
      else main.push(line);
    }
    const excerpt = main.join('\n').replace(/!\[[^\]]*\]\([^)]*\)/g, '')
      .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1').replace(/^ {0,3}#{1,6}[ \t]+/gm, '')
      .replace(/(?:\*\*|__|~~|`)/g, '').replace(/<[^>]*>/g, '').replace(/\s+/g, ' ').trim();
    return {excerpt: excerpt.length > 600 ? excerpt.slice(0, 597) + '…' : excerpt, notes: notes.join('\n').replace(/!\[[^\]]*\]\([^)]*\)/g, '').replace(/<!-- inntake:images -->/g, '').trim()};
  }
  function generatedHeading(title, url) {
    if (!title) return false;
    if (/^(?:youtube(?: video)?|saved (?:link|video))$/i.test(title)) return true;
    try { return title.toLowerCase() === new URL(url).hostname.toLowerCase() || new URL(title).href === new URL(url).href; } catch { return false; }
  }
  function hydrateGeneratedBody(body, oldTitle, title, description = '') {
    if (!title || leadingTitle(body) !== oldTitle) return body;
    const first = body.search(/\S/), start = body.lastIndexOf('\n', first - 1) + 1;
    let end = body.indexOf('\n', first); if (end < 0) end = body.length;
    if (body[end - 1] === '\r') end--;
    let next = title === oldTitle ? body : body.slice(0, start) + '# ' + title + body.slice(end);
    if (next.length > 100000) return body;
    const summary = String(description || '').replace(/\s+/g, ' ').trim().slice(0, 500);
    if (summary && !bodyText(body).excerpt && !/^ {0,3}##[ \t]+Summary[ \t]*\r?$/im.test(body)) {
      const at = title === oldTitle ? end : start + title.length + 2, eol = body.includes('\r\n') ? '\r\n' : '\n';
      const withSummary = next.slice(0, at) + eol + eol + '## Summary' + eol + summary + next.slice(at);
      if (withSummary.length <= 100000) next = withSummary;
    }
    return next;
  }
  function canonicalBody(record) {
    const body = record.body || '';
    if (record.titleSource === 'manual' || !(record.captureHash || ['automatic', 'metadata'].includes(record.titleSource))) return body;
    const heading = leadingTitle(body);
    return generatedHeading(heading, record.url) && !generatedHeading(record.title, record.url)
      ? hydrateGeneratedBody(body, heading, record.title, record.linkPreview?.description) : body;
  }
  function mapSelection(before, after, position, followInsertion = false) {
    let prefix = 0, suffix = 0;
    while (prefix < before.length && prefix < after.length && before[prefix] === after[prefix]) prefix++;
    while (suffix < before.length - prefix && suffix < after.length - prefix && before[before.length - 1 - suffix] === after[after.length - 1 - suffix]) suffix++;
    // At the start of a highlighted span, keep new text just outside the selection.
    if (position < prefix || (position === prefix && !followInsertion)) return position;
    return position >= before.length - suffix ? Math.max(prefix, position + after.length - before.length) : prefix;
  }
  function projectEntry(source, saved, draft) {
    let body = typeof draft?.body === 'string' ? draft.body : saved.body ?? source.fullText ?? '';
    const text = bodyText(body);
    const stalePlaceholder = draft && draft.revision !== saved.revision && generatedHeading(leadingTitle(body), source.url) && !generatedHeading(source.title, source.url);
    return {title: (draft && !stalePlaceholder ? editedTitle(saved.body ?? source.fullText ?? '', body) : null) || source.title,
      excerpt: text.excerpt, notes: text.notes, body};
  }
  globalThis.inntakeEntryText = Object.freeze({leadingTitle, editedTitle, bodyText, projectEntry, generatedHeading, hydrateGeneratedBody, canonicalBody, mapSelection});
})();
