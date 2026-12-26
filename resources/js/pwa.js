// Installable app (#549): registers the service worker on every page.
// Loaded by the head block on every page; no exports.

// ── Service worker registration
if ('serviceWorker' in navigator && window.isSecureContext) {
    navigator.serviceWorker.register('/sw.js', { scope: '/' }).catch(function (err) {
        console.warn('[pwa] service worker registration failed — ' + (err && err.message));
    });
}
