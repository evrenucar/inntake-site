// Generated from inntake_site/VERSION by package_viewer.py. Do not edit.
(() => {
  const version = "0.1.14";
  globalThis.inntakeVersion = version;
  document.querySelectorAll('[data-app-version]').forEach(node => {
    node.textContent = 'v' + version;
    node.setAttribute('aria-label', 'Version ' + version);
  });
})();
