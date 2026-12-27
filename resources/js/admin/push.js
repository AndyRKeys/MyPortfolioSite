// Push notifications on the admin (#549): Settings → This device (enable or
// disable on this browser) and the Notifications card (devices, test, the
// switches, the summary time and the trip lead times). resyncPushSubscription()
// runs on the dashboard to re-register a subscription the browser rotated on
// its own.
//
// Every server string goes through escapeHtml or textContent. Push is never
// turned off on logout: only Disable or Remove does that.
import { authFetch } from './auth.js';
import { escapeHtml } from '../utils/html.js';
import { createMessenger } from '../utils/messenger.js';
import { formatRelativeDate } from '../utils/date.js';
import { urlBase64ToUint8Array, sameKey, endpointHash, decideResync, toStoredUnit, fromStoredUnit } from '../utils/push.js';

const STORED_HASH = 'pushEndpointHash';
const setMessage = createMessenger('notifications-message');

const STATUS_TEXT = {
    unsupported: "This browser can't receive notifications.",
    notConfigured: "Push isn't set up on this server yet.",
    denied: "Notifications are blocked for this site. Allow them in the browser's site settings, then try again.",
    off: 'Notifications are off on this device.',
    on: 'Notifications are on for this device.',
    removed: 'This device was removed from the list. Enable to turn notifications back on.',
    hostRefused: "This browser's push service isn't supported.",
};

const pushSupported = () => 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;

// ── Server calls

async function getJson(path, opts) {
    const res = await authFetch(path, opts);
    let body = null;
    try { body = await res.json(); } catch { /* 204 or not JSON */ }
    return { ok: res.ok, status: res.status, body };
}

const getPublicKey = () => getJson('/push/public-key');
const getDevices = async () => {
    const r = await getJson('/push/devices');
    if (!r.ok) throw new Error(r.body?.error || `could not load the devices (${r.status})`);
    return r.body.devices || [];
};

async function registerSubscription(subscription) {
    const r = await getJson('/push/subscribe', { method: 'POST', body: JSON.stringify(subscription.toJSON()) });
    if (!r.ok) {
        const err = new Error(r.body?.error || `subscribe failed (${r.status})`);
        err.reason = r.body?.reason || null;
        err.status = r.status;
        throw err;
    }
    localStorage.setItem(STORED_HASH, await endpointHash(subscription.endpoint));
    return r.body;
}

// A subscription the server refused for good (400: unsupported push service or
// bad keys; 409: device limit) is dropped in the browser too, so later page
// loads don't retry it and report the same failure every time. Logged with
// console.info, which error-logger.js doesn't send to client_errors.
const REFUSED = [400, 409];
const isRefusal = (err) => REFUSED.includes(err?.status);

async function dropRefused(subscription, err) {
    console.info(`[push] subscription refused by the server (${err.status}${err.reason ? ` ${err.reason}` : ''}) — removed from this browser`);
    try { await subscription.unsubscribe(); } catch { /* already gone */ }
    localStorage.removeItem(STORED_HASH);
}

// ── This browser's state

async function currentSubscription() {
    const registration = await navigator.serviceWorker.getRegistration();
    const subscription = registration ? await registration.pushManager.getSubscription() : null;
    return { registration, subscription };
}

async function resyncDecision(subscription, applicationServerKey, devices) {
    if (!subscription) return { decision: 'none', currentHash: null };
    const currentHash = await endpointHash(subscription.endpoint);
    const decision = decideResync({
        hasSubscription: true,
        keyMatches: sameKey(subscription.options?.applicationServerKey ?? null, applicationServerKey),
        currentHash,
        storedHash: localStorage.getItem(STORED_HASH),
        listedHashes: devices.map((d) => d.endpointHash),
    });
    return { decision, currentHash };
}

