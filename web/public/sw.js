const CACHE_NAME = "app-shell-v1";
const BRANDING_CACHE = "branding-v1";

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches
      .open(CACHE_NAME)
      .then((cache) => cache.addAll(["/"]))
      .catch(() => undefined)
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((key) => key !== CACHE_NAME && key !== BRANDING_CACHE)
            .map((key) => caches.delete(key)),
        ),
      )
      .then(() => self.clients.claim()),
  );
});

self.addEventListener("fetch", (event) => {
  const { request } = event;
  if (request.method !== "GET") {
    return;
  }

  const url = new URL(request.url);
  if (url.origin !== self.location.origin) {
    return;
  }

  // Never cache auth, TOTP secrets/codes, or admin endpoints.
  if (
    url.pathname.startsWith("/api/auth/") ||
    url.pathname.startsWith("/api/totp") ||
    url.pathname.startsWith("/api/admin/")
  ) {
    return;
  }

  // Branding metadata, manifest, favicon, and icons: network-first with cache fallback.
  if (
    url.pathname === "/api/branding" ||
    url.pathname.startsWith("/api/branding/") ||
    url.pathname === "/manifest.webmanifest" ||
    url.pathname === "/favicon.ico"
  ) {
    event.respondWith(
      fetch(request)
        .then((response) => {
          if (response.ok) {
            const copy = response.clone();
            void caches.open(BRANDING_CACHE).then((cache) => cache.put(request, copy));
          }
          return response;
        })
        .catch(async () => {
          const cached = await caches.match(request);
          return cached || Response.error();
        }),
    );
    return;
  }

  // Do not cache any other /api/ path.
  if (url.pathname.startsWith("/api/")) {
    return;
  }

  // App shell navigation requests: network-first, fallback to cached index.
  if (request.mode === "navigate") {
    event.respondWith(
      fetch(request)
        .then((response) => {
          if (response.ok) {
            const copy = response.clone();
            void caches.open(CACHE_NAME).then((cache) => cache.put("/", copy));
          }
          return response;
        })
        .catch(async () => {
          const cached = await caches.match("/");
          return cached || Response.error();
        }),
    );
    return;
  }

  // Static assets (JS, CSS, fonts, etc.): network-first with cache fallback.
  event.respondWith(
    fetch(request)
      .then((response) => {
        if (response.ok) {
          const copy = response.clone();
          void caches.open(CACHE_NAME).then((cache) => cache.put(request, copy));
        }
        return response;
      })
      .catch(async () => {
        const cached = await caches.match(request);
        return cached || Response.error();
      }),
  );
});

self.addEventListener("message", (event) => {
  if (event.data && event.data.type === "CLEAR_BRANDING_CACHE") {
    void caches.delete(BRANDING_CACHE);
  }
});
