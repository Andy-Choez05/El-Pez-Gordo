const CACHE_NAME = 'pez-gordo-pos-v3';
const ARCHIVOS_ESTATICOS = [
    './',
    './index.html',
    './dashboard.html',
    './manifest.json'
];

self.addEventListener('install', (event) => {
    event.waitUntil(
        caches.open(CACHE_NAME)
            .then((cache) => cache.addAll(ARCHIVOS_ESTATICOS))
            .then(() => self.skipWaiting())
    );
});

self.addEventListener('activate', (event) => {
    event.waitUntil(
        caches.keys()
            .then((keys) =>
                Promise.all(
                    keys
                        .filter((key) => key !== CACHE_NAME)
                        .map((key) => caches.delete(key))
                )
            )
            .then(() => self.clients.claim())
    );
});

self.addEventListener('fetch', (event) => {
    if (event.request.method !== 'GET') return;

    const url = new URL(event.request.url);
    if (url.origin !== self.location.origin) return;

    event.respondWith(
        fetch(event.request)
            .then((response) => {
                if (response && response.status === 200) {
                    const copia = response.clone();
                    caches.open(CACHE_NAME).then((cache) => cache.put(event.request, copia));
                }
                return response;
            })
            .catch(async () => {
                const exacto = await caches.match(event.request, { ignoreSearch: true });
                if (exacto) return exacto;
                if (event.request.mode === 'navigate') {
                    return url.pathname.includes('dashboard')
                        ? caches.match('./dashboard.html')
                        : caches.match('./index.html');
                }
            })
    );
});