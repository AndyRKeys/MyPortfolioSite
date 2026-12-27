// Tombstone service worker (#549): serve this at /sw.js only after rolling
// back to a commit from before #549 (docs/RUNBOOK.md §14). Browsers that still
// run the old worker fetch /sw.js on their next visit, install this one, and
// it removes the site's caches, unregisters itself and reloads open pages, so
// they load straight from the network again. It has no fetch handler.
self.addEventListener('install', () => {
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const ours = (await caches.keys()).filter((name) => name.startsWith('portfolio-'));
    await Promise.all(ours.map((name) => caches.delete(name)));
    await self.registration.unregister();
    for (const client of await self.clients.matchAll({ type: 'window' })) {
      client.navigate(client.url);
    }
  })());
});
