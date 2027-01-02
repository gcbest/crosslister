// Minimal offline fallback Service Worker for Crosslister.
// Only caches the self-contained /offline.html page and /icon.svg.
// Never caches /api/* responses, photos, auth state, or app code.

const CACHE_NAME = 'crosslister-offline-v2';
const OFFLINE_URL = '/offline.html';
const ICON_URL = '/icon.svg';
const NAV_TIMEOUT_MS = 5000;

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(CACHE_NAME)
      .then((cache) => cache.addAll([OFFLINE_URL, ICON_URL]))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((key) => key.startsWith('crosslister-offline-') && key !== CACHE_NAME)
            .map((key) => caches.delete(key)),
        ),
      )
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;

  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;

  if (request.mode === 'navigate') {
    event.respondWith(
      (async () => {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), NAV_TIMEOUT_MS);
        try {
          const response = await fetch(request, { signal: controller.signal });
          clearTimeout(timer);
          return response;
        } catch {
          clearTimeout(timer);
          const cached = await caches.match(OFFLINE_URL);
          if (cached) return cached;
          return new Response(
            '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Crosslister</title><body style="font-family:sans-serif;text-align:center;padding:40px 20px"><h1>Can\'t Reach Crosslister</h1><p>Check your internet connection and try again.</p></body>',
            { status: 503, headers: { 'Content-Type': 'text/html; charset=utf-8' } },
          );
        }
      })(),
    );
    return;
  }

  if (url.pathname === ICON_URL) {
    event.respondWith(
      fetch(request).catch(async () => {
        const cached = await caches.match(ICON_URL);
        return cached || Response.error();
      }),
    );
  }
});

self.addEventListener('push', (event) => {
  let payload = {
    title: 'Crosslister',
    body: 'Action required in Crosslister.',
    url: '/#/',
    tag: 'crosslister:alert',
    severity: 'urgent',
  };
  if (event.data) {
    try {
      const parsed = event.data.json();
      if (parsed && typeof parsed === 'object') {
        payload = {
          title: typeof parsed.title === 'string' && parsed.title ? parsed.title : payload.title,
          body: typeof parsed.body === 'string' && parsed.body ? parsed.body : payload.body,
          url: typeof parsed.url === 'string' && parsed.url ? parsed.url : payload.url,
          tag: typeof parsed.tag === 'string' && parsed.tag ? parsed.tag : payload.tag,
          severity: parsed.severity === 'warning' ? 'warning' : 'urgent',
        };
      }
    } catch {
      const text = event.data.text();
      if (text) payload.body = text;
    }
  }

  event.waitUntil(
    self.registration.showNotification(payload.title, {
      body: payload.body,
      icon: ICON_URL,
      badge: ICON_URL,
      tag: payload.tag,
      renotify: true,
      requireInteraction: payload.severity === 'urgent',
      data: { url: payload.url },
    }),
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const targetUrl =
    event.notification.data && typeof event.notification.data.url === 'string'
      ? event.notification.data.url
      : '/#/';

  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((windowClients) => {
      for (const client of windowClients) {
        if (new URL(client.url).origin === self.location.origin) {
          return client.focus().then((focused) => {
            if (focused && 'navigate' in focused) return focused.navigate(targetUrl).catch(() => focused);
            return focused;
          });
        }
      }
      return self.clients.openWindow(targetUrl);
    }),
  );
});
