// pib streams its events over SSE and revalidates every asset with an ETag, so
// the shell is the only thing that makes a dead tunnel paint. Navigation
// responses are not cached: one page per session URL would accumulate. Static
// responses are cached as they are fetched, so fonts and vendor files work
// offline too.
const CACHE = "pib-shell-2";
const SHELL = [
  "/",
  "/style.css",
  "/app.js",
  "/manifest.webmanifest",
  "/favicon.svg",
  "/vendor/marked.js",
  "/vendor/highlight.min.js",
  "/vendor/katex.min.js",
  "/vendor/katex.min.css",
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(CACHE);
      await Promise.all(SHELL.map((url) => cache.add(url).catch(() => {})));
      await self.skipWaiting();
    })(),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      const names = await caches.keys();
      await Promise.all(names.filter((n) => n !== CACHE).map((n) => caches.delete(n)));
      await self.clients.claim();
    })(),
  );
});

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname.startsWith("/api/")) return;

  event.respondWith(
    (async () => {
      try {
        const res = await fetch(req);
        if (res.ok && req.mode !== "navigate") {
          const cache = await caches.open(CACHE);
          cache.put(req, res.clone());
        }
        return res;
      } catch {
        const cached = await caches.match(req, { ignoreSearch: true });
        if (cached) return cached;
        if (req.mode === "navigate") {
          const shell = await caches.match("/");
          if (shell) return shell;
        }
        return new Response("offline", { status: 503, headers: { "content-type": "text/plain" } });
      }
    })(),
  );
});
