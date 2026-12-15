const scope = new URL(self.registration.scope);
const cachePrefix = 'inntake-library-shell:' + scope.href + ':';
const cacheName = cachePrefix + 'viewer-f40193f7f492deb0';
const files = ["index.html", "shared.html", "public-share.html", "styles/public-share.css", "sharing/public-share.js", "sharing/drive-share.js", "sharing/drive-publication.js", "sharing/publication-ui.js", "sharing/publication-direct.js", "sharing/public-publishing.js", "sharing/share-bundle.js", "styles/navigation.css", "viewer/navigation.js", "release.js", "app.js", "styles/viewer-base.css", "viewer/viewer.js", "storage/viewer-storage.js", "sharing/shared-collections.js", "links/link-cleanup.js", "storage/browser-store.js", "github/github-codec.js", "github/github-sync.js", "github/github-schedule.js", "github/github-connect.js", "github/github-ui.js", "github/github-upgrade.js", "github/github-mounts.js", "links/playlist-requests.js", "assets/lucide-icons.json", "storage/backup-zip.js", "storage/base64.js", "storage/library-archive.js", "storage/collection-export.js", "storage/encrypted-backup.js", "github/github-direct.js", "items/image-tools.js", "links/link-metadata.js", "links/link-previews.js", "links/social-links.js", "items/entry-text.js", "links/youtube-playlist.js", "links/youtube-playlist-parser.js", "items/remote-thumbnails.js", "sync-guide.html", "assets/sync-guide-inntake.jpg", "assets/sync-guide-mac.jpg", "manifest.webmanifest", "icon-192.png", "icon-512.png", "storage/workspace-owner.js", "sharing/read-only-share.js", "styles/read-only-share.css", "sharing/public-share-route.js", "sharing/publication-thumbnails.js", "items/entry-images.js", "items/entry-presentation.js", "items/entry-image-editor.js", "items/entry-reference.js", "styles/entry-image-editor.css", "styles/collection-player.css", "styles/layout-views.css", "themes/theme-pixel.css", "themes/theme-minimal.css", "themes/theme-pasteinn.css", "themes/theme-apple.css", "items/entry-text-surface.js", "github/sync-conflicts.js", "items/entry-identity.js", "items/entry-clipboard.js", "viewer/collection-search.js", "viewer/collection-player.js", "items/entry-links.js", "sharing/public-page-preview.js", "sharing/publication-merge.js", "viewer/floating-player.js", "viewer/playback-session.js", "viewer/restore-preview.js", "viewer/address-redirect.js", "viewer/address-route.js", "viewer/address-settings.js", "viewer/capture-batch.js", "github/github-connect-render.js", "github/github-connect-sync.js", "github/github-connect-ui.js", "github/github-service-client.js", "storage/library-local-assets.js", "storage/library-mutations.js", "storage/library-queues.js", "storage/library-schema.js", "storage/sync-adapter.js", "storage/google-drive-adapter.js", "storage/folder-sync-adapter.js", "storage/sync-providers-ui.js", "github/service-origin.js", "sharing/share-client.js", "sharing/share-mounts.js", "sharing/share-owner-ui.js", "sharing/share-shell.js", "viewer/viewer-icons.js", "viewer/viewer-image-viewer.js", "viewer/viewer-menus.js", "viewer/viewer-navigation.js", "viewer/viewer-pull.js", "viewer/viewer-player.js", "viewer/viewer-playlists.js", "viewer/viewer-theme.js", "viewer/viewer-capture.js", "viewer/viewer-collections.js", "viewer/viewer-drag.js", "viewer/viewer-editor.js", "viewer/viewer-render.js", "viewer/viewer-settings.js", "viewer/collection-export-ui.js", "viewer/encrypted-backup-ui.js", "viewer/entry-translation.js"];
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
