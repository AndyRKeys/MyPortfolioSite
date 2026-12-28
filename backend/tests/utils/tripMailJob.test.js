/**
 * The trips mail check (#731) without a database: the Graph mail source (the
 * Trips folder under Inbox, paging, the message shape), Graph and token
 * failures, "not configured" logged once per boot, and the refusal of any
 * other mail source outside dev. What a message becomes (drafts, duplicates,
 * rejections) is tested on real PostgreSQL in tests/db/tripMail.db.test.js.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const scheduled = [];
vi.mock('node-cron', () => ({
  default: {
    schedule: vi.fn((expr, cb, opts) => {
      const task = { expr, cb, opts, stop: vi.fn(), destroy: vi.fn() };
      scheduled.push(task);
      return task;
    }),
  },
}));

import { logger } from '../../utils/logger.js';

// The repo root: next to backend/ when tests run from a checkout, /repo in the
// deployed backend container (the image holds backend/ only)
const REPO_ROOT = [fileURLToPath(new URL('../../../', import.meta.url)), '/repo/']
  .find((dir) => existsSync(`${dir}docker-compose.yml`));
const repoFile = (name) => readFileSync(`${REPO_ROOT}${name}`, 'utf8');
import { loggedText } from '../helpers/loggedText.js';
import { TRIPS_MAIL_CRON, TRIPS_MAIL_LOOKBACK_DAYS } from '../../utils/constants.js';
import {
  runTripMailCheck, graphMailSource, fakeMailSource, startTripMailJob, resetTripMailJobForTests,
  TRIPS_MAIL_LAST_RUN_KEY, MAIL_READ_SCOPE,
} from '../../utils/tripMailJob.js';

const NOW = new Date('2027-03-01T10:00:00Z');
const ENV = {
  DEPLOY_ENV: 'prod', OUTLOOK_CLIENT_ID: 'c', OUTLOOK_CLIENT_SECRET: 's', OUTLOOK_REFRESH_TOKEN: 'r',
  OUTLOOK_EMAIL: 'site@example.com', ADMIN_EMAIL: 'owner@example.com',
};
const FOLDER_ID = 'AAMk-trips';

// A db that only records the last-run write (these runs never reach the mail log)
function fakeDb() {
  return { query: vi.fn(async () => ({ rows: [], rowCount: 0 })), connect: vi.fn() };
}
const lastRunWrites = (db) => db.query.mock.calls.filter(([sql, params]) => /app_settings/.test(sql) && params?.[0] === TRIPS_MAIL_LAST_RUN_KEY);
const json = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => body });

const graphMessage = (over = {}) => ({
  internetMessageId: '<m1@example.com>',
  receivedDateTime: '2027-02-28T09:00:00Z',
  from: { emailAddress: { name: 'Owner', address: 'owner@example.com' } },
  subject: 'Your booking',
  body: { contentType: 'html', content: '<p>hi</p>' },
  internetMessageHeaders: [{ name: 'Authentication-Results', value: 'mx.microsoft.com 1; dmarc=pass header.from=example.com' }, { name: 'X-Other', value: 'y' }],
  ...over,
});

// fetch answering the folder lookup and the message pages
function graphFetch({ folders = [{ id: FOLDER_ID, displayName: 'Trips' }], pages = [[]], status = {} } = {}) {
  return vi.fn(async (url) => {
    const u = String(url);
    if (u.includes('/childFolders')) return status.folder ? json(status.folder, { error: { code: 'X' } }) : json(200, { value: folders });
    const page = u.includes('skiptoken=') ? Number(new URL(u).searchParams.get('$skiptoken')) : 0;
    if (status.messages) return json(status.messages, { error: { code: status.code ?? 'ErrorInternalServerError', message: 'nope' } });
    const next = page + 1 < pages.length
      ? { '@odata.nextLink': `https://graph.microsoft.com/v1.0/me/mailFolders/${FOLDER_ID}/messages?$skiptoken=${page + 1}` } : {};
    return json(200, { value: pages[page], ...next });
  });
}

let spies;
beforeEach(() => {
  resetTripMailJobForTests();
  scheduled.length = 0;
  spies = ['debug', 'info', 'warn', 'error'].map((l) => vi.spyOn(logger, l));
});
afterEach(() => { vi.restoreAllMocks(); });
const logged = () => loggedText(spies);

describe('constants', () => {
  it('every 5 minutes, reading 30 days back', () => {
    expect(TRIPS_MAIL_CRON).toBe('*/5 * * * *');
    expect(TRIPS_MAIL_LOOKBACK_DAYS).toBe(30);
  });
});

