// Save-by-address: /app/#https://example.com and /=https://example.com both
// arrive here as a fragment (the second through 404.html), so the library can
// save the link as soon as it has loaded.
const bareHost = /^[a-z\d](?:[a-z\d-]*[a-z\d])?(?:\.[a-z\d](?:[a-z\d-]*[a-z\d])?)+(?:[:/?#]|$)/i;

export function savedLinkRequest(hash) {
  let value = typeof hash === 'string' ? hash.replace(/^#/, '') : '';
  if (value.startsWith('save=')) {
    try { value = decodeURIComponent(value.slice(5)); } catch { return null; }
  }
  value = value.trim();
  if (!value || value.length > 8192 || /[\s\x00-\x1f\x7f<>\\]/.test(value)) return null;
  if (/^https?:\/\/[^/?#]/i.test(value)) return value;
  // A typed address without a scheme: example.com/page
  return bareHost.test(value) ? 'https://' + value : null;
}
