// cache-bust-20261129-screen3-frontend-v74
// WaitMate India — Service Worker
const CACHE_NAME = 'waitmate-v20261129-screen3-frontend-v74';

// Shell files that must ALWAYS be fetched fresh from the network so stale,
// broken builds can never be served from cache after a deploy.
const SHELL_URLS = ['/', '/index.html', '/app.js', '/style.css'];

function isShell(urlPath) {
  return urlPath === '/' || urlPath === '/index.html' || urlPath === '/app.js' || urlPath === '/style.css';
}

self.addEventListener('install', (event) => {
  // Activate the new worker immediately so old broken versions never linger.
  event.waitUntil(self.skipWaiting());
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      // Force-purge EVERY old cache on activate so no stale asset survives.
      const keys = await caches.keys();
      await Promise.all(keys.map((k) => caches.delete(k)));
      // Take control of all open clients immediately.
      await self.clients.claim();
    })()
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  let pathname = '';
  try { pathname = new URL(req.url).pathname; } catch (e) {}

  // Live data (API) and non-GET requests must NEVER be served from cache.
  if (req.method !== 'GET' || pathname.startsWith('/api/')) {
    event.respondWith(fetch(req).catch(() => caches.match(req)));
    return;
  }

  // Network-first for the HTML shell and app.js: browsers never load stale
  // broken versions of index.html or app.js. Fall back to cache only when
  // the network is unavailable.
  if (isShell(pathname)) {
    event.respondWith(
      fetch(req).then((res) => {
        if (res && res.status === 200) {
          caches.open(CACHE_NAME).then((cache) => cache.put(req, res.clone()));
        }
        return res;
      }).catch(() => caches.match(req))
    );
    return;
  }

  // Cache-first for static assets (logos, CSS, images) with network refresh.
  event.respondWith(
    caches.open(CACHE_NAME).then((cache) =>
      cache.match(req).then((cached) => {
        const network = fetch(req).then((res) => {
          if (res && res.status === 200) cache.put(req, res.clone());
          return res;
        }).catch(() => cached);
        return cached || network;
      })
    )
  );
});

// Handle push messages from the app
self.addEventListener('push', (event) => {
  const data = event.data ? event.data.json() : {};
  const title = data.title || 'WaitMate India 🇮🇳';
  const options = {
    body: data.body || 'Your table update is ready.',
    icon: data.icon || '/logo.png?v=2',
    badge: data.badge || '/logo.png?v=2',
    tag: data.tag || 'waitmate-queue',
    renotify: true,
    vibrate: [200, 100, 200, 100, 400],
    data: { url: data.url || '/' },
    actions: data.actions || []
  };
  event.waitUntil(self.registration.showNotification(title, options));
});

// Handle notification click — focus or open the app
self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const data = event.notification.data || {};
  const url = data.url || '/';
  const accessToken = data.access_token || '';
  const ticketId = data.ticket_id || '';

  // Action buttons carry the diner's access token as the x-access-token header
  // (never in the URL). The token lives only in notification data.
  // Returns 'ok' | '401' | '409' | 'fail' so the caller can surface a result.
  async function performQueueAction(action) {
    if (!ticketId || !accessToken) return 'fail';
    try {
      const res = await fetch('/api/queue/action', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-access-token': accessToken
        },
        body: JSON.stringify({ ticket_id: ticketId, action })
      });
      if (res.status === 401) return '401';
      if (res.status === 409) return '409';
      return res.ok ? 'ok' : 'fail';
    } catch (e) {
      // Best-effort; the pass will sync on next open.
      console.warn('Notification action failed:', action, e);
      return 'fail';
    }
  }

  async function showResultNotification(outcome) {
    const ok = outcome === 'ok';
    await self.registration.showNotification(
      ok ? 'Updated' : "Couldn't update. Open WaitMate",
      {
        body: ok
          ? 'Your request was sent to the host stand.'
          : 'Open WaitMate to check your pass and try again.',
        icon: '/logo.png?v=2',
        badge: '/logo.png?v=2',
        tag: 'waitmate-action-result',
        renotify: true
      }
    ).catch(() => { /* notifications may not be permitted */ });
  }

  // Focus/reopen the app so the pass reflects the new state.
  async function focusOrOpenApp() {
    const clientList = await clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const client of clientList) {
      if ('focus' in client) { return client.focus(); }
    }
    if (clients.openWindow) return clients.openWindow(url);
  }

  if (event.action === 'dismiss') {
    // Dismiss closes the notification only; no server call is made.
    return;
  }
  if (event.action === 'arrived') {
    event.waitUntil((async () => {
      const outcome = await performQueueAction('arrived');
      await showResultNotification(outcome);
      await focusOrOpenApp();
    })());
    return;
  }
  if (event.action === 'late') {
    event.waitUntil((async () => {
      const outcome = await performQueueAction('delay');
      await showResultNotification(outcome);
      await focusOrOpenApp();
    })());
    return;
  }

  // Default: open/focus the app
  event.waitUntil(
    clients.matchAll({ type: 'window', includeUncontrolled: true }).then((clientList) => {
      for (const client of clientList) {
        if ('focus' in client) return client.focus();
      }
      if (clients.openWindow) return clients.openWindow(url);
    })
  );
});

// Handle messages from the main thread
self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'SKIP_WAITING') {
    self.skipWaiting();
  }
});
