// LawOffice OS Service Worker — Strict Public Assets Only Allowlist (T04)
// Refresh the public offline shell on installation of the two-mode interface.
const CACHE_NAME = "lawoffice-public-v3";

const STATIC_ALLOWLIST = [
  "/offline.html",
  "/manifest.webmanifest",
  "/icons/icon.svg",
  "/icons/icon-192.png",
  "/icons/icon-512.png",
  "/icons/icon-maskable.png",
  "/icons/apple-touch-icon.png",
  "/icons/favicon-32.png",
  "/icons/favicon-16.png",
  "/icons/favicon.ico",
  "/fonts/noto-sans-arabic-400.woff2",
  "/fonts/noto-sans-arabic-latin.woff2"
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => {
      return cache.addAll(STATIC_ALLOWLIST);
    }).then(() => self.skipWaiting())
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys().then((keys) => {
      // 1. Delete old application caches (lawoffice-public-*)
      const deleteOldCaches = Promise.all(
        keys
          .filter((key) => key.startsWith("lawoffice-public-") && key !== CACHE_NAME)
          .map((key) => caches.delete(key))
      );

      // 2. Inspect retained/current cache and purge any entry whose URL pathname is not in STATIC_ALLOWLIST
      const purgeStaleEntries = caches.open(CACHE_NAME).then((cache) => {
        return cache.keys().then((requests) => {
          return Promise.all(
            requests.map((request) => {
              const url = new URL(request.url);
              if (!STATIC_ALLOWLIST.includes(url.pathname)) {
                return cache.delete(request);
              }
              return Promise.resolve(false);
            })
          );
        });
      });

      return Promise.all([deleteOldCaches, purgeStaleEntries]);
    }).then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", (event) => {
  const url = new URL(event.request.url);

  // STRICT ZERO-TRUST: Ignore non-same-origin requests
  if (url.origin !== self.location.origin) {
    return;
  }

  // STRICT ZERO-TRUST: Never intercept or cache non-GET requests
  if (event.request.method !== "GET") {
    return;
  }

  // STRICT ZERO-TRUST: Never cache or intercept any API endpoints
  if (url.pathname.startsWith("/api/")) {
    return;
  }

  const offlineFallbackResponse = () =>
    caches.open(CACHE_NAME).then((cache) =>
      cache.match("/offline.html").then((cached) => {
        return (
          cached ||
          new Response("تعذر الاتصال بالخادم حالياً.", {
            status: 503,
            headers: { "Content-Type": "text/plain; charset=utf-8" },
          })
        );
      })
    );

  // STRICT ZERO-TRUST: Never cache authenticated home, auth, or sensitive pages
  if (
    url.pathname === "/" ||
    url.pathname.startsWith("/login") ||
    url.pathname.startsWith("/verify") ||
    url.pathname === "/settings" ||
    url.pathname.startsWith("/settings/") ||
    url.pathname === "/reports" ||
    url.pathname.startsWith("/reports/") ||
    url.pathname === "/imports" ||
    url.pathname.startsWith("/imports/")
  ) {
    // For navigational requests to these pages, allow network fetch with offline fallback
    if (event.request.mode === "navigate") {
      event.respondWith(fetch(event.request).catch(offlineFallbackResponse));
    }
    return;
  }

  // Strictly enumerated public static asset matching
  if (STATIC_ALLOWLIST.includes(url.pathname)) {
    event.respondWith(
      caches.open(CACHE_NAME).then((cache) =>
        cache.match(event.request, { ignoreSearch: true }).then((cached) => {
          return cached || fetch(event.request);
        })
      )
    );
    return;
  }

  // Navigational HTML fallback for unlisted routes
  if (event.request.mode === "navigate") {
    event.respondWith(fetch(event.request).catch(offlineFallbackResponse));
  }
});