/** Dashboard: register a subscription the browser rotated. Silent. */
export async function resyncPushSubscription() {
    try {
        if (!pushSupported()) return;
        const { subscription } = await currentSubscription();
        if (!subscription) return;
        const key = await getPublicKey();
        if (!key.ok || !key.body?.configured) return;
        const { decision } = await resyncDecision(subscription, urlBase64ToUint8Array(key.body.publicKey), await getDevices());
        if (decision === 'register') {
            try {
                await registerSubscription(subscription);
            } catch (err) {
                if (!isRefusal(err)) throw err;
                await dropRefused(subscription, err);
            }
        }
    } catch (err) {
        console.warn('[push] resync failed — ' + (err?.message || err));
    }
}

// ── Settings: This device

const state = { configured: false, publicKey: null, devices: [], thisHash: null };

function showStatus(key, { enable = false, disable = false } = {}) {
    document.getElementById('push-status').textContent = STATUS_TEXT[key];
    document.getElementById('push-enable-btn').hidden = !enable;
    document.getElementById('push-disable-btn').hidden = !disable;
}

async function refreshDevice() {
    if (!pushSupported()) return showStatus('unsupported');
    if (!state.configured) return showStatus('notConfigured');
    const { subscription } = await currentSubscription();
    const { decision, currentHash } = await resyncDecision(subscription, urlBase64ToUint8Array(state.publicKey), state.devices);
    state.thisHash = decision === 'ok' ? currentHash : null;
    if (Notification.permission === 'denied') return showStatus('denied', { disable: Boolean(subscription) });
    if (decision === 'register') {
        try {
            await registerSubscription(subscription);
        } catch (err) {
            if (!isRefusal(err)) throw err;
            await dropRefused(subscription, err);
            return showStatus(err.reason === 'host-not-allowed' ? 'hostRefused' : 'off', { enable: err.reason !== 'host-not-allowed' });
        }
        state.devices = await getDevices();
        state.thisHash = currentHash;
        renderDevices();
        return showStatus('on', { disable: true });
    }
    if (decision === 'ok') return showStatus('on', { disable: true });
    if (decision === 'removed-elsewhere') return showStatus('removed', { enable: true, disable: true });
    return showStatus('off', { enable: true, disable: Boolean(subscription) });
}

async function enablePush() {
    const btn = document.getElementById('push-enable-btn');
    btn.disabled = true;
    setMessage('');
    try {
        const permission = await Notification.requestPermission();
        if (permission !== 'granted') return showStatus(permission === 'denied' ? 'denied' : 'off', { enable: permission !== 'denied' });
        const registration = await navigator.serviceWorker.ready;
        const applicationServerKey = urlBase64ToUint8Array(state.publicKey);
        let subscription = await registration.pushManager.getSubscription();
        if (subscription && !sameKey(subscription.options?.applicationServerKey ?? null, applicationServerKey)) {
            await subscription.unsubscribe();
            subscription = null;
        }
        subscription ??= await registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey });
        try {
            await registerSubscription(subscription);
        } catch (err) {
            if (isRefusal(err)) await dropRefused(subscription, err);
            throw err;
        }
        state.devices = await getDevices();
        renderDevices();
        await refreshDevice();
        setMessage('Notifications are on for this device.');
    } catch (err) {
        if (err.reason === 'host-not-allowed') showStatus('hostRefused');
        else setMessage(err.message || 'Could not turn notifications on.', true);
    } finally {
        btn.disabled = false;
    }
}

async function disablePush() {
    const btn = document.getElementById('push-disable-btn');
    btn.disabled = true;
    setMessage('');
    try {
        const { subscription } = await currentSubscription();
        if (subscription) {
            const r = await getJson('/push/subscribe', { method: 'DELETE', body: JSON.stringify({ endpoint: subscription.endpoint }) });
            if (!r.ok && r.status !== 404) throw new Error(r.body?.error || `could not remove this device (${r.status})`);
            await subscription.unsubscribe();
        }
        localStorage.removeItem(STORED_HASH);
        state.devices = await getDevices();
        renderDevices();
        await refreshDevice();
    } catch (err) {
        setMessage(err.message || 'Could not turn notifications off.', true);
    } finally {
        btn.disabled = false;
    }
}

// ── Settings: Notifications card

