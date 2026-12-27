/**
 * Deploy results by push (#549 part 3): the push built from a deploy report,
 * and the runner the deploy's report step uses (send and settings injected, so
 * nothing is sent). The real send is in tests/db/reminders.db.test.js.
 */
import { describe, it, expect, vi } from 'vitest';
import { generateVAPIDKeys } from 'web-push';
import { buildDeployPush, deployCounts, runDeployReportPush } from '../../utils/deployReportPush.js';
import { parseDeployReport } from '../../utils/deployReport.js';

const vapid = generateVAPIDKeys();
const ENV = { VAPID_PUBLIC_KEY: vapid.publicKey, VAPID_PRIVATE_KEY: vapid.privateKey, VAPID_SUBJECT: 'https://andykeys.me', DEPLOY_ENV: 'prod' };

const report = ({ verdict = 'COMPLETE', env = 'prod', branch = 'dev', sha = '1234abcdef', from = '', to = '', lines = [], problems = [] } = {}) => [
  'DEPLOY-REPORT v1', `verdict: ${verdict}`, `env: ${env}`, `branch: ${branch}`, `sha: ${sha}`, `from: ${from}`, `to: ${to}`,
  'started: 1798000000', 'finished: 1798000300', 'log: ~/logs/prod-deploy.log', '@@report', ...lines, '@@problems', ...problems, '',
].join('\n');

const COUNTS = [
  '[deploy:health] step=3 status=ok',
  '[deploy:vitest] step=5 suite=backend engine=vitest status=ok tests=812 passed=812 failed=0',
  '[deploy:regression] step=9 suite=regression engine=curl status=ok tests=45 passed=45 failed=0',
];

describe('deployCounts', () => {
  it('reads passed/failed from the vitest and regression lines only', () => {
    expect(deployCounts(COUNTS)).toEqual({ vitest: { passed: 812, failed: 0 }, regression: { passed: 45, failed: 0 } });
  });

  it('ignores anything not digits; the last line of each kind wins', () => {
    expect(deployCounts([
      '[deploy:vitest] status=failed passed=abc failed=2',
      '[deploy:vitest] status=failed passed=10 failed=3',
      '[deploy:admin-e2e] status=ok passed=99 failed=0',
    ])).toEqual({ vitest: { passed: 10, failed: 3 } });
  });
});

describe('buildDeployPush', () => {
  it('COMPLETE: title, branch@sha and both counts', () => {
    expect(buildDeployPush(parseDeployReport(report({ lines: COUNTS })))).toEqual({
      title: 'Deploy COMPLETE — prod',
      body: 'dev@1234abc\nVitest 812 passed, 0 failed\nRegression 45 passed, 0 failed',
      url: '/admin/deploy.html', tag: 'deploy', kind: 'deploy',
    });
  });

  it('skipped tests are named, known suites only (#742)', () => {
    const body = (line) => buildDeployPush(parseDeployReport(report({ lines: [line] }))).body;
    expect(body('[deploy:tests] step=24 status=skipped suites=backend,browser reason=skip-flag')).toBe('dev@1234abc\nTests skipped: backend, browser');
    expect(body('[deploy:tests] step=24 status=skipped suites=hunter2,browser reason=skip-flag')).toBe('dev@1234abc\nTests skipped: browser');
  });

  it('ROLLED BACK names from → to', () => {
    const m = buildDeployPush(parseDeployReport(report({ verdict: 'ROLLED BACK', env: 'dev', from: '6c32cca000', to: '3329ba3fff' })));
    expect(m.title).toBe('Deploy ROLLED BACK — dev');
    expect(m.body).toBe('ROLLED BACK 6c32cca → 3329ba3');
  });

  it('FAILED early: no counts, still a push', () => {
    expect(buildDeployPush(parseDeployReport(report({ verdict: 'FAILED' })))).toMatchObject({ title: 'Deploy FAILED — prod', body: 'dev@1234abc' });
  });

  it('a hostile branch and problems section never reach the push', () => {
    const r = parseDeployReport(report({
      branch: 'x\rJWT_SECRET=abc owner@example.com',
      lines: [...COUNTS, '[deploy:env] SMTP_PASS=hunter2'],
      problems: ['eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ4In0.c2lnbmF0dXJl', 'FAIL tests/routes/posts.test.js > creates a draft', 'SMTP_PASS=hunter2'],
    }));
    const m = buildDeployPush(r);
    const all = JSON.stringify(m);
    for (const bad of ['=abc', 'owner@example.com', 'eyJ', 'posts.test.js', 'hunter2']) expect(all).not.toContain(bad);
    expect(m.title).not.toMatch(/[\r\n]/);
    expect(m.body.split('\n')[0]).not.toMatch(/\r/);
  });
});

