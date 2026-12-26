/**
 * AI Lab Security alerts card — Dependabot fetch-and-shape tests (#695)
 *
 * fetchImpl is injected, so no real HTTP calls are made. The stub answers
 * the alerts list and records every call for the header checks.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

import {
  fetchDependabotAlerts, shapeAlert, sortAlerts, countBySeverity, emptyView,
  DEPENDABOT_PAGE_SIZE,
} from '../../utils/dependabotLab.js';
import { GITHUB_REPO } from '../../utils/constants.js';
import { logger } from '../../utils/logger.js';

// ── Fake GitHub data

function jsonResponse(data, status = 200, headers = {}) {
  const lower = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
  return {
    ok:      status >= 200 && status < 300,
    status,
    headers: { get: (name) => lower[name.toLowerCase()] ?? null },
    json:    async () => data,
  };
}

// Higher numbers were opened later
const createdAt = (number) => new Date(Date.UTC(2026, 11, 1) + number * 3600 * 1000).toISOString();

// Package names and advisory text carry SECRET so the log checks can find any leak
function makeAlert(number, severity, extra = {}) {
  return {
    number,
    state:      'open',
    html_url:   `https://github.com/${GITHUB_REPO}/security/dependabot/${number}`,
    created_at: createdAt(number),
    dependency: {
      package:       { ecosystem: 'npm', name: `SECRET-pkg-${number}` },
      manifest_path: 'backend/package-lock.json',
      scope:         'development',
    },
    security_advisory: {
      ghsa_id:  `GHSA-aaaa-bbbb-${String(number).padStart(4, '0')}`,
      cve_id:   `CVE-2026-${1000 + number}`,
      summary:  `SECRET advisory summary ${number}`,
      severity,
    },
    security_vulnerability: {
      package:                  { ecosystem: 'npm', name: `SECRET-pkg-${number}` },
      severity,
      vulnerable_version_range: '< 4.1.12',
      first_patched_version:    { identifier: '4.1.12' },
    },
    ...extra,
  };
}

function makeFetch(response) {
  const calls = [];
  const fetchImpl = vi.fn(async (url, init) => {
    calls.push({ url, init });
    return typeof response === 'function' ? response(url) : response;
  });
  return { fetchImpl, calls };
}

const ok = (alerts, remaining = '4990') => jsonResponse(alerts, 200, { 'x-ratelimit-remaining': remaining });

// ── shapeAlert

describe('shapeAlert', () => {
  it('keeps only the fields the card shows', () => {
    expect(shapeAlert(makeAlert(79, 'medium'))).toEqual({
      number:    79,
      severity:  'medium',
      package:   'SECRET-pkg-79',
      ecosystem: 'npm',
      scope:     'development',
      manifest:  'backend/package-lock.json',
      summary:   'SECRET advisory summary 79',
      ghsaId:    'GHSA-aaaa-bbbb-0079',
      cveId:     'CVE-2026-1079',
      fixedIn:   '4.1.12',
      createdAt: createdAt(79),
      url:       `https://github.com/${GITHUB_REPO}/security/dependabot/79`,
    });
  });

  it('says null for no fix yet, no CVE and an unknown scope', () => {
    const raw = makeAlert(1, 'high');
    raw.security_vulnerability.first_patched_version = null;
    raw.security_advisory.cve_id = null;
    raw.dependency.scope = null;
    const shaped = shapeAlert(raw);
    expect(shaped.fixedIn).toBeNull();
    expect(shaped.cveId).toBeNull();
    expect(shaped.scope).toBeNull();
  });

  it('falls back to the advisory severity, lowercases it and reads moderate as medium', () => {
    const raw = makeAlert(1, 'x');
    delete raw.security_vulnerability.severity;
    raw.security_advisory.severity = 'MODERATE';
    expect(shapeAlert(raw).severity).toBe('medium');
  });

  it('marks a severity it does not know as unknown', () => {
    expect(shapeAlert(makeAlert(1, 'catastrophic')).severity).toBe('unknown');
  });
});

// ── sortAlerts and countBySeverity

describe('sortAlerts', () => {
  it('puts the most severe first, oldest first within a severity, unknown last', () => {
    const alerts = [
      shapeAlert(makeAlert(1, 'low')),
      shapeAlert(makeAlert(2, 'catastrophic')),
      shapeAlert(makeAlert(3, 'medium')),
      shapeAlert(makeAlert(4, 'critical')),
      shapeAlert(makeAlert(5, 'high')),
      shapeAlert(makeAlert(6, 'critical')),
    ];
    expect(sortAlerts(alerts).map((a) => a.number)).toEqual([4, 6, 5, 3, 1, 2]);
  });

  it('does not change the array it was given', () => {
    const alerts = [shapeAlert(makeAlert(1, 'low')), shapeAlert(makeAlert(2, 'high'))];
    sortAlerts(alerts);
    expect(alerts.map((a) => a.number)).toEqual([1, 2]);
  });
});

describe('countBySeverity', () => {
  it('counts each severity, with zeros for the rest', () => {
    const alerts = ['medium', 'medium', 'critical', 'catastrophic'].map((s, i) => shapeAlert(makeAlert(i + 1, s)));
    expect(countBySeverity(alerts)).toEqual({ critical: 1, high: 0, medium: 2, low: 0, unknown: 1 });
  });
});

describe('emptyView', () => {
  it('has no alerts and zero counts', () => {
    expect(emptyView('no_token')).toEqual({
      repo: GITHUB_REPO, state: 'no_token', fetchedAt: null,
      total: 0, limited: false, counts: { critical: 0, high: 0, medium: 0, low: 0, unknown: 0 }, alerts: [],
    });
  });
});

// ── fetchDependabotAlerts

describe('fetchDependabotAlerts', () => {
  let spies;
  beforeEach(() => {
    spies = ['info', 'warn', 'error'].map((level) => vi.spyOn(logger, level).mockImplementation(() => {}));
  });
  afterEach(() => spies.forEach((s) => s.mockRestore()));

  const logged = () => JSON.stringify(spies.map((s) => s.mock.calls));

  it('refuses to run without a token, so nothing is ever sent anonymously', async () => {
    const { fetchImpl } = makeFetch(ok([]));
    await expect(fetchDependabotAlerts({ token: undefined, fetchImpl })).rejects.toThrow(/token/i);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('asks for open alerts of GITHUB_REPO with the token', async () => {
    const { fetchImpl, calls } = makeFetch(ok([]));
    await fetchDependabotAlerts({ token: 't0k', fetchImpl });
    expect(calls).toHaveLength(1);
    const url = new URL(calls[0].url);
    expect(url.origin + url.pathname).toBe(`https://api.github.com/repos/${GITHUB_REPO}/dependabot/alerts`);
    expect(url.searchParams.get('state')).toBe('open');
    expect(url.searchParams.get('per_page')).toBe(String(DEPENDABOT_PAGE_SIZE));
    expect(calls[0].init.headers.Authorization).toBe('Bearer t0k');
    expect(calls[0].init.headers['X-GitHub-Api-Version']).toBe('2022-11-28');
  });

  it('returns the alerts sorted most severe first, with counts', async () => {
    const { fetchImpl } = makeFetch(ok([makeAlert(1, 'medium'), makeAlert(2, 'critical'), makeAlert(3, 'medium')]));
    const view = await fetchDependabotAlerts({ token: 't0k', fetchImpl });
    expect(view.state).toBe('ok');
    expect(view.repo).toBe(GITHUB_REPO);
    expect(view.total).toBe(3);
    expect(view.limited).toBe(false);
    expect(view.counts).toEqual({ critical: 1, high: 0, medium: 2, low: 0, unknown: 0 });
    expect(view.alerts.map((a) => a.number)).toEqual([2, 1, 3]);
    expect(Number.isNaN(Date.parse(view.fetchedAt))).toBe(false);
  });

  it('says ok with no alerts when none are open', async () => {
    const { fetchImpl } = makeFetch(ok([]));
    const view = await fetchDependabotAlerts({ token: 't0k', fetchImpl });
    expect(view).toMatchObject({ state: 'ok', total: 0, alerts: [] });
  });

  it('marks a full page as limited', async () => {
    const page = Array.from({ length: DEPENDABOT_PAGE_SIZE }, (_, i) => makeAlert(i + 1, 'low'));
    const { fetchImpl } = makeFetch(ok(page));
    const view = await fetchDependabotAlerts({ token: 't0k', fetchImpl });
    expect(view.limited).toBe(true);
  });

  it.each([403, 404])('returns state no_access when GitHub answers %i (token lacks the permission)', async (status) => {
    const { fetchImpl } = makeFetch(jsonResponse({ message: 'Resource not accessible' }, status, { 'x-ratelimit-remaining': '4000' }));
    const view = await fetchDependabotAlerts({ token: 't0k', fetchImpl });
    expect(view).toMatchObject({ state: 'no_access', githubStatus: status, total: 0, alerts: [] });
    expect(Number.isNaN(Date.parse(view.fetchedAt))).toBe(false);
  });

  it('throws a rate-limited 502 when a 403 comes from the rate limit', async () => {
    const { fetchImpl } = makeFetch(jsonResponse({ message: 'API rate limit exceeded' }, 403, { 'x-ratelimit-remaining': '0' }));
    await expect(fetchDependabotAlerts({ token: 't0k', fetchImpl })).rejects.toMatchObject({ status: 502, rateLimited: true });
  });

  it('throws a 502 naming the GitHub status on a server error', async () => {
    const { fetchImpl } = makeFetch(jsonResponse({}, 500));
    await expect(fetchDependabotAlerts({ token: 't0k', fetchImpl })).rejects.toMatchObject({ status: 502, githubStatus: 500 });
  });

  it('throws a 502 when GitHub cannot be reached', async () => {
    const fetchImpl = vi.fn().mockRejectedValue(new Error('ECONNRESET'));
    await expect(fetchDependabotAlerts({ token: 't0k', fetchImpl })).rejects.toMatchObject({ status: 502, githubStatus: null });
  });

  it('throws a 502 when the body is not a list', async () => {
    const { fetchImpl } = makeFetch(ok({ message: 'odd' }));
    await expect(fetchDependabotAlerts({ token: 't0k', fetchImpl })).rejects.toMatchObject({ status: 502 });
  });

  it('logs counts and statuses under its own prefix, never package names, advisory text or the token', async () => {
    const { fetchImpl } = makeFetch(ok([makeAlert(1, 'medium')]));
    await fetchDependabotAlerts({ token: 'SECRET-TOKEN', fetchImpl });
    const failing = makeFetch(jsonResponse({}, 403, { 'x-ratelimit-remaining': '10' }));
    await fetchDependabotAlerts({ token: 'SECRET-TOKEN', fetchImpl: failing.fetchImpl });
    expect(spies[0]).toHaveBeenCalledWith(
      expect.objectContaining({ counts: expect.objectContaining({ medium: 1 }), total: 1 }),
      '[ai-lab/dependabot] fetched alerts',
    );
    expect(logged()).toContain('[ai-lab/dependabot]');
    expect(logged()).not.toContain('SECRET');
  });
});
