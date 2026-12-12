const scope = new URL(self.registration.scope);
const cachePrefix = 'inntake-library-shell:' + scope.href + ':';
const cacheName = cachePrefix + 'viewer-4d7981ab6c1f224d';
const files = ["index.html", "shared.html", "public-share.html", "public-share.css", "public-share.js", "publication-ui.js", "publication-direct.js", "public-publishing.js", "share-bundle.js", "navigation.css", "navigation.js", "release.js", "app.js", "viewer.js", "viewer-storage.js", "shared-collections.js", "link-cleanup.js", "browser-store.js", "github-codec.js", "github-sync.js", "github-schedule.js", "github-connect.js", "github-ui.js", "github-upgrade.js", "github-mounts.js", "playlist-requests.js", "lucide-icons.json", "backup-zip.js", "library-archive.js", "github-direct.js", "image-tools.js", "link-metadata.js", "link-previews.js", "entry-text.js", "youtube-playlist.js", "youtube-playlist-parser.js", "remote-thumbnails.js", "sync-guide.html", "sync-guide-inntake.jpg", "sync-guide-mac.jpg", "manifest.webmanifest", "icon-192.png", "icon-512.png", "workspace-owner.js", "read-only-share.js", "read-only-share.css", "public-share-route.js", "publication-thumbnails.js", "entry-images.js", "entry-image-editor.js", "entry-reference.js", "entry-image-editor.css", "layout-views.css", "theme-pixel.css", "theme-minimal.css", "theme-pasteinn.css", "theme-apple.css", "entry-text-surface.js", "sync-conflicts.js", "entry-identity.js", "entry-clipboard.js", "collection-search.js", "entry-links.js", "public-page-preview.js", "publication-merge.js", "floating-player.js", "restore-preview.js", "capture-batch.js", "save-route.js"];
const shell = new Set(files.map(path => new URL(path,scope).href));
const index = new URL('index.html',scope).href;

self.addEventListener('install', event => {
  event.waitUntil((async () => {
    const cache = await caches.open(cacheName);
    await cache.addAll(Array.from(shell, url => new Request(url,{cache:'reload'})));
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    const stale = (await caches.keys()).filter(key => key.startsWith(cachePrefix) && key !== cacheName);
    await Promise.all(stale.map(key => caches.delete(key)));
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', event => {
  if (event.request.method !== 'GET') return;
  const url = new URL(event.request.url);
  const page = event.request.mode === 'navigate' && url.origin === scope.origin &&
    (url.pathname === scope.pathname || url.pathname === new URL(index).pathname);
  const key = page ? index : url.href;
  if (!shell.has(key)) return;
  event.respondWith((async () => {
    const cache = await caches.open(cacheName);
    return await cache.match(key) || fetch(event.request);
  })());
});
