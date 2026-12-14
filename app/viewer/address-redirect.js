import {addressRequest} from './address-route.js';

// An older offline shell serves its cached index on the very first visit.
// Update it from outside /app/ before handing off a link it cannot yet read.
async function prepareLibrary() {
  const scope = new URL('/app/', location.href);
  const registration = await navigator.serviceWorker?.getRegistration(scope);
  if (!registration?.active || registration.scope !== scope.href) return;
  if (!registration.installing && !registration.waiting) {
    if (await globalThis.caches?.match(new URL('./address-route.js', import.meta.url))) return;
    await registration.update();
  }
  const next = registration.installing || registration.waiting || registration.active;
  if (!next || next.state === 'activated') return;
  await new Promise(resolve => {
    function changed() {
      if (next.state !== 'activated' && next.state !== 'redundant') return;
      next.removeEventListener('statechange', changed);
      resolve();
    }
    next.addEventListener('statechange', changed);
    changed();
  });
}

// Only the landing page and the static host's missing-page handler load this.
// The destination is always our own app, never the submitted URL.
async function openLibrary() {
  const {pathname, search, hash, href} = location;
  let fragment = hash;
  if (pathname.startsWith('/=')) {
    const target = pathname.slice(2) + search + hash;
    fragment = target ? '#save=' + encodeURIComponent(target) : '';
  } else if (!['/', '/index.html'].includes(pathname) || addressRequest(hash) === null) return;

  const opening = document.getElementById('opening-library');
  if (opening) opening.hidden = false;
  // A disabled or stalled service worker must not block a normal navigation.
  try { await Promise.race([prepareLibrary(), new Promise(resolve => setTimeout(resolve, 10000))]); }
  catch {}
  if (href === location.href) location.replace('/app/' + fragment);
  else if (opening) opening.hidden = true;
}

window.addEventListener('hashchange', openLibrary);
openLibrary();
