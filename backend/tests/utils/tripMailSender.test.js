/**
 * The trips mail sender check (#731). forward-headers.json is a real forward's
 * headers with every name, address, host, IP and id replaced (pm.me kept: the
 * DKIM/DMARC alignment depends on it). The failing variants are made from it
 * here, so each case changes one thing.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { checkSender, parseAuthResults, fromAddress, authServId, OUTLOOK_AUTHSERV_ID } from '../../utils/tripMailSender.js';

const real = JSON.parse(readFileSync(
  fileURLToPath(new URL('../fixtures/trip-mail/forward-headers.json', import.meta.url)), 'utf8',
));

const env = { ADMIN_EMAIL: 'owner@pm.me' };
const OK = { ok: true };
const NOT_OWNER = { ok: false, reason: 'not-owner' };
const AUTH_FAILED = { ok: false, reason: 'auth-failed' };

const isAuthResults = (h) => h.name.toLowerCase() === 'authentication-results';

// The real headers with Outlook's own Authentication-Results value replaced
function withOutlookResult(value) {
  return real.headers.map((h) => (isAuthResults(h) ? { ...h, value } : h));
}
const withoutAuthResults = () => real.headers.filter((h) => !isAuthResults(h));

describe('checkSender — the real forward', () => {
  it('passes: Outlook saw dkim=pass header.d=pm.me and dmarc=pass', () => {
    expect(checkSender(real, { env })).toEqual(OK);
  });

  it('passes with a bare From address', () => {
    expect(checkSender({ ...real, from: 'owner@pm.me' }, { env })).toEqual(OK);
  });

  it('compares the From address case-insensitively', () => {
    expect(checkSender({ ...real, from: 'Owner <OWNER@PM.ME>' }, { env })).toEqual(OK);
    expect(checkSender(real, { env: { ADMIN_EMAIL: 'Owner@PM.me' } })).toEqual(OK);
  });

  it('matches the header name case-insensitively', () => {
    const headers = real.headers.map((h) => (isAuthResults(h) ? { ...h, name: 'authentication-results' } : h));
    expect(checkSender({ ...real, headers }, { env })).toEqual(OK);
  });
});

describe('checkSender — who sent it', () => {
  it('a From that is not the owner is not-owner, even with passing results', () => {
    expect(checkSender({ ...real, from: 'Someone <someone@pm.me>' }, { env })).toEqual(NOT_OWNER);
  });

  it('an address in TRIPS_ALLOWED_SENDERS (trimmed, comma-separated) is allowed', () => {
    const e = { ADMIN_EMAIL: 'admin@example.com', TRIPS_ALLOWED_SENDERS: ' other@example.org , ,OWNER@pm.me ,' };
    expect(checkSender(real, { env: e })).toEqual(OK);
  });

  it('empty TRIPS_ALLOWED_SENDERS entries never match an empty or odd From', () => {
    const e = { ADMIN_EMAIL: 'admin@example.com', TRIPS_ALLOWED_SENDERS: ' , ,' };
    expect(checkSender({ ...real, from: '' }, { env: e })).toEqual(NOT_OWNER);
    expect(checkSender({ ...real, from: '<>' }, { env: e })).toEqual(NOT_OWNER);
  });

  it('no ADMIN_EMAIL and no allowed senders: nobody is the owner', () => {
    expect(checkSender(real, { env: {} })).toEqual(NOT_OWNER);
  });

  it('a missing or non-string From is not-owner', () => {
    expect(checkSender({ headers: real.headers }, { env })).toEqual(NOT_OWNER);
    expect(checkSender({ from: 42, headers: real.headers }, { env })).toEqual(NOT_OWNER);
  });

  it('the owner address inside a display name does not count', () => {
    expect(checkSender({ ...real, from: '"owner@pm.me" <attacker@evil.example>' }, { env })).toEqual(NOT_OWNER);
  });
});

describe('checkSender — Outlook\'s Authentication-Results', () => {
  it('dmarc=fail dkim=fail is auth-failed', () => {
    const headers = withOutlookResult('mx.microsoft.com 1; spf=fail smtp.mailfrom=pm.me; dkim=fail header.d=pm.me; dmarc=fail action=none header.from=pm.me');
    expect(checkSender({ ...real, headers }, { env })).toEqual(AUTH_FAILED);
  });

  it('dkim=pass for another domain, with the owner as From, is auth-failed', () => {
    const headers = withOutlookResult('mx.microsoft.com 1; spf=pass smtp.mailfrom=evil.example; dkim=pass header.d=evil.example; dmarc=fail action=none header.from=pm.me');
    expect(checkSender({ ...real, headers }, { env })).toEqual(AUTH_FAILED);
  });

  it('dkim=pass for a look-alike domain (evilpm.me is not pm.me) is auth-failed', () => {
    const headers = withOutlookResult('mx.microsoft.com 1; dkim=pass header.d=evilpm.me; dmarc=fail header.from=pm.me');
    expect(checkSender({ ...real, headers }, { env })).toEqual(AUTH_FAILED);
  });

  it('dkim=pass for a subdomain of the From domain is auth-failed (alignment goes one way)', () => {
    const headers = withOutlookResult('mx.microsoft.com 1; dkim=pass header.d=mail.pm.me; dmarc=fail header.from=pm.me');
    expect(checkSender({ ...real, headers }, { env })).toEqual(AUTH_FAILED);
  });

  it('dkim=pass for a bare TLD is auth-failed', () => {
    const headers = withOutlookResult('mx.microsoft.com 1; dkim=pass header.d=me; dmarc=fail header.from=pm.me');
    expect(checkSender({ ...real, headers }, { env })).toEqual(AUTH_FAILED);
  });

  it('dkim=pass with header.d a parent domain of the From domain passes', () => {
    const e = { ADMIN_EMAIL: 'owner@mail.example.com' };
    const headers = withOutlookResult('mx.microsoft.com 1; dkim=pass header.d=example.com; dmarc=fail header.from=mail.example.com');
    expect(checkSender({ from: 'owner@mail.example.com', headers }, { env: e })).toEqual(OK);
  });

  it('dkim=pass aligned alone (dmarc fail) passes', () => {
    const headers = withOutlookResult('mx.microsoft.com 1; spf=fail; dkim=pass header.d=PM.ME; dmarc=fail header.from=pm.me');
    expect(checkSender({ ...real, headers }, { env })).toEqual(OK);
  });

  it('dmarc=pass alone (no dkim entry) passes', () => {
    const headers = withOutlookResult('mx.microsoft.com 1; spf=fail; dmarc=pass action=none header.from=pm.me');
    expect(checkSender({ ...real, headers }, { env })).toEqual(OK);
  });

  it('dmarc=pass for a different header.from than the From address is auth-failed', () => {
    const headers = withOutlookResult('mx.microsoft.com 1; dmarc=pass action=none header.from=evil.example');
    expect(checkSender({ ...real, headers }, { env })).toEqual(AUTH_FAILED);
  });

  it('a forged second Authentication-Results: dmarc=pass further down does not help', () => {
    const headers = [
      ...withOutlookResult('mx.microsoft.com 1; dkim=none; dmarc=fail action=none header.from=pm.me'),
      { name: 'Authentication-Results', value: 'mx.microsoft.com 1; dkim=pass header.d=pm.me; dmarc=pass header.from=pm.me' },
    ];
    expect(checkSender({ ...real, headers }, { env })).toEqual(AUTH_FAILED);
  });

  it('Authentication-Results-Original: dmarc=pass with Outlook\'s own saying fail is auth-failed', () => {
    const headers = withOutlookResult('mx.microsoft.com 1; dkim=fail header.d=pm.me; dmarc=fail header.from=pm.me');
    expect(headers.some((h) => h.name === 'Authentication-Results-Original' && /dmarc=pass/.test(h.value))).toBe(true);
    expect(checkSender({ ...real, headers }, { env })).toEqual(AUTH_FAILED);
  });

  it('ARC-Authentication-Results and -Original are ignored when Outlook\'s own is missing', () => {
    const headers = [
      { name: 'ARC-Authentication-Results', value: 'i=1; relay.example.net; dkim=pass header.d=pm.me; dmarc=pass header.from=pm.me' },
      ...withoutAuthResults(),
    ];
    expect(checkSender({ ...real, headers }, { env })).toEqual(AUTH_FAILED);
  });

  it('no Authentication-Results header is auth-failed', () => {
    expect(checkSender({ ...real, headers: withoutAuthResults() }, { env })).toEqual(AUTH_FAILED);
    expect(checkSender({ from: real.from, headers: [] }, { env })).toEqual(AUTH_FAILED);
    expect(checkSender({ from: real.from }, { env })).toEqual(AUTH_FAILED);
  });

  it('pass words only inside the authserv-id, a comment or another method do not count', () => {
    for (const value of [
      'dmarc=pass; dkim=fail header.d=pm.me; dmarc=fail header.from=pm.me',
      'mx.microsoft.com 1; spf=pass (dmarc=pass dkim=pass header.d=pm.me) smtp.mailfrom=pm.me; dmarc=fail header.from=pm.me',
      'mx.microsoft.com 1; xdmarc=pass header.from=pm.me; notdkim=pass header.d=pm.me; dmarc=failpass header.from=pm.me',
      'mx.microsoft.com 1; dmarc=fail reason="dmarc=pass" header.from=pm.me',
      'mx.microsoft.com 1; none',
      '',
    ]) {
      expect(checkSender({ ...real, headers: withOutlookResult(value) }, { env }), value).toEqual(AUTH_FAILED);
    }
  });

  it('a first header with another authserv-id is auth-failed (no fallback to a later one)', () => {
    for (const id of ['evil.example', 'mx.microsoft.com.evil.example', 'evil.mx.microsoft.com']) {
      const headers = [
        { name: 'Authentication-Results', value: `${id}; dmarc=pass header.from=pm.me` },
        ...real.headers,
      ];
      expect(checkSender({ ...real, headers }, { env }), id).toEqual(AUTH_FAILED);
    }
  });

  it('accepts the authserv-id in any case, with or without a version', () => {
    for (const id of ['MX.Microsoft.COM', 'mx.microsoft.com', 'mx.microsoft.com 1']) {
      const headers = withOutlookResult(`${id}; dmarc=pass action=none header.from=pm.me`);
      expect(checkSender({ ...real, headers }, { env }), id).toEqual(OK);
    }
  });

  it('a folded header value still parses', () => {
    const headers = withOutlookResult('mx.microsoft.com 1;\r\n\tdkim=pass (signature was verified)\r\n header.d=pm.me;\r\n\tdmarc=fail header.from=pm.me');
    expect(checkSender({ ...real, headers }, { env })).toEqual(OK);
  });

  it('checks the sender before the headers (not-owner wins over auth-failed)', () => {
    expect(checkSender({ from: 'someone@evil.example', headers: [] }, { env })).toEqual(NOT_OWNER);
  });
});

describe('parseAuthResults', () => {
  it('reads the real Outlook header into method results and properties', () => {
    const value = real.headers.find(isAuthResults).value;
    expect(parseAuthResults(value)).toEqual([
      { method: 'spf', result: 'pass', props: { 'smtp.mailfrom': 'eforward.registrar-servers.com' } },
      { method: 'dkim', result: 'pass', props: { 'header.d': 'pm.me' } },
      { method: 'dmarc', result: 'pass', props: { action: 'none', 'header.from': 'pm.me' } },
      { method: 'compauth', result: 'pass', props: { reason: '100' } },
    ]);
  });
});

describe('authServId', () => {
  it('is the leading token before the first ";", version ignored', () => {
    expect(OUTLOOK_AUTHSERV_ID).toBe('mx.microsoft.com');
    expect(authServId(real.headers.find(isAuthResults).value)).toBe('mx.microsoft.com');
    expect(authServId('Evil.Example; dmarc=pass')).toBe('evil.example');
    expect(authServId('dmarc=pass; dkim=pass')).toBe('dmarc=pass');
    expect(authServId('')).toBeNull();
    expect(authServId(undefined)).toBeNull();
  });
});

describe('fromAddress', () => {
  it('takes the address from "Name <addr>" or a bare address, lower-cased', () => {
    expect(fromAddress('Owner <Owner@PM.me>')).toBe('owner@pm.me');
    expect(fromAddress('  owner@pm.me ')).toBe('owner@pm.me');
    expect(fromAddress('"A <b@c.d>" <owner@pm.me>')).toBe('owner@pm.me');
  });

  it('gives null for anything without one address', () => {
    for (const v of ['', 'Owner', '<>', 'a@b@c', null, undefined, 3]) expect(fromAddress(v), String(v)).toBeNull();
  });
});
