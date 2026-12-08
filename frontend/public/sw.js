/* CloudMask PWA service worker
 *
 * Strategy overview
 * - Pages (navigations, /, /app, /kiosk): network-first with a 3.5s timeout, falling back to the
 *   cached shell (ignoreSearch so /app?pair=123456 or /kiosk?x still resolves offline).
 * - /audio/* and /_next/static/* (immutable, content-hashed): cache-first.
 * - /ml/* and /worklets/* (opt-in local voice AI: Silero VAD model, ONNX Runtime WASM, capture
 *   worklet): cache-first in ML_CACHE, filled ON DEMAND only — never precached at install, so users
 *   who never enable the sensor download 0 bytes. Once cached, the AI boots fully offline.
 * - /uploads/* (clinic logos) and /icons/*, /manifest.json: stale-while-revalidate so the kiosk
 *   keeps its branding during Wi-Fi drops.
 * - /api/* and /ws/* are never intercepted.
 *
 * Versioning: bump CACHE_VERSION when the shell/precache list changes. The static + audio caches
 * have their own versions because their URLs are content-addressed; keeping them across deploys
 * means a long-running kiosk tab can still lazy-load chunks from the build it booted with.
 */
const CACHE_VERSION = "v5";
const PAGE_CACHE = `cloudmask-pages-${CACHE_VERSION}`;
const ASSET_CACHE = `cloudmask-assets-${CACHE_VERSION}`;
const STATIC_CACHE = "cloudmask-static-v1";
const AUDIO_CACHE = "cloudmask-audio-v1";
/**
 * On-demand only (NOT in the install precache). Versioned with the ONNX Runtime build served from
 * /ml/ort/<ortVersion>/ (ORT JS glue ↔ WASM ABI must match): bump together with WASM_BASE_URL in
 * AdaptiveVoiceSensor.ts and the `sync:ml` script, or when /ml/ or /worklets/ assets change. Older
 * cloudmask-ml-* caches (e.g. cloudmask-ml-v1 with the unversioned /ml/ort/) are deleted on
 * activate because they are not in KNOWN_CACHES.
 */
const ML_CACHE = "cloudmask-ml-ort-1.31.1-v2";
const KNOWN_CACHES = [PAGE_CACHE, ASSET_CACHE, STATIC_CACHE, AUDIO_CACHE, ML_CACHE];

const NETWORK_TIMEOUT_MS = 3500;
const STATIC_CACHE_MAX_ENTRIES = 300;

const PAGE_URLS = ["/", "/kiosk", "/app"];
const ASSET_URLS = [
  "/manifest.json",
  "/icons/icon.svg",
  "/icons/icon-maskable.svg",
  "/icons/icon-192.png",
  "/icons/icon-512.png",
  "/icons/apple-touch-icon.png",
];
const AUDIO_URLS = [
  ...[36, 40, 44, 48, 52, 56, 60, 64, 68, 72, 76, 80, 84].map((midi) => `/audio/piano/${midi}.mp3`),
  "/audio/demo/counseling_speech.mp3",
];

async function precacheEach(cacheName, urls) {
  const cache = await caches.open(cacheName);
  // Each URL is cached independently so one 404/timeout never aborts the whole install.
  await Promise.allSettled(
    urls.map(async (url) => {
      const res = await fetch(url, { cache: "reload" });
      if (res.ok) await cache.put(url, res);
    })
  );
}

self.addEventListener("install", (event) => {
  event.waitUntil(
    Promise.allSettled([
      precacheEach(PAGE_CACHE, PAGE_URLS),
      precacheEach(ASSET_CACHE, ASSET_URLS),
      precacheEach(AUDIO_CACHE, AUDIO_URLS),
    ])
  );
  // No automatic skipWaiting(): the page decides when to activate (see PwaRegister).
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      const keys = await caches.keys();
      await Promise.all(
        keys
          .filter((k) => k.startsWith("cloudmask-") && !KNOWN_CACHES.includes(k))
          .map((k) => caches.delete(k))
      );
      if (self.registration.navigationPreload) {
        try {
          await self.registration.navigationPreload.disable();
        } catch {
          // ignore
        }
      }
      await self.clients.claim();
    })()
  );
});

self.addEventListener("message", (event) => {
  if (event.data && event.data.type === "SKIP_WAITING") {
    self.skipWaiting();
  }
});

async function trimCache(cacheName, maxEntries) {
  const cache = await caches.open(cacheName);
  const keys = await cache.keys();
  if (keys.length <= maxEntries) return;
  await Promise.all(keys.slice(0, keys.length - maxEntries).map((k) => cache.delete(k)));
}

