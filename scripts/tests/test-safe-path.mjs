// The one check for "where may this send the browser?" (#549): notification
// taps and the login page's ?next= both go through it.
// Usage: node --test scripts/tests/test-safe-path.mjs   (Node 22 or later)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import '../../resources/js/safe-path.js';

const P = globalThis.PortfolioSafePath;

test('same-origin paths are kept, with their query and fragment', () => {
  for (const p of ['/admin/settings.html', '/admin/activity.html?filter=security#top', '/blog/', '/admin/']) {
    assert.equal(P.safeLocalPath(p), p, p);
  }
});

test('anything else falls back to /admin/', () => {
  const hostile = [
    'https://evil.example/', 'http://evil.example', '//evil.example', '///evil.example',
    '/\\evil.example', '\\\\evil.example', '/admin\\..\\x',
    'javascript:alert(1)', 'JAVASCRIPT:alert(1)', 'data:text/html,x',
    ' /admin/', '/admin/\tx', '/admin/\nx', '/admin/ x',
    '/%2F%2Fevil.example', '/%5Cevil.example', '/%2f%2fevil.example',
    '/login/', '/login/?next=/admin/', '/login',
    '', null, undefined, 42, {}, 'admin', '/' + 'a'.repeat(2000),
  ];
  for (const p of hostile) {
    assert.equal(P.safeLocalPath(p), '/admin/', JSON.stringify(p));
  }
});

// Final review C1: dot-segments that normalise to "//host" (a protocol-relative
// open redirect) must fall back too: the check applies to the returned value
test('dot-segments that collapse to //host or /\\host fall back to /admin/', () => {
  for (const p of ['/.//evil.example', '/a/..//evil.example', '/%2e//evil.example', '/%2E%2E//evil.example', '/./\\evil.example']) {
    assert.equal(P.safeLocalPath(p), '/admin/', JSON.stringify(p));
  }
  // an ordinary dot-segment that stays on this site is still allowed, normalised
  assert.equal(P.safeLocalPath('/admin/./settings.html'), '/admin/settings.html');
});

test('a custom fallback is used instead', () => {
  assert.equal(P.safeLocalPath('//x', '/'), '/');
});

test('loginUrlFor carries a safe path in next', () => {
  assert.equal(P.loginUrlFor('/admin/settings.html'), '/login/?next=%2Fadmin%2Fsettings.html');
  assert.equal(P.loginUrlFor('//evil'), '/login/?next=%2Fadmin%2F');
});

test('nextFromLocation reads next from a query string, safely', () => {
  assert.equal(P.nextFromLocation('?next=%2Fadmin%2Fsettings.html'), '/admin/settings.html');
  assert.equal(P.nextFromLocation('?next=//evil.example'), '/admin/');
  assert.equal(P.nextFromLocation('?next=https%3A%2F%2Fevil.example%2F'), '/admin/');
  assert.equal(P.nextFromLocation(''), '/admin/');
  assert.equal(P.nextFromLocation('?token=abc&next=/admin/posts.html'), '/admin/posts.html');
});
