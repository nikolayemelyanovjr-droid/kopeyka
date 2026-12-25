const cachePrefix = 'kopeyka-shell-';
const cacheName = cachePrefix + 'v34';
const scope = self.registration.scope;
const shell = [
  'index.html',
  'styles.css?v=5',
  'christmas.css?v=21',
  'christmas.js?v=23',
  'app.js?v=1.14.13',
  'amount-privacy.js',
  'section-swipe.js?v=3',
  'overview.js?v=20261216',
  'charts.js?v=1.14.3',
  'finance.js',
  'usage.js',
  'usage-panel.js?v=1.14.3',
  'sync-ledger.js',
  'sync-cloud.js',
  'sync-panel.js?v=1.14.3',
  'sync.css',
  'account-config.js',
  'account-scope.js',
  'account-auth.js',
  'account-sync.js',
  'wallet-transport.js',
  'wallet-upload.js',
  'account-avatar.js',
  'account-panel.js?v=1.14.3',
  'account.css',
  'family-sync.js?v=20261216',
  'family-realtime.js?v=13',
  'family-panel.js?v=20261222',
  'family.css?v=1.14.13',
  'icons.js?v=1.14.3',
  'transactions.js?v=20261216',
  'transactions.css?v=1.14.3',
  'reports.js?v=20261222',
  'reports.css?v=20261216',
  'fonts/inter-cyrillic.woff2',
  'fonts/inter-latin.woff2',
  'manifest.webmanifest?v=1.14.3',
  'kopeyka-coins.svg',
  'app-icon.svg',
  'app-icon-48.png',
  'app-icon-192.png?v=1.14.2',
  'app-icon-512.png?v=1.14.2',
  'app-icon-maskable.png?v=1.14.2'
].map(path => new URL(path, scope).href);

// Let existing tabs finish with their active worker before activating an update.
self.addEventListener('install', event => {
  event.waitUntil((async () => {
    const cache = await caches.open(cacheName);
    await cache.addAll(shell.map(url => new Request(url, { cache: 'reload' })));
  })());
});

self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys.filter(key => key.startsWith(cachePrefix) && key !== cacheName)
      .map(key => caches.delete(key)));
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', event => {
  const request = event.request;
  if (request.method !== 'GET' || !request.url.startsWith(scope)) return;
  const url = new URL(request.url);
  const page = request.mode === 'navigate' && (
    url.pathname === new URL(scope).pathname ||
    url.pathname === new URL('index.html', scope).pathname
  );
  if (!page && !shell.includes(url.href)) return;

  const key = page ? new URL('index.html', scope).href : url.href;
  event.respondWith((async () => {
    const cache = await caches.open(cacheName);
    try {
      const response = await fetch(request);
      if (response.ok && !response.redirected) {
        await cache.put(key, response.clone()).catch(() => {});
      }
      return response;
    } catch {
      return await cache.match(key) || Response.error();
    }
  })());
});
