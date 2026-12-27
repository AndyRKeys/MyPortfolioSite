/**
 * Deploy report email (#689). After every dev and prod deploy (passed, failed
 * or rolled back) scripts/deploy/deploy-lib-report.sh → send_deploy_report_email
 * pipes this run's report into the backend container on stdin:
 *
 *   docker compose exec -T backend node scripts/send-deploy-report.js < report
 *
 * Input format (plain text, one value per line; never argv):
 *
 *   DEPLOY-REPORT v1
 *   verdict: COMPLETE | FAILED | ROLLED BACK
 *   env: dev | prod
 *   branch: <branch>          sha: <short sha>
 *   from: <sha>               to: <sha>            (rollbacks only)
 *   started: <epoch s>        finished: <epoch s>
 *   log: <deploy log path on the host>
 *   @@report
 *   <every [deploy:…] line of this run, as in the report box>
 *   @@problems
 *   <this run's [WARN] / [ERROR] / [FAIL] lines and failed test names>
 *
 * Everything here is pure except runDeployReportEmail, whose transport is
 * injected, so tests never send mail. Branch names come from git and log lines
 * from test output: every value is HTML-escaped and passed through
 * redactReportLine (emails, JWTs, Bearer tokens, secret-looking KEY=value).
 */
import { escapeHtml } from './html.js';
import { redactEmail } from './email.js';

export const MAX_INPUT_BYTES = 512 * 1024;
export const MAX_REPORT_LINES = 150;
export const MAX_PROBLEM_LINES = 100;
export const MAX_LINE_CHARS = 300;

const VERDICTS = ['COMPLETE', 'FAILED', 'ROLLED BACK'];
const ICONS = { COMPLETE: '✅', FAILED: '❌', 'ROLLED BACK': '↩️' };
const COLOURS = { COMPLETE: '#1e7e34', FAILED: '#b00020', 'ROLLED BACK': '#9a6700' };

// ── Parsing

export function parseDeployReport(input) {
  const lines = String(input ?? '').replace(/\r\n?/g, '\n').split('\n');
  if (lines[0]?.trim() !== 'DEPLOY-REPORT v1') return null;

  const header = {};
  const reportLines = [];
  const problems = [];
  let section = 'header';
  for (const line of lines.slice(1)) {
    if (line === '@@report') { section = 'report'; continue; }
    if (line === '@@problems') { section = 'problems'; continue; }
    if (section === 'header') {
      const m = line.match(/^([a-z]+):\s?(.*)$/);
      if (m) header[m[1]] = m[2].trim();
    } else if (line.trim() !== '') {
      (section === 'report' ? reportLines : problems).push(line);
    }
  }

  const num = (v) => (/^\d+$/.test(v ?? '') ? Number(v) : null);
  return {
    verdict: VERDICTS.includes(header.verdict) ? header.verdict : 'FAILED',
    env: header.env || 'unknown',
    branch: header.branch || 'unknown',
    sha: header.sha || 'unknown',
    from: header.from || '',
    to: header.to || '',
    startedAt: num(header.started),
    finishedAt: num(header.finished),
    logPath: header.log || 'the deploy log on the server',
    reportLines,
    problems,
  };
}

// ── Redaction (same key patterns as redact_env in deploy-lib-env.sh, plus JWTs)

const SECRET_KV = /\b([A-Z0-9_]*(?:SECRET|TOKEN|PASS|KEY|REFRESH|CREDENTIAL|WEBHOOK)[A-Z0-9_]*)=("[^"]*"|'[^']*'|\S+)/g;
const JWT = /\beyJ[\w-]+\.[\w-]+\.[\w-]+/g;
const BEARER = /\bBearer\s+[\w.~+/=-]+/gi;
const EMAIL = /[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g;

export function redactReportLine(line) {
  return String(line ?? '')
    .replace(JWT, '[redacted-jwt]')
    .replace(BEARER, 'Bearer [redacted]')
    .replace(SECRET_KV, '$1=[redacted]')
    .replace(EMAIL, (m) => redactEmail(m));
}

// ── Formatting helpers

// Control characters (incl. CR/LF) out, so a branch name can't add header lines
const oneLine = (s) => String(s ?? '').replace(/[\u0000-\u001f\u007f]+/g, ' ').trim();
const clip = (s) => (s.length > MAX_LINE_CHARS ? `${s.slice(0, MAX_LINE_CHARS - 1)}…` : s);
const clean = (s) => clip(redactReportLine(oneLine(s)));
const short = (sha) => oneLine(sha).slice(0, 7) || 'unknown';

// Shared with the deploy push (utils/deployReportPush.js, #549): the same cleaning
export { clean as cleanReportValue, short as shortSha };

const UK_TIME = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Europe/London', day: 'numeric', month: 'short', year: 'numeric',
  hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false, timeZoneName: 'short',
});

function ukTime(epochSeconds) {
  return epochSeconds == null ? 'unknown' : UK_TIME.format(new Date(epochSeconds * 1000));
}

function duration(start, end) {
  if (start == null || end == null || end < start) return 'unknown';
  const s = end - start;
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = String(s % 60).padStart(2, '0');
  return h ? `${h}h ${String(m).padStart(2, '0')}m ${sec}s` : `${m}m ${sec}s`;
}

// Keep the first `max` lines; say how many were cut and where the rest is
function capLines(lines, max, logPath) {
  const kept = lines.slice(0, max).map(clean);
  const cut = lines.length - kept.length;
  return { kept, note: cut > 0 ? `… ${cut} more lines not shown — see ${oneLine(logPath)} on the server` : '' };
}

