// Push notifications in the service worker (#549): what a push shows and where
// a tap goes. Pure helpers plus sw.js itself in a fake worker.
// Usage: node --test scripts/tests/test-sw-push.mjs   (Node 22 or later)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import '../../resources/js/safe-path.js';
import '../../resources/js/sw-push.js';
import '../../resources/js/sw-rules.js';

const H = globalThis.PortfolioSwPush;
const ORIGIN = 'https://andykeys.me';
const read = (rel) => readFileSync(new URL(`../../${rel}`, import.meta.url), 'utf8');

test('parsePushPayload keeps a valid payload', () => {
  const p = { title: 'New login on andykeys.me', body: 'by passkey', url: '/admin/activity.html', tag: 'security-login', kind: 'security' };
  assert.deepEqual(H.parsePushPayload(JSON.stringify(p)), { title: p.title, body: p.body, url: p.url, tag: p.tag });
});

test('parsePushPayload falls back to a generic notification', () => {
  for (const text of [null, '', 'not json', '[]', '{"body":"x"}', '42']) {
    assert.equal(H.parsePushPayload(text).title, H.DEFAULT_NOTIFICATION.title, String(text));
  }
  assert.equal(H.parsePushPayload('{"title":"' + 't'.repeat(5000) + '"}').title.length, 120);
});

test('notificationTarget opens only same-origin paths', () => {
  assert.equal(H.notificationTarget('/admin/activity.html', ORIGIN), `${ORIGIN}/admin/activity.html`);
  for (const url of ['https://evil.example/', '//evil.example/x', 'javascript:alert(1)', 42, undefined, 'admin']) {
    assert.equal(H.notificationTarget(url, ORIGIN), `${ORIGIN}/admin/`, String(url));
  }
});

// sw.js in a minimal worker global: importScripts runs the real helper files
function fakeWorker({ windows = [] } = {}) {
  const listeners = {};
  const state = { shown: [], opened: [], focused: [], subscribed: [] };
  const self = {
    location: { origin: ORIGIN },
    addEventListener: (type, fn) => { listeners[type] = fn; },
    skipWaiting: async () => {},
    registration: {
      showNotification: async (title, opts) => { state.shown.push({ title, ...opts }); },
      pushManager: { subscribe: async (o) => { state.subscribed.push(o); return {}; } },
      unregister: async () => true,
    },
    clients: {
      claim: async () => {},
      matchAll: async () => windows.map((url) => ({ url, focus: async () => { state.focused.push(url); } })),
      openWindow: async (url) => { state.opened.push(url); },
    },
  };
  const context = { self, caches: { keys: async () => [] }, console, URL, URLSearchParams, Response, fetch: async () => { throw new Error('no network'); } };
  context.globalThis = context;
  context.importScripts = (...paths) => { for (const p of paths) vm.runInContext(read(p.replace(/^\//, '')), context); };
  vm.createContext(context);
  vm.runInContext(read('sw.js'), context);
  async function fire(type, event) {
    const waits = [];
    listeners[type]({ ...event, waitUntil: (p) => waits.push(p) });
    await Promise.all(waits);
  }
  return { listeners, state, fire };
}

test('push shows the payload as a notification', async () => {
  const w = fakeWorker();
  const payload = { title: 'Test notification', body: 'works', url: '/admin/settings.html', tag: 'push-test', kind: 'test' };
  await w.fire('push', { data: { text: () => JSON.stringify(payload) } });
  assert.equal(w.state.shown.length, 1);
  assert.equal(w.state.shown[0].title, 'Test notification');
  assert.equal(w.state.shown[0].tag, 'push-test');
  assert.equal(w.state.shown[0].data.url, '/admin/settings.html');
});

test('a push with no data still shows a notification', async () => {
  const w = fakeWorker();
  await w.fire('push', { data: null });
  assert.equal(w.state.shown.length, 1);
  assert.equal(w.state.shown[0].title, H.DEFAULT_NOTIFICATION.title);
});

const click = (url) => ({ notification: { data: { url }, close: () => {} } });

test('a tap focuses a window already on the page', async () => {
  const w = fakeWorker({ windows: [`${ORIGIN}/admin/activity.html`] });
  await w.fire('notificationclick', click('/admin/activity.html'));
  assert.deepEqual(w.state.focused, [`${ORIGIN}/admin/activity.html`]);
  assert.deepEqual(w.state.opened, []);
});

test('a tap opens the page when no window has it', async () => {
  const w = fakeWorker({ windows: [`${ORIGIN}/blog/`] });
  await w.fire('notificationclick', click('/admin/activity.html'));
  assert.deepEqual(w.state.opened, [`${ORIGIN}/admin/activity.html`]);
});

test('a tap on an off-site url opens the admin instead', async () => {
  const w = fakeWorker();
  await w.fire('notificationclick', click('https://evil.example/'));
  assert.deepEqual(w.state.opened, [`${ORIGIN}/admin/`]);
});

test('a rotated subscription is renewed with the same options', async () => {
  const w = fakeWorker();
  const options = { userVisibleOnly: true, applicationServerKey: new Uint8Array([4]) };
  await w.fire('pushsubscriptionchange', { oldSubscription: { options } });
  assert.deepEqual(w.state.subscribed, [options]);
});

test('the cache rules still never store /api/push', () => {
  for (const path of ['/api/push/devices', '/api/push/public-key', '/api/push/settings']) {
    for (const hasAuthorization of [false, true]) {
      assert.equal(globalThis.PortfolioSw.classify({ method: 'GET', url: ORIGIN + path, origin: ORIGIN, hasAuthorization }), 'network-only', path);
    }
  }
});
