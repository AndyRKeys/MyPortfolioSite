// Installable app (#549): registers the service worker and owns the install
// prompt. Loaded by the head block on every page; no exports.
//
// The app is for the owner (D9): public pages never show an install prompt,
// and the admin dashboard's "Install app" button is the only one.

// ── Service worker registration
if ('serviceWorker' in navigator && window.isSecureContext) {
    navigator.serviceWorker.register('/sw.js', { scope: '/' }).catch(function (err) {
        console.warn('[pwa] service worker registration failed — ' + (err && err.message));
    });
}

// ── Install prompt
var isAdminPage = location.pathname === '/admin' || location.pathname.indexOf('/admin/') === 0;
var savedPrompt = null;

function isStandalone() {
    return window.matchMedia && window.matchMedia('(display-mode: standalone)').matches;
}

function installButton() {
    return document.getElementById('install-app-btn');
}

function hideButton() {
    var btn = installButton();
    if (btn) btn.hidden = true;
}

function onInstallClick() {
    var prompt = savedPrompt;
    savedPrompt = null;
    hideButton();
    if (!prompt) return;
    prompt.prompt();
    prompt.userChoice.then(function (choice) {
        console.info('[pwa] install prompt answered — ' + (choice && choice.outcome));
    }).catch(function () {});
}

function showButton() {
    var btn = installButton();
    if (!btn || !savedPrompt || isStandalone()) return;
    btn.hidden = false;
    btn.addEventListener('click', onInstallClick, { once: true });
}

window.addEventListener('beforeinstallprompt', function (event) {
    event.preventDefault();
    if (!isAdminPage) return;
    savedPrompt = event;
    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', showButton, { once: true });
    } else {
        showButton();
    }
});

window.addEventListener('appinstalled', function () {
    savedPrompt = null;
    hideButton();
});
