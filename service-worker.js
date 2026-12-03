/* Artist Level Up V101 PWA worker. Network-only by design: never cache account, payment, feed or private data. */
const ALU_SW_VERSION = "v101-pwa-1";
self.addEventListener("install", (event) => {
  event.waitUntil(self.skipWaiting());
});
self.addEventListener("activate", (event) => {
  event.waitUntil(self.clients.claim());
});
self.addEventListener("fetch", (event) => {
  const request = event.request;
  if (request.method !== "GET" || new URL(request.url).origin !== self.location.origin) return;
  // Keep requests online and fresh. No sensitive or user-specific response is stored.
});