async function fetchWithTimeout(request, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(request, { signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

function shellPathFor(pathname) {
  if (pathname === "/kiosk" || pathname.startsWith("/kiosk/")) return "/kiosk";
  if (pathname === "/app" || pathname.startsWith("/app/")) return "/app";
  return "/";
}

async function networkFirstPage(request) {
  const url = new URL(request.url);
  const cache = await caches.open(PAGE_CACHE);
  try {
    const res = await fetchWithTimeout(request, NETWORK_TIMEOUT_MS);
    if (res.ok && res.type === "basic") {
      // Store under the search-less shell path so query variants share one entry.
      const shell = shellPathFor(url.pathname);
      if (shell === url.pathname) {
        await cache.put(shell, res.clone());
      }
    }
    return res;
  } catch (err) {
    const cached =
      (await cache.match(request, { ignoreSearch: true })) ||
      (await cache.match(shellPathFor(url.pathname), { ignoreSearch: true })) ||
      (await caches.match(request, { ignoreSearch: true }));
    if (cached) return cached;
    throw err;
  }
}

/**
 * @param {FetchEvent} [event] When given (large /ml/ + /worklets/ assets), the network response is
 *   returned IMMEDIATELY and res.clone() is stored in the background via event.waitUntil(), so the
 *   page can stream-compile the ~15 MB WASM instead of waiting for the whole body to hit the cache.
 */
async function cacheFirst(request, cacheName, maxEntries, event) {
  const cache = await caches.open(cacheName);
  const cached = await cache.match(request);
  if (cached) return cached;
  const res = await fetch(request);
  if (res.ok && res.type === "basic") {
    const store = cache
      .put(request, res.clone())
      .then(() => {
        if (maxEntries) void trimCache(cacheName, maxEntries);
      })
      .catch(() => undefined);
    if (event) {
      event.waitUntil(store);
    } else {
      await store;
    }
  }
  return res;
}

async function staleWhileRevalidate(request, cacheName) {
  const cache = await caches.open(cacheName);
  const cached = await cache.match(request, { ignoreSearch: true });
  const network = fetchWithTimeout(request, NETWORK_TIMEOUT_MS)
    .then(async (res) => {
      if (res.ok && res.type === "basic") await cache.put(request, res.clone());
      return res;
    })
    .catch(() => undefined);
  if (cached) return cached;
  const res = await network;
  if (res) return res;
  return new Response("", { status: 504, statusText: "Offline" });
}

self.addEventListener("fetch", (event) => {
  const { request } = event;
  if (request.method !== "GET") return;

  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname.startsWith("/api/") || url.pathname.startsWith("/ws/")) return;
  // Range requests (media seeking) bypass the cache; Cache API can't satisfy partial content.
  if (request.headers.has("range")) return;

  if (url.pathname.startsWith("/_next/static/")) {
    event.respondWith(cacheFirst(request, STATIC_CACHE, STATIC_CACHE_MAX_ENTRIES));
    return;
  }
  if (url.pathname.startsWith("/audio/")) {
    event.respondWith(cacheFirst(request, AUDIO_CACHE));
    return;
  }
  if (url.pathname.startsWith("/ml/") || url.pathname.startsWith("/worklets/")) {
    event.respondWith(cacheFirst(request, ML_CACHE, undefined, event));
    return;
  }
  if (
    url.pathname.startsWith("/uploads/") ||
    url.pathname.startsWith("/icons/") ||
    url.pathname === "/manifest.json"
  ) {
    event.respondWith(staleWhileRevalidate(request, ASSET_CACHE));
    return;
  }

  // React Server Component payloads share the page pathname (/kiosk?_rsc=...) but are NOT HTML;
  // they must never be stored as, or answered with, the cached HTML shell.
  const isRsc = request.headers.has("rsc") || url.searchParams.has("_rsc");
  const acceptsHtml = (request.headers.get("accept") || "").includes("text/html");
  const isPage =
    !isRsc &&
    (request.mode === "navigate" ||
      (acceptsHtml &&
        (PAGE_URLS.includes(url.pathname) ||
          url.pathname.startsWith("/kiosk") ||
          url.pathname.startsWith("/app"))));
  if (isPage) {
    event.respondWith(networkFirstPage(request));
    return;
  }

  // Everything else same-origin (RSC payloads, favicon, etc.): network with exact-match fallback.
  event.respondWith(
    fetchWithTimeout(request, NETWORK_TIMEOUT_MS).catch(async (err) => {
      const cached = await caches.match(request, { ignoreSearch: !isRsc });
      if (cached) return cached;
      throw err;
    })
  );
});
