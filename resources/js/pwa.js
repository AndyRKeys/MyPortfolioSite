// Installable app (#549): registers the service worker and owns the install
// prompt. Loaded by the head block on every page; no exports.
//
// The app is for the owner (D9): public pages never show an install prompt,
// and the "Install app" button on Settings → This device is the only one.
// The browser's offer can arrive before any page script runs, so this file
// (loaded in the head) keeps it and fills that card itself.

// ── Service worker registration
// error-logger.js reports every console.warn to /api/debug/client-errors. A
// browser that refuses service workers on purpose (privacy mode, workers turned
// off, a policy, an insecure page) would do that on every page view, so those
// go to console.info, which it doesn't capture. A genuine failure (network, a
// script error in sw.js, a 404) still warns: once per page load.
var SW_REFUSALS = ['SecurityError', 'NotSupportedError', 'InvalidStateError'];

function isServiceWorkerRefusal(err) {
    var name = err && err.name;
    var message = String((err && err.message) || '');
    return SW_REFUSALS.indexOf(name) !== -1 || /operation is insecure/i.test(message);
}

function onRegisterFailed(err) {
    if (isServiceWorkerRefusal(err)) {
        console.info('[pwa] service worker not available — ' + ((err && err.name) || 'Error') + ': ' + ((err && err.message) || ''));
    } else {
        console.warn('[pwa] service worker registration failed — ' + (err && err.message));
    }
}

try {
    if ('serviceWorker' in navigator && window.isSecureContext && navigator.serviceWorker) {
        navigator.serviceWorker.register('/sw.js', { scope: '/' }).catch(onRegisterFailed);
    }
} catch (err) {
    // Reading navigator.serviceWorker, or register() itself, can throw at once
    onRegisterFailed(err);
}

// ── Install prompt
var isAdminPage = location.pathname === '/admin' || location.pathname.indexOf('/admin/') === 0;
var savedPrompt = null;
var installState = null;   // 'installed' | 'dismissed' once known, else from savedPrompt

var INSTALL_TEXT = {
    installed: "Installed — you're using the app.",
    ready: 'Ready to install on this device.',
    dismissed: "Not installed — you can install it from Chrome's menu.",
    unavailable: "To install, open this page in Chrome on your phone, or use your browser's Install option."
};

function isStandalone() {
    return Boolean(window.matchMedia && window.matchMedia('(display-mode: standalone)').matches);
}

function currentInstallState() {
    if (isStandalone()) return 'installed';
    if (installState) return installState;
    return savedPrompt ? 'ready' : 'unavailable';
}

// Settings → This device: one status line, and the button only while an offer is open
function renderInstallCard() {
    var status = document.getElementById('install-status');
    var actions = document.getElementById('install-actions');
    if (!status || !actions) return;
    var state = currentInstallState();
    status.textContent = INSTALL_TEXT[state];
    actions.hidden = state !== 'ready';
}

function onInstallClick() {
    var prompt = savedPrompt;
    savedPrompt = null;
    if (!prompt) { renderInstallCard(); return; }
    prompt.prompt();
    Promise.resolve(prompt.userChoice).then(function (choice) {
        var outcome = choice && choice.outcome;
        console.info('[pwa] install prompt answered — ' + outcome);
        installState = outcome === 'accepted' ? 'installed' : 'dismissed';
        renderInstallCard();
    }).catch(function (err) {
        console.warn('[pwa] install prompt failed — ' + (err && err.message));
        installState = 'dismissed';
        renderInstallCard();
    });
    renderInstallCard();
}

function setUpInstallCard() {
    var btn = document.getElementById('install-app-btn');
    if (btn) btn.addEventListener('click', onInstallClick);
    renderInstallCard();
}

if (isAdminPage) {
    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', setUpInstallCard, { once: true });
    } else {
        setUpInstallCard();
    }
}

window.addEventListener('beforeinstallprompt', function (event) {
    event.preventDefault();
    if (!isAdminPage) return;
    savedPrompt = event;
    installState = null;
    renderInstallCard();
});

window.addEventListener('appinstalled', function () {
    savedPrompt = null;
    installState = 'installed';
    renderInstallCard();
});