// Next steps the deploy already prints, plus where to look after a failure
function nextSteps(r) {
  const steps = [];
  const all = [...r.reportLines, ...r.problems];
  if (all.some((l) => l.includes('[deploy:daemon-install]') && l.includes('restart=needed'))) {
    steps.push('Restart the deploy daemon to load the new copy: sudo systemctl restart deploy-daemon');
  }
  if (all.some((l) => l.includes('[deploy:outlook]') && l.includes('reason=token-invalid'))) {
    steps.push('Refresh the Outlook token (magic-link emails will not send): node scripts/generate-outlook-refresh-token.js');
  }
  if (r.verdict === 'ROLLED BACK') {
    steps.push(`${short(r.to)} (the previous commit) is serving again. Fix the failure above, then deploy again. Full log: ${oneLine(r.logPath)}`);
  } else if (r.verdict === 'FAILED') {
    steps.push(`Check the failure above and the full log: ${oneLine(r.logPath)}`);
  }
  return steps;
}

// ── Email builder

export function buildDeployReportEmail(r) {
  const env = oneLine(r.env);
  const subject = r.verdict === 'ROLLED BACK'
    ? `${ICONS[r.verdict]} ${env} deploy ROLLED BACK ${short(r.from)} → ${short(r.to)}`
    : `${ICONS[r.verdict]} ${env} deploy ${r.verdict} — ${oneLine(r.branch)}@${short(r.sha)}`;

  const facts = [
    ['Verdict', r.verdict === 'ROLLED BACK' ? `ROLLED BACK ${short(r.from)} → ${short(r.to)}` : r.verdict],
    ['Env', env],
    ['Branch', clean(r.branch)],
    ['Commit', short(r.sha)],
    ['Started', ukTime(r.startedAt)],
    ['Finished', ukTime(r.finishedAt)],
    ['Duration', duration(r.startedAt, r.finishedAt)],
  ];
  const report = capLines(r.reportLines, MAX_REPORT_LINES, r.logPath);
  const problems = capLines(r.problems, MAX_PROBLEM_LINES, r.logPath);
  const steps = nextSteps(r).map(clean);

  const text = [
    `${ICONS[r.verdict]} ${env} deploy ${r.verdict}`,
    '',
    ...facts.map(([k, v]) => `${`${k}:`.padEnd(9)} ${v}`),
    '',
    'Deploy report',
    ...report.kept.map((l) => `  ${l}`),
    ...(report.note ? [`  ${report.note}`] : []),
    '',
    r.problems.length ? `Warnings and failures (${r.problems.length})` : 'Warnings and failures: none',
    ...problems.kept.map((l) => `  ${l}`),
    ...(problems.note ? [`  ${problems.note}`] : []),
    '',
    steps.length ? 'Next steps' : 'Next steps: none',
    ...steps.map((s) => `  - ${s}`),
    '',
    'Sent by the deploy (#689). Turn it down with DEPLOY_REPORT_EMAIL=failures or off in .env.',
  ].join('\n');

  const pre = (lines, note) => `<pre style="font-family:monospace;font-size:12px;white-space:pre-wrap;background:#f6f8fa;padding:8px;border-radius:4px">${
    lines.map(escapeHtml).join('\n')}${note ? `\n${escapeHtml(note)}` : ''}</pre>`;
  const html = `<h2 style="color:${COLOURS[r.verdict]};font-family:sans-serif">${escapeHtml(`${ICONS[r.verdict]} ${env} deploy ${r.verdict}`)}</h2>
<table style="font-family:monospace;font-size:13px">
${facts.map(([k, v]) => `  <tr><td>${escapeHtml(k)}&nbsp;</td><td>${escapeHtml(v)}</td></tr>`).join('\n')}
</table>
<h3 style="font-family:sans-serif">Deploy report</h3>
${pre(report.kept, report.note)}
<h3 style="font-family:sans-serif">${r.problems.length ? `Warnings and failures (${r.problems.length})` : 'Warnings and failures: none'}</h3>
${r.problems.length ? pre(problems.kept, problems.note) : ''}
<h3 style="font-family:sans-serif">${steps.length ? 'Next steps' : 'Next steps: none'}</h3>
${steps.length ? `<ul>${steps.map((s) => `<li><code>${escapeHtml(s)}</code></li>`).join('')}</ul>` : ''}
<p style="color:#666;font-size:12px;font-family:sans-serif">Sent by the deploy (#689). Turn it down with DEPLOY_REPORT_EMAIL=failures or off in .env.</p>`;

  return { subject, text, html };
}

// ── Runner (used by backend/scripts/send-deploy-report.js)
// Returns { status: 'ok'|'skipped'|'failed', reason }. Never throws.

export async function runDeployReportEmail({ input, env = process.env, isConfigured, send }) {
  const to = env.ADMIN_EMAIL;
  if (!to) return { status: 'skipped', reason: 'no-admin-email' };
  if (!isConfigured()) return { status: 'skipped', reason: 'email-not-configured' };

  const report = parseDeployReport(String(input ?? '').slice(0, MAX_INPUT_BYTES));
  if (!report) return { status: 'skipped', reason: 'bad-report' };

  const { subject, text, html } = buildDeployReportEmail(report);
  try {
    await send({ to, subject, text, html });
    return { status: 'ok', reason: 'sent' };
  } catch (err) {
    // Reason only, on one line: never the credentials or the error object
    return { status: 'failed', reason: oneLine(String(err?.message || err).replace(/\s+/g, ' ')).slice(0, 200) };
  }
}