describe('graphMailSource', () => {
  it('finds the Trips folder under Inbox, asks Mail.Read, reads 30 days back and maps each message', async () => {
    const getToken = vi.fn(async () => 'tok');
    const fetchImpl = graphFetch({ pages: [[graphMessage(), graphMessage({ internetMessageId: '<m2@x>', body: { contentType: 'text', content: 'plain' } })]] });
    const since = new Date('2027-01-30T10:00:00Z');
    const list = await graphMailSource.list({ since, env: ENV, fetchImpl, getToken });

    expect(getToken).toHaveBeenCalledWith(MAIL_READ_SCOPE);
    expect(MAIL_READ_SCOPE).toBe('https://graph.microsoft.com/Mail.Read');
    const [folderUrl, folderOpts] = fetchImpl.mock.calls[0];
    expect(folderOpts.headers.Authorization).toBe('Bearer tok');
    const fu = new URL(folderUrl);
    expect(fu.pathname).toBe('/v1.0/me/mailFolders/inbox/childFolders');
    expect(fu.searchParams.get('$filter')).toBe("displayName eq 'Trips'");
    const mu = new URL(fetchImpl.mock.calls[1][0]);
    expect(mu.pathname).toBe(`/v1.0/me/mailFolders/${FOLDER_ID}/messages`);
    expect(mu.searchParams.get('$filter')).toBe('receivedDateTime ge 2027-01-30T10:00:00Z');
    expect(mu.searchParams.get('$select')).toBe('internetMessageId,receivedDateTime,from,subject,body,internetMessageHeaders');
    expect(mu.searchParams.get('$top')).toBe('50');

    expect(list[0]).toEqual({
      internetMessageId: '<m1@example.com>', receivedDateTime: '2027-02-28T09:00:00Z', from: 'owner@example.com',
      subject: 'Your booking', html: '<p>hi</p>', text: null,
      headers: [{ name: 'Authentication-Results', value: 'mx.microsoft.com 1; dmarc=pass header.from=example.com' }, { name: 'X-Other', value: 'y' }],
    });
    expect(list[1]).toMatchObject({ html: null, text: 'plain' });
  });

  it('uses TRIPS_MAIL_FOLDER, with a quote doubled', async () => {
    const fetchImpl = graphFetch();
    await graphMailSource.list({ since: NOW, env: { ...ENV, TRIPS_MAIL_FOLDER: "Andy's trips" }, fetchImpl, getToken: async () => 't' });
    expect(new URL(fetchImpl.mock.calls[0][0]).searchParams.get('$filter')).toBe("displayName eq 'Andy''s trips'");
  });

  it('follows @odata.nextLink until the last page', async () => {
    const fetchImpl = graphFetch({ pages: [[graphMessage()], [graphMessage({ internetMessageId: '<m2@x>' })], [graphMessage({ internetMessageId: '<m3@x>' })]] });
    const list = await graphMailSource.list({ since: NOW, env: ENV, fetchImpl, getToken: async () => 't' });
    expect(list.map((m) => m.internetMessageId)).toEqual(['<m1@example.com>', '<m2@x>', '<m3@x>']);
    expect(fetchImpl).toHaveBeenCalledTimes(4);
  });

  it('a missing folder is an error naming the folder', async () => {
    const fetchImpl = graphFetch({ folders: [] });
    await expect(graphMailSource.list({ since: NOW, env: ENV, fetchImpl, getToken: async () => 't' }))
      .rejects.toMatchObject({ code: 'folder-not-found' });
  });
});

