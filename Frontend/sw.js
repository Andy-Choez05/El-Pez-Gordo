const CACHE_NAME = 'pez-gordo-pos-v2026-12-18-final';

const ASSETS_ESTATICOS = [
    './',
    './index.html',
    './manifest.json',
    './assets/icons/logo.png',
    './assets/icons/Fondo.jpeg'
];

self.addEventListener('install', (event) => {
    event.waitUntil(
        caches.open(CACHE_NAME).then((cache) => cache.addAll(ASSETS_ESTATICOS))
    );
    self.skipWaiting();
});

self.addEventListener('activate', (event) => {
    event.waitUntil(
        caches.keys().then((keys) =>
            Promise.all(
                keys
                    .filter((key) => key !== CACHE_NAME)
                    .map((key) => caches.delete(key))
            )
        )
    );
    self.clients.claim();
});

self.addEventListener('fetch', (event) => {
    const req = event.request;
    if (req.method !== 'GET') return;

    const url = new URL(req.url);

    // Nunca cachear peticiones a la API externa (Render) ni rutas dinámicas
    if (url.origin !== self.location.origin || url.pathname.startsWith('/api/')) {
        return;
    }

    // HTML / navegación: red primero con respaldo en caché (evita quedarte atascado en HTML viejo)
    if (req.mode === 'navigate' || url.pathname.endsWith('.html')) {
        event.respondWith(
            fetch(req)
                .then((resp) => {
                    if (resp && resp.ok) {
                        const copia = resp.clone();
                        caches.open(CACHE_NAME).then((cache) => cache.put(req, copia));
                    }
                    return resp;
                })
                .catch(() => caches.match(req).then((cached) => cached || caches.match('./index.html')))
        );
        return;
    }

    // Imágenes, manifest y estáticos: caché primero, luego red
    event.respondWith(
        caches.match(req).then((cached) => {
            if (cached) return cached;
            return fetch(req).then((resp) => {
                if (resp && resp.ok) {
                    const copia = resp.clone();
                    caches.open(CACHE_NAME).then((cache) => cache.put(req, copia));
                }
                return resp;
            });
        })
    );
});