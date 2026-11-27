// This Source Code Form is subject to the terms of the Mozilla Public License, v. 2.0. If a copy of the MPL was not distributed with this file, You can obtain one at https://mozilla.org/MPL/2.0/.
// Service worker: app disponible sin conexión + última respuesta de la API. La versión sale de version.js.
importScripts('version.js');
const SHELL_CACHE = `secop-shell-${self.APP_VERSION}`;
const API_CACHE = 'secop-api-v1';
const NETWORK_TIMEOUT_MS = 4000;
const SHELL_URLS = [
  './', './index.html', './styles.css', './ios.css', './app.js', './update.js', './version.js', './manifest.webmanifest',
  './icons/icon.svg', './icons/icon-192.png', './icons/icon-512.png',
  './icons/icon-maskable-512.png', './icons/apple-touch-icon.png',
];

self.addEventListener('install', event => {
  event.waitUntil((async () => {
    // cache: 'reload' evita que GitHub Pages devuelva una copia vieja de la caché HTTP.
    const shell = await caches.open(SHELL_CACHE);
    await shell.addAll(SHELL_URLS.map(url => new Request(url, { cache: 'reload' })));
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    const names = await caches.keys();
    await Promise.all(names
      .filter(n => n.startsWith('secop-') && n !== SHELL_CACHE && n !== API_CACHE)
      .map(n => caches.delete(n)));
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', event => {
  const { request } = event;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  if (url.hostname === 'www.datos.gov.co') { event.respondWith(api(request, event)); return; }
  if (url.origin !== self.location.origin) return;
  // La comprobación de actualización (version.js?t=…) debe ir siempre a la red.
  if (url.pathname.endsWith('/version.js') && url.search) return;
  event.respondWith(request.mode === 'navigate'
    ? networkFirst(request, event)
    : staleWhileRevalidate(request, event));
});

// API: red primero, caché si no hay conexión
async function api(request, event) {
  const cache = await caches.open(API_CACHE);
  try {
    const response = await fetch(request);
    if (response.ok) event.waitUntil(cache.put(request, response.clone()));
    return response;
  } catch (error) {
    return (await cache.match(request)) || new Response('{"message":"Sin conexión y sin caché para esta consulta"}',
      { status: 503, headers: { 'Content-Type': 'application/json' } });
  }
}

async function networkFirst(request, event) {
  const cache = await caches.open(SHELL_CACHE);
  try {
    const response = await Promise.race([
      fetch(request),
      new Promise((_, reject) => setTimeout(reject, NETWORK_TIMEOUT_MS)),
    ]);
    if (response.ok) event.waitUntil(cache.put(request, response.clone()));
    return response;
  } catch (error) {
    return (await cache.match(request, { ignoreSearch: true }))
      || (await cache.match('./index.html'))
      || Response.error();
  }
}

async function staleWhileRevalidate(request, event) {
  const cache = await caches.open(SHELL_CACHE);
  const cached = await cache.match(request, { ignoreSearch: true });
  const update = fetch(request).then(response => {
    if (response.ok) cache.put(request, response.clone());
    return response;
  });
  if (cached) {
    event.waitUntil(update.catch(() => {}));
    return cached;
  }
  return update;
}
