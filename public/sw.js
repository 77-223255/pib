// pib serves every asset with `cache-control: no-store` and streams events over
// SSE, so nothing here is cached: this worker only lets Chrome on Android offer
// the page as an app, and every request goes to the network untouched.
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim()));
self.addEventListener("fetch", () => {});