describe('runTripMailCheck — Graph and token failures', () => {
  it('Graph 403 ErrorAccessDenied → not-configured, one log line across two runs, the token asked for once', async () => {
    const getToken = vi.fn(async () => 'tok');
    const fetchImpl = graphFetch({ status: { messages: 403 }, code: 'ErrorAccessDenied' });
    const db = fakeDb();
    const first = await runTripMailCheck({ now: NOW, db, env: ENV, graph: { fetchImpl, getToken } });
    const second = await runTripMailCheck({ now: NOW, db, env: ENV, graph: { fetchImpl, getToken } });
    expect(first.result).toBe('not-configured');
    expect(second.result).toBe('not-configured');
    expect(getToken).toHaveBeenCalledTimes(1);
    expect(logged().match(/\[trips\/mail\] not configured/g)).toHaveLength(1);
    expect(logged()).toContain('reason=no-mail-read');
    expect(lastRunWrites(db)).toHaveLength(2);
    expect(JSON.parse(lastRunWrites(db)[0][1][1])).toMatchObject({ result: 'not-configured', at: NOW.toISOString() });
  });

  it('a refused token (no Mail.Read consent) → not-configured once, not asked again', async () => {
    const getToken = vi.fn(async () => { throw new Error('invalid_grant: AADSTS65001 consent required'); });
    const db = fakeDb();
    await runTripMailCheck({ now: NOW, db, env: ENV, graph: { fetchImpl: graphFetch(), getToken } });
    const again = await runTripMailCheck({ now: NOW, db, env: ENV, graph: { fetchImpl: graphFetch(), getToken } });
    expect(again.result).toBe('not-configured');
    expect(getToken).toHaveBeenCalledTimes(1);
    expect(logged().match(/\[trips\/mail\] not configured/g)).toHaveLength(1);
    expect(logged()).not.toContain('AADSTS65001');
  });

  it('no Outlook settings at all → not-configured, reason no-outlook, nothing fetched', async () => {
    const fetchImpl = graphFetch();
    const r = await runTripMailCheck({ now: NOW, db: fakeDb(), env: { DEPLOY_ENV: 'prod' }, graph: { fetchImpl, getToken: vi.fn() } });
    expect(r.result).toBe('not-configured');
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(logged()).toContain('reason=no-outlook');
  });

  it('Graph 500 → failed, status and code in the log, no mail log rows, and the next run tries again', async () => {
    const getToken = vi.fn(async () => 'tok');
    const fetchImpl = graphFetch({ status: { messages: 500 } });
    const db = fakeDb();
    const r = await runTripMailCheck({ now: NOW, db, env: ENV, graph: { fetchImpl, getToken } });
    expect(r).toMatchObject({ result: 'failed', checked: 0, imported: 0 });
    expect(logged()).toMatch(/\[trips\/mail\] graph failed — status=500 code=ErrorInternalServerError/);
    expect(db.query.mock.calls.some(([sql]) => /trip_mail_log|trip_bookings/.test(sql))).toBe(false);
    expect(JSON.parse(lastRunWrites(db)[0][1][1])).toMatchObject({ result: 'failed' });
    await runTripMailCheck({ now: NOW, db, env: ENV, graph: { fetchImpl, getToken } });
    expect(getToken).toHaveBeenCalledTimes(2);
  });

  it('a network error reaching the token endpoint → failed, not latched as not-configured', async () => {
    const getToken = vi.fn(async () => { throw new TypeError('fetch failed'); });
    const r = await runTripMailCheck({ now: NOW, db: fakeDb(), env: ENV, graph: { fetchImpl: graphFetch(), getToken } });
    expect(r.result).toBe('failed');
    await runTripMailCheck({ now: NOW, db: fakeDb(), env: ENV, graph: { fetchImpl: graphFetch(), getToken } });
    expect(getToken).toHaveBeenCalledTimes(2);
  });

  it('a missing Trips folder → failed with a folder line', async () => {
    const r = await runTripMailCheck({ now: NOW, db: fakeDb(), env: ENV, graph: { fetchImpl: graphFetch({ folders: [] }), getToken: async () => 't' } });
    expect(r.result).toBe('failed');
    expect(logged()).toMatch(/\[trips\/mail\] folder not found — name=Trips parent=Inbox/);
  });

  it('an empty folder → ok with zero counts and the run line', async () => {
    const r = await runTripMailCheck({ now: NOW, db: fakeDb(), env: ENV, graph: { fetchImpl: graphFetch(), getToken: async () => 't' } });
    expect(r).toEqual({ result: 'ok', checked: 0, imported: 0, rejected: 0, unreadable: 0, duplicate: 0 });
    expect(logged()).toMatch(/\[trips\/mail\] run — checked=0 imported=0 rejected=0 unreadable=0 duplicate=0 ms=\d+/);
  });
});

