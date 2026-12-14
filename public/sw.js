/* CollabSpace service worker: makes the site installable as an app and shows
 * a friendly screen when there's no internet.
 *
 * Everything is fetched fresh from the network first, so a new deploy shows up
 * straight away; the cached copy is only used when the network fails. Rooms,
 * calls and the AI always need the internet, so API calls, WebSockets and
 * other sites (YouTube, fonts) are never touched. */
const CACHE = 'collabspace-v1';
const OFFLINE_URL = '/offline.html';
const PRECACHE = [OFFLINE_URL, '/icons/icon-192.png', '/manifest.webmanifest'];

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(CACHE).then((cache) => cache.addAll(PRECACHE)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;  // YouTube, fonts, room server…
  if (url.pathname.startsWith('/api/')) return;       // always live
  if (url.pathname.endsWith('.mp4')) return;          // big videos stream straight from the network

  // Pages: network first, offline screen when there's no connection
  if (req.mode === 'navigate') {
    event.respondWith(
      fetch(req).catch(async () => (await caches.match(req)) || caches.match(OFFLINE_URL))
    );
    return;
  }

  // Scripts, styles, images: network first, keep a copy for offline use
  event.respondWith(
    fetch(req)
      .then((res) => {
        if (res.ok && res.type === 'basic') {
          const copy = res.clone();
          caches.open(CACHE).then((cache) => cache.put(req, copy));
        }
        return res;
      })
      .catch(() => caches.match(req))
  );
});
