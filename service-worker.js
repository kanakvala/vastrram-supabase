/* VastrRam v356 — safe PWA shell cache. Never caches Supabase data, payment, auth or Netlify function responses. */
const CACHE_NAME = 'vastrram-static-v356';
const OFFLINE_URL = '/offline.html';
const PRECACHE_URLS = [
  OFFLINE_URL,
  '/manifest.webmanifest',
  '/assets/vastrram-pwa-192-v356.png',
  '/assets/vastrram-pwa-512-v356.png',
  '/assets/vastrram-pwa-maskable-512-v356.png',
  '/assets/apple-touch-icon-v356.png',
  '/assets/favicon-16-v356.png',
  '/assets/favicon-32-v356.png',
  '/assets/favicon-48-v356.png',
  '/assets/favicon-v356.ico',
  '/assets/vastrram-logo.png',
  '/assets/vastrram-pwa-launch-portrait-v356.jpg',
  '/assets/vastrram-pwa-launch-landscape-v356.jpg',
  '/assets/vastrram-pwa-launch-tablet-v356.jpg',
  '/assets/vastrram-pwa-launch-desktop-v356.jpg',
  '/assets/vastrram-share-preview-v356.jpg',
  '/assets/vastrram-styles.v352.css',
  '/assets/vastrram-app.v354.js',
  '/assets/vastrram-supabase-compat.v4.js',
  '/assets/vastrram-delivery-runtime.v354.js',
  '/assets/vastrram-themed-dialog-runtime.v309.js'
];

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE_NAME);
    await Promise.all(PRECACHE_URLS.map(async (url) => {
      try {
        const response = await fetch(url, { cache: 'reload' });
        if (response.ok && response.type === 'basic') await cache.put(url, response);
      } catch (_) {
        // A single optional asset must not prevent the app shell from installing.
      }
    }));
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys.filter((key) => key.startsWith('vastrram-static-') && key !== CACHE_NAME).map((key) => caches.delete(key)));
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', (event) => {
  const request = event.request;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  // Supabase project URL/key are deployment configuration; always fetch the current file.
  if (url.pathname === '/assets/vastrram-supabase-config.js') return;

  // Navigation stays network-first. If the network is unavailable, show a safe
  // offline notice instead of loading stale financial screens or implying writes.
  if (request.mode === 'navigate') {
    event.respondWith(fetch(request).catch(async () => {
      const cached = await caches.match(OFFLINE_URL);
      return cached || new Response('VastrRam is offline. Reconnect and try again.', {
        status: 503,
        headers: { 'Content-Type': 'text/plain; charset=utf-8' }
      });
    }));
    return;
  }

  // Cache only same-origin static assets and the web manifest. Supabase,
  // authentication, Netlify functions, customer data and payment APIs bypass SW.
  const isStaticAsset = url.pathname.startsWith('/assets/') && /\.(?:css|js|png|jpe?g|ico|svg|webp|woff2?)$/i.test(url.pathname);
  const isManifest = url.pathname === '/manifest.webmanifest';
  if (!isStaticAsset && !isManifest) return;

  event.respondWith((async () => {
    const cached = await caches.match(request);
    if (cached) return cached;
    try {
      const response = await fetch(request);
      if (response.ok && response.type === 'basic') {
        const cache = await caches.open(CACHE_NAME);
        cache.put(request, response.clone()).catch(() => {});
      }
      return response;
    } catch (error) {
      return new Response('', { status: 504, statusText: 'Asset unavailable offline' });
    }
  })());
});