function deviceRow(d) {
    const parts = [
        `added ${new Date(d.createdAt).toLocaleDateString('en-GB', { year: 'numeric', month: 'short', day: 'numeric' })}`,
        d.lastSuccessAt ? `last delivered ${formatRelativeDate(d.lastSuccessAt)}` : 'never delivered',
        ...(d.failureCount > 0 ? [`${d.failureCount} failed`] : []),
    ];
    const mine = state.thisHash && d.endpointHash === state.thisHash;
    return `
        <div class="push-device-row" data-id="${escapeHtml(d.id)}" data-hash="${escapeHtml(d.endpointHash)}">
            <span class="push-device-label">${escapeHtml(d.label)}${mine ? ' <span class="push-device-this">This device</span>' : ''}</span>
            <span class="push-device-meta">${escapeHtml(parts.join(' · '))}</span>
            <button class="btn-small btn-danger push-device-remove" type="button">Remove</button>
        </div>`;
}

function renderDevices() {
    const list = document.getElementById('push-device-list');
    if (!state.devices.length) {
        list.innerHTML = '<p class="hint">No devices yet. Enable notifications on a phone or computer to add it.</p>';
        return;
    }
    list.innerHTML = state.devices.map(deviceRow).join('');
    list.querySelectorAll('.push-device-row').forEach((row) => {
        const device = state.devices.find((d) => d.id === row.dataset.id);
        row.querySelector('.push-device-remove').addEventListener('click', () => removeDevice(device));
    });
}

async function removeDevice(device) {
    if (!device || !confirm(`Remove ${device.label}? It will stop getting notifications.`)) return;
    setMessage('');
    try {
        const r = await getJson(`/push/devices/${encodeURIComponent(device.id)}`, { method: 'DELETE' });
        if (!r.ok && r.status !== 404) throw new Error(r.body?.error || `could not remove the device (${r.status})`);
        state.devices = await getDevices();
        renderDevices();
        if (pushSupported()) await refreshDevice();
    } catch (err) {
        setMessage(err.message || 'Could not remove the device.', true);
    }
}

function testText(r) {
    if (r.status === 'skipped') return 'No devices to send to.';
    const sent = Number(r.sent) || 0;
    let text = `Sent to ${sent} device${sent === 1 ? '' : 's'}`;
    if (r.failed > 0) text += `, ${Number(r.failed)} failed`;
    if (r.removed > 0) text += `, ${Number(r.removed)} removed (expired)`;
    return text;
}

async function sendTest() {
    const btn = document.getElementById('push-test-btn');
    const out = document.getElementById('push-test-result');
    btn.disabled = true;
    out.textContent = 'Sending…';
    try {
        const r = await getJson('/push/test', { method: 'POST' });
        if (r.status === 503) out.textContent = STATUS_TEXT.notConfigured;
        else if (!r.ok) out.textContent = r.body?.error || `Test failed (${r.status})`;
        else out.textContent = testText(r.body || {});
        if (r.ok) { state.devices = await getDevices(); renderDevices(); }
    } catch (err) {
        out.textContent = err.message || 'Test failed.';
    } finally {
        btn.disabled = false;
    }
}

// Each [data-push-setting] control (a switch, the summary time or a trip lead
// time) saves just its own field on change (#549 part 3, #731). The reply's
// value for that field is shown, so a reply with only that field (I15's stub)
// is fine. A lead time box shows hours or days (data-push-scale stored units
// each) but always saves the stored unit, within the server's range
// (backend/utils/pushSettings.js NUMBER_FIELDS).
const NUMBER_RANGES = {
    tripFlightLeadMin:  [5, 10080],
    tripOtherLeadMin:   [5, 10080],
    tripCheckinLeadMin: [5, 10080],
    tripUpcomingDays:   [1, 30],
};
const scaleOf = (el) => Number(el.dataset.pushScale) || 1;
const read = (el) => {
    if (el.type === 'checkbox') return el.checked;
    if (el.type === 'number') return toStoredUnit(el.value, scaleOf(el), NUMBER_RANGES[el.dataset.pushSetting]);
    return el.value.slice(0, 5);
};
const show = (el, value) => {
    if (el.type === 'checkbox') el.checked = Boolean(value);
    else if (el.type === 'number') el.value = fromStoredUnit(value, scaleOf(el));
    else el.value = value || '';
};