describe('runTripMailCheck — the test mail source is dev only', () => {
  for (const deployEnv of ['prod', undefined, 'Dev', 'staging']) {
    it(`refuses fakeMailSource when DEPLOY_ENV=${deployEnv}: failed, a refusal line, nothing written`, async () => {
      const list = vi.fn(async () => [graphMessage()]);
      const db = fakeDb();
      const r = await runTripMailCheck({ now: NOW, db, env: { ...ENV, DEPLOY_ENV: deployEnv }, source: { list } });
      expect(r.result).toBe('failed');
      expect(list).not.toHaveBeenCalled();
      expect(db.query).not.toHaveBeenCalled();
      expect(db.connect).not.toHaveBeenCalled();
      expect(logged()).toMatch(/\[trips\/mail\] refused — reason=test-source-outside-dev/);
    });
  }

  it('fakeMailSource hands back copies of its messages', async () => {
    const msgs = [{ internetMessageId: '<a@x>' }];
    const out = await fakeMailSource(msgs).list({ since: NOW });
    expect(out).toEqual(msgs);
    expect(out[0]).not.toBe(msgs[0]);
  });

  it.skipIf(!REPO_ROOT)('the .env examples and compose files never offer a switch for the test source', () => {
    for (const f of ['.env.example', '.env.dev-server.example', 'docker-compose.yml', 'docker-compose.local.yml']) {
      expect(repoFile(f)).not.toMatch(/TRIPS_FAKE|FAKE_MAIL/i);
    }
  });
});

describe.skipIf(!REPO_ROOT)('configuration reaches the container (#357)', () => {
  it('docker-compose passes TRIPS_ALLOWED_SENDERS and TRIPS_MAIL_FOLDER to the backend, and the examples list them', () => {
    for (const f of ['docker-compose.yml', 'docker-compose.local.yml']) {
      const text = repoFile(f);
      expect(text).toContain('TRIPS_ALLOWED_SENDERS: ${TRIPS_ALLOWED_SENDERS:-}');
      expect(text).toContain('TRIPS_MAIL_FOLDER: ${TRIPS_MAIL_FOLDER:-}');
    }
    for (const f of ['.env.example', '.env.dev-server.example']) expect(repoFile(f)).toMatch(/^TRIPS_ALLOWED_SENDERS=$/m);
  });
});

describe('startTripMailJob', () => {
  it('registers one every-5-minutes job without overlap, replacing an earlier one', () => {
    startTripMailJob();
    startTripMailJob();
    expect(scheduled).toHaveLength(2);
    expect(scheduled[0].stop).toHaveBeenCalled();
    expect(scheduled[1].expr).toBe('*/5 * * * *');
    expect(scheduled[1].opts).toMatchObject({ name: 'trips-mail', noOverlap: true });
  });
});
