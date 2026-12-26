// Service worker registration failures (#549, PR 1 review M5). error-logger.js
// reports every console.warn/console.error to /api/debug/client-errors, so a
// browser that refuses service workers on purpose (privacy mode, a policy,
// workers turned off) must not warn on every page view; a genuine failure
// (network, a script error in sw.js, a 404) still warns, once per page load.
// Usage: node --test scripts/tests/test-pwa-register.mjs   (Node 22 or later)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const SOURCE = readFileSync(new URL('../../resources/js/pwa.js', import.meta.url), 'utf8');

const domError = (name, message) => Object.assign(new Error(message), { name });

// Runs pwa.js on a public page; returns what reached each console method
async function load({ register, secure = true, swGetterThrows = null, noServiceWorker = false } = {}) {
  const calls = { warn: [], error: [], info: [], debug: [] };
  const navigator = {};
  if (!noServiceWorker) {
    Object.defineProperty(navigator, 'serviceWorker', {
      enumerable: true,
      get() { if (swGetterThrows) throw swGetterThrows; return { register }; },
    });
  }
  const console = Object.fromEntries(Object.keys(calls).map((k) => [k, (...a) => calls[k].push(a.join(' '))]));
  const context = {
    navigator, console, location: { pathname: '/blog/' },
    window: { isSecureContext: secure, addEventListener() {}, matchMedia: () => ({ matches: false }) },
    document: { readyState: 'complete', addEventListener() {}, getElementById: () => null },
    Promise, Boolean, Error,
  };
  context.window.navigator = navigator;
  vm.createContext(context);
  vm.runInContext(SOURCE, context);
  await new Promise((r) => setTimeout(r, 10));
  return calls;
}

const reports = (calls) => calls.warn.length + calls.error.length;

test('a browser refusing service workers on purpose is not reported', async () => {
  const refusals = [
    domError('SecurityError', 'The operation is insecure.'),
    domError('NotSupportedError', 'Service workers are disabled'),
    domError('InvalidStateError', 'Failed to register a ServiceWorker: The document is in an invalid state.'),
    new Error('The operation is insecure.'),
  ];
  for (const err of refusals) {
    const calls = await load({ register: () => Promise.reject(err) });
    assert.equal(reports(calls), 0, `${err.name}: ${err.message}`);
  }
});

test('a register() that throws at once, a blocked navigator.serviceWorker, or none at all: not reported', async () => {
  assert.equal(reports(await load({ register: () => { throw domError('SecurityError', 'blocked'); } })), 0);
  assert.equal(reports(await load({ swGetterThrows: domError('SecurityError', 'blocked') })), 0);
  assert.equal(reports(await load({ noServiceWorker: true })), 0);
  assert.equal(reports(await load({ secure: false, register: () => Promise.reject(new TypeError('x')) })), 0);
});

test('a genuine failure is reported exactly once', async () => {
  const genuine = [
    new TypeError('Failed to register a ServiceWorker: A bad HTTP response code (404) was received when fetching the script.'),
    new TypeError('Failed to fetch'),
    new TypeError('ServiceWorker script evaluation failed'),
  ];
  for (const err of genuine) {
    const calls = await load({ register: () => Promise.reject(err) });
    assert.equal(calls.warn.length, 1, err.message);
    assert.equal(calls.error.length, 0);
    assert.match(calls.warn[0], /\[pwa\] service worker registration failed — /);
  }
});

test('a refusal is still logged where error-logger does not capture it', async () => {
  const calls = await load({ register: () => Promise.reject(domError('SecurityError', 'The operation is insecure.')) });
  assert.equal(calls.info.length, 1);
  assert.match(calls.info[0], /\[pwa\] service worker not available — SecurityError/);
});

test('error-logger still wraps only console.error and console.warn', () => {
  const logger = readFileSync(new URL('../../resources/js/error-logger.js', import.meta.url), 'utf8');
  const wrapped = [...logger.matchAll(/^console\.(\w+)\s*=/gm)].map((m) => m[1]).sort();
  assert.deepEqual(wrapped, ['error', 'warn']);
});
