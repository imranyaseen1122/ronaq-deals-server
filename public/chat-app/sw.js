"use strict";
const CACHE = "ronaq-chat-v33";
const SHELL = ["./", "./index.html", "./download.html", "./manifest.webmanifest", "./icon.svg", "./logo.png", "./favicon.png", "./icon-192.png", "./icon-512.png"];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE).then((cache) => cache.addAll(SHELL)).then(() => self.skipWaiting())
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", (event) => {
  const url = new URL(event.request.url);
  // Never cache API calls: messages must always come from the server.
  if (url.pathname.includes("/api/") || event.request.method !== "GET") return;
  // Cache-first for the app shell (kam data): opening the app does not
  // re-download the page. A fresh copy is fetched in the background and
  // used next time; a new service worker version replaces the cache.
  event.respondWith(
    caches.match(event.request).then((hit) => {
      const refresh = fetch(event.request)
        .then((res) => {
          if (res.ok && url.origin === self.location.origin) {
            const copy = res.clone();
            caches.open(CACHE).then((cache) => cache.put(event.request, copy));
          }
          return res;
        })
        .catch(() => hit || caches.match("./index.html"));
      return hit || refresh;
    })
  );
});
