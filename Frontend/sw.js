const CACHE_NAME = 'pez-gordo-pos-v8';
const ARCHIVOS_ESTATICOS = [
  './',
  './index.html',
  './dashboard.html',
  './manifest.json',
  './assets/icons/logo.png',
  './assets/icons/Fondo.jpeg',
  './assets/js/xlsx.full.min.js'
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => {
      return cache.addAll(ARCHIVOS_ESTATICOS);
    })
  );
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) => {
      return Promise.all(
        keys
          .filter((key) => key !== CACHE_NAME)
          .map((key) => caches.delete(key))
      );
    })
  );
  self.clients.claim();
});

self.addEventListener('fetch', (event) => {
  if (event.request.method !== 'GET') return;

  const url = new URL(event.request.url);

  // Nunca interceptar llamadas al API externo de la nube
  if (url.origin !== self.location.origin) return;

  // Para páginas HTML, intentar red primero y caer a caché si no hay señal
  if (event.request.mode === 'navigate' || url.pathname.endsWith('.html')) {
    event.respondWith(
      fetch(event.request)
        .then((respuestaRed) => {
          const copia = respuestaRed.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(event.request, copia));
          return respuestaRed;
        })
        .catch(() => caches.match(event.request).then((res) => res || caches.match('./index.html')))
    );
    return;
  }

  // Para recursos estáticos (imágenes, manifest, js), servir desde caché y actualizar en segundo plano
  event.respondWith(
    caches.match(event.request).then((cacheada) => {
      const redPromesa = fetch(event.request)
        .then((respuestaRed) => {
          if (respuestaRed && respuestaRed.status === 200) {
            const copia = respuestaRed.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put(event.request, copia));
          }
          return respuestaRed;
        })
        .catch(() => cacheada);

      return cacheada || redPromesa;
    })
  );
});