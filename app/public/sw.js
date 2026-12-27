const CACHE_NAME = 'stuf-v1';
const APP_SHELL = [
  '/',
  '/manifest.json',
  '/icon-192.png',
  '/icon-512.png',
  '/icon.svg',
  '/badge.png',
  '/noto-sans-latin-ext.woff2',
];

// Install: cache app shell + all JS/CSS assets
self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then(async (cache) => {
      await cache.addAll(APP_SHELL);
      // Cache the actual page to get references to hashed assets
      const response = await fetch('/');
      const html = await response.text();
      const assetUrls = [...html.matchAll(/\/assets\/[^"']+/g)].map(m => m[0]);
      if (assetUrls.length > 0) {
        await cache.addAll(assetUrls);
      }
    })
  );
  self.skipWaiting();
});

// Activate: clean up old caches
self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter(k => k !== CACHE_NAME).map(k => caches.delete(k)))
    )
  );
  self.clients.claim();
});

// Fetch: network first, fall back to cache
self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);

  // Only cache same-origin GET requests
  if (event.request.method !== 'GET') return;
  if (url.origin !== location.origin) return;

  // Skip API requests
  if (url.pathname.startsWith('/api')) return;

  event.respondWith(
    fetch(event.request)
      .then((response) => {
        // Update cache with fresh response
        const clone = response.clone();
        caches.open(CACHE_NAME).then(cache => cache.put(event.request, clone));
        return response;
      })
      .catch(() => caches.match(event.request))
  );
});

// The encryption key, stored by the app (src/utils/crypto.js). Null if there
// is none. Must not create the database, or the app would find it empty.
function loadKey() {
  return new Promise((resolve) => {
    const open = indexedDB.open('stuf-crypto', 1);
    open.onupgradeneeded = () => open.transaction.abort();
    open.onerror = (event) => { event.preventDefault(); resolve(null); };
    open.onsuccess = () => {
      const db = open.result;
      const get = db.transaction('keys', 'readonly').objectStore('keys').get('encryption-key');
      get.onsuccess = () => { db.close(); resolve(get.result || null); };
      get.onerror = () => { db.close(); resolve(null); };
    };
  });
}

async function decryptTitle(base64) {
  try {
    const raw = await loadKey();
    if (!raw) return null;
    const key = await crypto.subtle.importKey('raw', raw, { name: 'AES-GCM' }, false, ['decrypt']);
    const bytes = Uint8Array.from(atob(base64), c => c.charCodeAt(0));
    const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: bytes.slice(0, 12) }, key, bytes.slice(12));
    return new TextDecoder().decode(plain);
  } catch {
    return null; // show the notification anyway, without the title
  }
}

// Push notifications
self.addEventListener('push', (event) => {
  event.waitUntil(showReminder(event.data?.json() || {}));
});

async function showReminder(data) {
  const title = data.title || 'stuf reminder';
  const options = {
    body: (data.titleEncrypted && await decryptTitle(data.titleEncrypted)) || data.body || 'A task needs your attention',
    icon: '/icon-192.png',
    badge: '/badge.png', // Android shows only its shape, in one colour
    tag: data.taskId || 'stuf-reminder',
    data: { taskId: data.taskId },
  };
  await self.registration.showNotification(title, options);
}

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  event.waitUntil(
    clients.matchAll({ type: 'window', includeUncontrolled: true }).then((windowClients) => {
      if (windowClients.length > 0) {
        return windowClients[0].focus();
      }
      return clients.openWindow('/');
    })
  );
});
