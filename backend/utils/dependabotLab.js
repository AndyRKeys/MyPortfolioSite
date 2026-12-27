/**
 * AI Lab Security alerts card — fetch and shape open Dependabot alerts (#695).
 *
 * Reads GET /repos/{GITHUB_REPO}/dependabot/alerts?state=open live with
 * GITHUB_READ_TOKEN; nothing is stored. The endpoint needs a token with the
 * fine-grained permission "Dependabot alerts: read-only", so this never
 * runs without one: nothing is sent anonymously.
 *
 * A 403 or 404 that is not the rate limit means the token lacks the
 * permission (or Dependabot alerts are off for the repo): that is a state
 * the card shows, not an error. Anything else that fails throws a 502.
 *
 * Logs carry counts by severity, status codes and the rate-limit remaining
 * only: package names, versions and advisory text are never logged.
 */
import { logger } from './logger.js';
import { GITHUB_REPO } from './constants.js';
import { ghGet } from './githubLab.js';

const AREA = 'ai-lab/dependabot';

// One page; a full page is shown as "the first 100"
export const DEPENDABOT_PAGE_SIZE = 100;

const SEVERITY_RANK = { critical: 0, high: 1, medium: 2, low: 3, unknown: 4 };

// ── Shaping

function normaliseSeverity(value) {
  const s = String(value ?? '').toLowerCase();
  if (s === 'moderate') return 'medium';
  return s in SEVERITY_RANK ? s : 'unknown';
}

/** Keeps only the fields the card shows. */
export function shapeAlert(raw) {
  const vuln     = raw.security_vulnerability ?? {};
  const advisory = raw.security_advisory ?? {};
  const pkg      = raw.dependency?.package ?? vuln.package ?? {};
  return {
    number:    raw.number,
    severity:  normaliseSeverity(vuln.severity ?? advisory.severity),
    package:   pkg.name ?? null,
    ecosystem: pkg.ecosystem ?? null,
    scope:     raw.dependency?.scope ?? null,
    manifest:  raw.dependency?.manifest_path ?? null,
    summary:   advisory.summary ?? null,
    ghsaId:    advisory.ghsa_id ?? null,
    cveId:     advisory.cve_id ?? null,
    fixedIn:   vuln.first_patched_version?.identifier ?? null,
    createdAt: raw.created_at ?? null,
    url:       raw.html_url ?? null,
  };
}

/** Most severe first; within a severity the longest-open first. Returns a new array. */
export function sortAlerts(alerts) {
  return [...alerts].sort((a, b) =>
    (SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity])
    || String(a.createdAt ?? '').localeCompare(String(b.createdAt ?? '')));
}

function zeroCounts() {
  return Object.fromEntries(Object.keys(SEVERITY_RANK).map((s) => [s, 0]));
}

export function countBySeverity(alerts) {
  const counts = zeroCounts();
  for (const alert of alerts) counts[alert.severity] += 1;
  return counts;
}

/** The view with no alerts, for the no_token and no_access states. */
export function emptyView(state) {
  return { repo: GITHUB_REPO, state, fetchedAt: null, total: 0, limited: false, counts: zeroCounts(), alerts: [] };
}

// ── Fetch

/**
 * Fetches and shapes the open Dependabot alerts of GITHUB_REPO. `fetchImpl`
 * defaults to the global fetch, looked up at call time so tests can inject
 * a stub. Resolves to a view with state 'ok' or 'no_access'; throws a 502
 * (with .githubStatus and maybe .rateLimited) on any other failure.
 */
export async function fetchDependabotAlerts({ token, fetchImpl = globalThis.fetch } = {}) {
  if (!token) throw new Error('fetchDependabotAlerts needs GITHUB_READ_TOKEN: the alerts are never asked for anonymously');

  let res;
  try {
    res = await ghGet(`/repos/${GITHUB_REPO}/dependabot/alerts?state=open&per_page=${DEPENDABOT_PAGE_SIZE}`, {
      logPath: '/dependabot/alerts', kind: 'alerts', area: AREA, token, fetchImpl,
    });
  } catch (err) {
    if ((err.githubStatus === 403 || err.githubStatus === 404) && !err.rateLimited) {
      logger.warn({ githubStatus: err.githubStatus }, `[${AREA}] token cannot read alerts — needs Dependabot alerts: read-only`);
      return { ...emptyView('no_access'), githubStatus: err.githubStatus, fetchedAt: new Date().toISOString() };
    }
    throw err;
  }

  if (!Array.isArray(res.body)) {
    logger.warn({ rateLimitRemaining: res.rateLimitRemaining }, `[${AREA}] GitHub alerts response unusable — not a list`);
    throw Object.assign(new Error('GitHub alerts response is not a list'), { status: 502, githubStatus: 200 });
  }

  const alerts  = sortAlerts(res.body.map(shapeAlert));
  const counts  = countBySeverity(alerts);
  const limited = res.body.length >= DEPENDABOT_PAGE_SIZE;
  logger.info(
    { counts, total: alerts.length, limited, rateLimitRemaining: res.rateLimitRemaining },
    `[${AREA}] fetched alerts`,
  );

  return {
    repo:      GITHUB_REPO,
    state:     'ok',
    fetchedAt: new Date().toISOString(),
    total:     alerts.length,
    limited,
    counts,
    alerts,
  };
}
