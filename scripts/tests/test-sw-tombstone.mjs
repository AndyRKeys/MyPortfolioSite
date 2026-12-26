// The tombstone service worker used after a rollback past #549 (RUNBOOK §14).
// Usage: node --test scripts/tests/test-sw-tombstone.mjs   (Node 22 or later)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const SOURCE = readFileSync(new URL('../config/sw-tombstone.js', import.meta.url), 'utf8');

// A minimal service worker global: event listeners, caches, registration, clients
function fakeWorker(cacheNames) {
  const listeners = {};
  const state = { caches: [...cacheNames], unregistered: false, skipped: false, navigated: [] };
  const self = {
    addEventListener: (type, fn) => { listeners[type] = fn; },
    skipWaiting: async () => { state.skipped = true; },
    registration: { unregister: async () => { state.unregistered = true; return true; } },
    clients: { matchAll: async () => [{ url: 'https://andykeys.me/blog/', navigate: async (u) => { state.navigated.push(u); } }] },
  };
  const caches = {
    keys: async () => [...state.caches],
    delete: async (name) => { state.caches = state.caches.filter((n) => n !== name); return true; },
  };
  vm.runInNewContext(SOURCE, { self, caches, console: { warn() {}, log() {} } });
  async function fire(type) {
    const waits = [];
    listeners[type]?.({ waitUntil: (p) => waits.push(p) });
    await Promise.all(waits);
  }
  return { listeners, state, fire };
}

test('installs at once, deletes only portfolio- caches, unregisters and reloads open pages', async () => {
  const w = fakeWorker(['portfolio-abc1234', 'portfolio-old', 'other-app']);
  assert.ok(w.listeners.install && w.listeners.activate, 'install and activate handlers');
  assert.equal(w.listeners.fetch, undefined, 'no fetch handler: requests go straight to the network');
  await w.fire('install');
  assert.equal(w.state.skipped, true);
  await w.fire('activate');
  assert.deepEqual(w.state.caches, ['other-app']);
  assert.equal(w.state.unregistered, true);
  assert.deepEqual(w.state.navigated, ['https://andykeys.me/blog/']);
});

test('the RUNBOOK explains how to serve it after a rollback', () => {
  const runbook = readFileSync(new URL('../../docs/RUNBOOK.md', import.meta.url), 'utf8');
  assert.match(runbook, /scripts\/config\/sw-tombstone\.js/);
  assert.match(runbook, /nginx:\/usr\/share\/nginx\/html\/sw\.js/);
});
