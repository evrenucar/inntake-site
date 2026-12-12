// Save-by-address: /=https://example.com/page is not a real file, so the host
// serves 404.html. Hand everything after "/=" to the library, which saves it.
(() => {
  const {pathname, search, hash} = location;
  if (!pathname.startsWith('/=')) return;
  // Some servers and proxies collapse the "//" after the scheme.
  const target = (pathname.slice(2) + search + hash).replace(/^(https?:)\/+/i, '$1//');
  if (!target) { location.replace('/app/'); return; }
  location.replace('/app/#save=' + encodeURIComponent(target));
})();
