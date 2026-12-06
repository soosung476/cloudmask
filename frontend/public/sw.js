const CACHE_NAME = "cloudmask-pwa-v2";
const PRECACHE_URLS = [
  "/",
  "/kiosk",
  "/app",
  "/manifest.json",
  "/audio/piano/36.mp3",
  "/audio/piano/40.mp3",
  "/audio/piano/44.mp3",
  "/audio/piano/48.mp3",
  "/audio/piano/52.mp3",
  "/audio/piano/56.mp3",
  "/audio/piano/60.mp3",
  "/audio/piano/64.mp3",
  "/audio/piano/68.mp3",
  "/audio/piano/72.mp3",
  "/audio/piano/76.mp3",
  "/audio/piano/80.mp3",
  "/audio/piano/84.mp3",
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(PRECACHE_URLS).catch(() => {}))
  );
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k)))
    )
  );
  self.clients.claim();
});

self.addEventListener("fetch", (event) => {
  if (event.request.method !== "GET") return;
  const url = new URL(event.request.url);
  if (url.pathname.startsWith("/api/") || url.pathname.startsWith("/ws/")) return;

  event.respondWith(
    fetch(event.request)
      .then((response) => {
        if (response.ok && url.origin === self.location.origin) {
          const copy = response.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(event.request, copy));
        }
        return response;
      })
      .catch(() => caches.match(event.request))
  );
});
