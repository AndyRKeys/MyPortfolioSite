// Login page authentication handler — extracted from inline script to satisfy CSP script-src.
// Handles: passkey registration, email magic links, auto-verification from URL token.

// Version pin: keep in sync with admin/passkeys.js (#434).
import { startAuthentication } from '/resources/vendor/simplewebauthn-browser@7.4.0/index.js';
import { API_BASE } from './config.js';
import { isAdminSession } from './auth-utils.js';
import './safe-path.js'; // globalThis.PortfolioSafePath (#549)

function setMessage(msg, isError = false) {
    const el = document.getElementById('login-message');
    el.textContent = msg;
    el.style.color = isError ? 'var(--color-error)' : 'var(--color-success)';
}

// Where to go after logging in: the page that sent us here (?next=, set by the
// admin's login redirect), same-origin paths only, else the dashboard (#549).
// Read before the magic-link block clears the address bar.
const next = globalThis.PortfolioSafePath.nextFromLocation(location.search);

if (isAdminSession()) {
    location.replace(next);
}

// Auto-verify email magic link token from URL. New links carry it in the
// fragment (#566: never sent to the server, so never in access logs); links
// emailed before that change use ?token= and stay valid for their 15-min TTL.
const emailToken = new URLSearchParams(location.hash.slice(1)).get('token')
    || new URLSearchParams(location.search).get('token');
if (emailToken) {
    // Remove the token from the address bar and history before anything else
    // runs, so it can't leak via error reports, CSP reports or bookmarks (#567).
    history.replaceState(null, '', location.pathname);
    const statusEl = document.getElementById('verify-status');
    statusEl.style.display = '';
    statusEl.textContent = 'Verifying your login link…';

    // POST with the token in the body (#566) — keeps it out of URLs and logs.
    fetch(`${API_BASE}/auth/email/verify`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token: emailToken }),
    })
        .then(r => r.json().then(data => ({ ok: r.ok, data })))
        .then(({ ok, data }) => {
            if (!ok) throw new Error(data.error || 'Verification failed');
            localStorage.setItem('adminToken', data.token);
            location.replace(next);
        })
        .catch(err => {
            statusEl.textContent = err.message;
            statusEl.style.color = 'var(--color-error)';
        });
}

// Passkey sign-in
document.getElementById('passkey-btn').addEventListener('click', async () => {
    const btn = document.getElementById('passkey-btn');
    btn.disabled = true;
    btn.textContent = 'Waiting for passkey…';
    setMessage('');

    try {
        const startRes = await fetch(`${API_BASE}/auth/passkey/login/start`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({}),
        });
        const { options, session_key } = await startRes.json();

        const response = await startAuthentication(options);

        const finishRes = await fetch(`${API_BASE}/auth/passkey/login/finish`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ response, session_key }),
        });
        const data = await finishRes.json();
        if (!finishRes.ok) throw new Error(data.error || 'Authentication failed');

        localStorage.setItem('adminToken', data.token);
        location.replace(next);
    } catch (err) {
        if (err.name === 'NotAllowedError') {
            setMessage('Passkey sign-in was cancelled.', true);
        } else {
            setMessage(err.message || 'Sign-in failed. Try the magic link instead.', true);
        }
    } finally {
        btn.disabled = false;
        btn.textContent = 'Sign in with passkey';
    }
});

// Email magic link
document.getElementById('email-form').addEventListener('submit', async event => {
    event.preventDefault();
    const email = document.getElementById('email-input').value.trim();
    if (!email) return setMessage('Please enter your email.', true);

    const btn = event.target.querySelector('button[type="submit"]');
    btn.disabled = true;
    btn.textContent = 'Sending…';
    setMessage('');

    try {
        const res = await fetch(`${API_BASE}/auth/email/send`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ email }),
        });
        await res.json(); // consume body; backend returns { sent: true }
        setMessage('Check your inbox for the login link.');
    } catch {
        setMessage('Failed to send email. Is the backend running?', true);
    } finally {
        btn.disabled = false;
        btn.textContent = 'Send magic link';
    }
});
