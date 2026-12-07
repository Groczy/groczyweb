/* Groczy PWA service worker: enables install + fast repeat loads. */
const CACHE = 'groczy-web-v20';
const PRECACHE = [
  './',
  './index.html',
  './styles.css',
  './js/app.js',
  './js/firebase-config.js',
  './manifest.webmanifest',
  './assets/groczylogo.png',
  './assets/groczylogo-appbar.png'
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE).then((cache) => cache.addAll(PRECACHE)).then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k)))
    ).then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);

  // Never cache Firebase/API/auth/payment calls.
  const bypassHosts = [
    'firestore.googleapis.com',
    'googleapis.com',
    'gstatic.com',
    'firebaseio.com',
    'firebaseapp.com',
    'identitytoolkit.googleapis.com',
    'securetoken.googleapis.com',
    'razorpay.com',
    'checkout.razorpay.com'
  ];
  if (bypassHosts.some((h) => url.hostname === h || url.hostname.endsWith('.' + h))) return;

  // Navigation: network-first, fall back to cached app shell.
  if (req.mode === 'navigate') {
    event.respondWith(
      fetch(req)
        .then((res) => {
          const copy = res.clone();
          caches.open(CACHE).then((c) => c.put('./index.html', copy)).catch(() => {});
          return res;
        })
        .catch(() => caches.match('./index.html'))
    );
    return;
  }

  // Same-origin static assets.
  if (url.origin === self.location.origin) {
    const isCode = /\.(?:js|css|html|webmanifest)$/i.test(url.pathname) || url.pathname.endsWith('/');
    if (isCode) {
      // Network-first for app code so updates (like login fixes) show up.
      event.respondWith(
        fetch(req)
          .then((res) => {
            if (res && res.ok) {
              const copy = res.clone();
              caches.open(CACHE).then((c) => c.put(req, copy)).catch(() => {});
            }
            return res;
          })
          .catch(() => caches.match(req).then((c) => c || caches.match('./index.html')))
      );
      return;
    }
    // Cache-first for images/fonts.
    event.respondWith(
      caches.match(req).then((cached) => {
        if (cached) return cached;
        return fetch(req).then((res) => {
          if (res && res.ok) {
            const copy = res.clone();
            caches.open(CACHE).then((c) => c.put(req, copy)).catch(() => {});
          }
          return res;
        });
      })
    );
  }
});