// The message when a box holds no usable value once it is left
function invalidText(el) {
    if (el.type === 'time') return 'Choose a time for the morning summary.';
    return `Enter a number from ${el.min} to ${el.max}.`;
}

function savedText(field, value) {
    if (field === 'loginAlerts') return value ? 'Login alerts will be pushed.' : 'Login alerts will not be pushed.';
    return 'Saved.';
}

// Desktop Chrome and Edge fire `change` on a time box each time one part of
// the time is typed (07:00 → 01:00 → 12:00), and a number box fires it on each
// arrow step, so while the box has focus a change only (re)starts a short wait;
// leaving the box saves at once. One save, of the finished value, and the box
// is never disabled while focused.
// A switch has no half-typed value, so it is always locked while its save is in
// flight: otherwise a quick second flip is lost and the page shows the opposite
// of what was saved.
const TIME_SAVE_WAIT_MS = 2000;

async function initSwitches() {
    const controls = [...document.querySelectorAll('[data-push-setting]')];
    const r = await getJson('/push/settings');
    if (r.ok) controls.forEach((el) => show(el, r.body?.[el.dataset.pushSetting]));
    for (const el of controls) {
        let saved = read(el);
        let timer = null;
        const field = el.dataset.pushSetting;
        const save = async () => {
            clearTimeout(timer);
            timer = null;
            const wanted = read(el);
            const invalid = el.type === 'number' ? wanted === null
                : field === 'summaryTime' && !/^([01]\d|2[0-3]):[0-5]\d$/.test(wanted);
            if (invalid) {
                if (document.activeElement === el) return;   // still being typed
                show(el, saved);
                setMessage(invalidText(el), true);
                return;
            }
            if (wanted === saved) return;
            const focused = document.activeElement === el;
            const isSwitch = el.type === 'checkbox';
            if (isSwitch || !focused) el.disabled = true;
            setMessage('');
            try {
                const res = await getJson('/push/settings', { method: 'PUT', body: JSON.stringify({ [field]: wanted }) });
                if (!res.ok) throw new Error(res.body?.error || `could not save (${res.status})`);
                saved = res.body?.[field] ?? wanted;
                if (isSwitch || document.activeElement !== el || read(el) === wanted) show(el, saved);
                setMessage(savedText(field, saved));
            } catch (err) {
                if (isSwitch || document.activeElement !== el) show(el, saved);
                setMessage(err.message || 'Could not save the setting.', true);
            } finally {
                el.disabled = false;
                // Locking took the keyboard focus off the switch: put it back, unless it moved on
                if (isSwitch && focused && document.activeElement === document.body) el.focus({ preventScroll: true });
            }
        };
        if (el.type === 'time' || el.type === 'number') {
            el.addEventListener('change', () => {
                clearTimeout(timer);
                if (document.activeElement === el) timer = setTimeout(save, TIME_SAVE_WAIT_MS);
                else save();
            });
            el.addEventListener('blur', save);
        } else {
            el.addEventListener('change', save);
        }
    }
}

/** Settings page: fills This device → push and the Notifications card. */
export async function initPushSettings() {
    document.getElementById('push-enable-btn').addEventListener('click', enablePush);
    document.getElementById('push-disable-btn').addEventListener('click', disablePush);
    document.getElementById('push-test-btn').addEventListener('click', sendTest);
    try {
        const key = await getPublicKey();
        state.configured = Boolean(key.ok && key.body?.configured);
        state.publicKey = state.configured ? key.body.publicKey : null;
        state.devices = await getDevices();
        await refreshDevice().catch((err) => {
            console.warn('[push] could not read this device — ' + (err?.message || err));
            showStatus(pushSupported() ? 'off' : 'unsupported');
        });
        renderDevices();
        await initSwitches();
    } catch (err) {
        setMessage(err.message || 'Could not load the notification settings.', true);
    }
}