describe('runDeployReportPush', () => {
  const on = async () => ({ deployResults: true });
  const sent = vi.fn(async () => ({ status: 'sent', sent: 2, failed: 0, removed: 0 }));

  it('VAPID unset → skipped/unset, settings never read', async () => {
    const readSettings = vi.fn(on);
    expect(await runDeployReportPush({ input: report(), env: { DEPLOY_ENV: 'prod' }, readSettings, send: sent }))
      .toEqual({ status: 'skipped', reason: 'unset', devices: 0 });
    expect(readSettings).not.toHaveBeenCalled();
  });

  it('VAPID half set → skipped/invalid', async () => {
    expect((await runDeployReportPush({ input: report(), env: { VAPID_PUBLIC_KEY: 'x' }, readSettings: on, send: sent })).reason).toBe('invalid');
  });

  it('not a report → skipped/bad-report', async () => {
    expect(await runDeployReportPush({ input: '', env: ENV, readSettings: on, send: sent })).toEqual({ status: 'skipped', reason: 'bad-report', devices: 0 });
  });

  it('switch off → skipped/off, nothing sent', async () => {
    const send = vi.fn();
    expect(await runDeployReportPush({ input: report(), env: ENV, readSettings: async () => ({ deployResults: false }), send }))
      .toEqual({ status: 'skipped', reason: 'off', devices: 0 });
    expect(send).not.toHaveBeenCalled();
  });

  it('settings unreadable → failed/db', async () => {
    expect(await runDeployReportPush({ input: report(), env: ENV, readSettings: async () => { throw new Error('ECONNREFUSED'); }, send: sent }))
      .toEqual({ status: 'failed', reason: 'db', devices: 0 });
  });

  it('a send that never answers → failed/timeout', async () => {
    expect(await runDeployReportPush({ input: report(), env: ENV, readSettings: on, send: () => new Promise(() => {}), timeoutMs: 50 }))
      .toEqual({ status: 'failed', reason: 'timeout', devices: 0 });
  });

  it('sent once, with the deploy message', async () => {
    const send = vi.fn(async () => ({ status: 'sent', sent: 2, failed: 1, removed: 0 }));
    expect(await runDeployReportPush({ input: report({ lines: COUNTS }), env: ENV, readSettings: on, send }))
      .toEqual({ status: 'sent', reason: 'sent', devices: 2 });
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0][0]).toMatchObject({ kind: 'deploy', title: 'Deploy COMPLETE — prod' });
    expect(send.mock.calls[0][1]).toMatchObject({ ttl: 3600 });
  });

  it.each([
    [{ status: 'skipped', reason: 'no-devices' }, { status: 'skipped', reason: 'no-devices', devices: 0 }],
    [{ status: 'failed', reason: 'error' }, { status: 'failed', reason: 'db', devices: 0 }],
    [{ status: 'failed', reason: 'all-failed', sent: 0 }, { status: 'failed', reason: 'all-failed', devices: 0 }],
  ])('maps %j', async (result, want) => {
    expect(await runDeployReportPush({ input: report(), env: ENV, readSettings: on, send: async () => result })).toEqual(want);
  });

  it('a send that throws → failed/error, never a throw', async () => {
    expect(await runDeployReportPush({ input: report(), env: ENV, readSettings: on, send: async () => { throw new Error('x'); } }))
      .toEqual({ status: 'failed', reason: 'error', devices: 0 });
  });
});
