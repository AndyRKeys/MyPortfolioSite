/**
 * The trips mail check (#731) without a database: the Graph mail source (the
 * Trips folder under Inbox, paging, the message shape), Graph and token
 * failures, "not configured" logged once per boot, and the refusal of any
 * other mail source outside dev. What a message becomes (drafts, duplicates,
 * rejections) is tested on real PostgreSQL in tests/db/tripMail.db.test.js;
 * here only the push and the file line made from a filed email (#768), and
 * PDF attachments (#760): fetched only for an accepted sender, their text
 * reaching the model, a failed PDF or fetch still leaving a draft, and the
 * counts-only pdf line (filed through a fake client that saves anything).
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
  TRIPS_MAIL_LAST_RUN_KEY, MAIL_READ_SCOPE, isTripMailCheckRunning, filedPush, filedLine, pdfLine,
} from '../../utils/tripMailJob.js';
import { MailCheckError } from '../../utils/tripMailGraph.js';
import { makePdf } from '../helpers/makePdf.js';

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
const lastRunWrites = (db) => db.query.mock.calls.filter(([sql, params]) => /INSERT INTO app_settings/.test(sql) && params?.[0] === TRIPS_MAIL_LAST_RUN_KEY);
const json = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => body });

const graphMessage = (over = {}) => ({
  internetMessageId: '<m1@example.com>',
  receivedDateTime: '2027-02-28T09:00:00Z',
  from: { emailAddress: { name: 'Owner', address: 'owner@example.com' } },
  subject: 'Your booking',
  body: { contentType: 'html', content: '<p>hi</p>' },
  internetMessageHeaders: [{ name: 'Authentication-Results', value: 'mx.microsoft.com 1; dmarc=pass header.from=example.com' }, { name: 'X-Other', value: 'y' }],
  webLink: 'https://outlook.live.com/owa/?ItemID=AAMk%2Bsample&exvsurl=1&viewmodel=ReadMessageItem',
  id: 'AAMk-m1', hasAttachments: false,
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

describe('fakeMailSource().pdfAttachments (#760)', () => {
  const pdf = (n = 100) => { const b = new Uint8Array(n).fill(0x20); b.set([0x25, 0x50, 0x44, 0x46, 0x2d]); return b; };
  const pdfAtt = (over = {}) => ({ name: 'ticket.pdf', contentType: 'application/pdf', isInline: false, bytes: pdf(), ...over });

  it('applies the same filter and caps as the Graph source', async () => {
    const source = fakeMailSource([]);
    const out = await source.pdfAttachments({
      attachments: [
        pdfAtt({ isInline: true }),
        pdfAtt({ '@odata.type': '#microsoft.graph.itemAttachment' }),
        pdfAtt({ contentType: 'image/png', name: 'logo.png' }),
        pdfAtt({ bytes: new TextEncoder().encode('not a pdf at all') }),
        pdfAtt({ bytes: pdf(10485761) }),
        pdfAtt({ contentType: 'application/octet-stream', name: 'E-TICKET.PDF', bytes: pdf(200) }),
        pdfAtt({ bytes: pdf(300) }),
        pdfAtt({ bytes: pdf(400) }),
        pdfAtt(),
      ],
    });
    expect(out.pdfs.map((p) => [p.index, p.bytes.length])).toEqual([[5, 200], [6, 300]]);
    expect(out.skipped).toEqual({ inline: 1, item: 1, 'not-pdf': 2, 'too-big': 1, 'over-count': 2 });
  });

  it('no attachments → nothing', async () => {
    expect(await fakeMailSource([]).pdfAttachments({})).toEqual({ pdfs: [], skipped: {} });
  });
});

describe('runTripMailCheck — PDF attachments (#760)', () => {
  const DEV_ENV = { ...ENV, DEPLOY_ENV: 'dev' };
  const AUTH = [{ name: 'Authentication-Results', value: 'mx.microsoft.com 1; dmarc=pass action=none header.from=example.com' }];
  // Made up: no real airline, route or name
  const PDF_TEXT = 'Flight ZZ 123 from AAA to AAB on 14 March 2099 at 09:15';
  const ticket = () => ({ name: 'e-ticket.pdf', contentType: 'application/pdf', isInline: false,
    bytes: makePdf({ pages: [[{ text: 'E-TICKET', x: 60, y: 780, size: 18, bold: true }, { text: PDF_TEXT, x: 60, y: 740 }]] }) });
  const mail = (over = {}) => ({
    internetMessageId: '<pdf-1@example.com>', receivedDateTime: '2099-03-01T09:00:00Z', from: 'owner@example.com',
    subject: 'Your e-ticket', text: 'Your e-ticket is attached.', html: null, headers: AUTH, attachments: [ticket()], ...over,
  });

  // A client for fileMessage that saves whatever it is given: bookings and
  // the log row get ids, every other query (duplicate checks, trip match) finds nothing
  function filingDb() {
    const saved = [];
    const logRows = [];
    const query = vi.fn(async (sql, params) => {
      if (/INSERT INTO trip_bookings/.test(sql)) { saved.push({ type: params[1], title: params[3] }); return { rows: [{ id: `b${saved.length}` }] }; }
      if (/INSERT INTO trip_segments/.test(sql)) return { rows: [{ id: 's1' }] };
      if (/INSERT INTO trip_mail_log/.test(sql)) { logRows.push({ outcome: params[2] }); return { rows: [{ id: 7 }] }; }
      return { rows: [], rowCount: 0 };
    });
    return { query, connect: vi.fn(async () => ({ query, release: vi.fn() })), saved, logRows };
  }
  const run = (over) => runTripMailCheck({ now: NOW, env: DEV_ENV, readSettings: async () => null, send: async () => ({}), ...over });
  const pdfLines = () => spies.flatMap((s) => s.mock.calls).map((c) => c.find((a) => typeof a === 'string'))
    .filter((t) => /\[trips\/mail\] pdf —/.test(t ?? ''));

  it('never lists attachments of a rejected sender', async () => {
    const source = fakeMailSource([mail({ from: 'stranger@example.net' })]);
    const pdfAttachments = vi.spyOn(source, 'pdfAttachments');
    const readPdfsImpl = vi.fn();
    const db = filingDb();
    const r = await run({ db, source, readPdfsImpl, ollama: vi.fn(async () => '{}') });
    expect(r.rejected).toBe(1);
    expect(pdfAttachments).not.toHaveBeenCalled();
    expect(readPdfsImpl).not.toHaveBeenCalled();
    expect(pdfLines()).toEqual([]);
  });

  it('reads PDFs of an accepted email and passes them to the reader', async () => {
    const prompts = [];
    const ollama = vi.fn(async (prompt) => { prompts.push(prompt); return '{"bookings":[]}'; });
    const db = filingDb();
    const r = await run({ db, source: fakeMailSource([mail()]), ollama });
    expect(r.result).toBe('ok');
    expect(prompts.some((p) => p.includes('=== Attachment 1 (PDF, 1 pages) ===') && p.includes(PDF_TEXT))).toBe(true);
    const lines = pdfLines();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/^\[trips\/mail\] pdf — found=1 read=1 pages=1 chars=\d+ ocr_pages=0 skipped=none failed=none ms=\d+$/);
    expect(db.saved).toHaveLength(1);
    // never the attachment's name in a log line
    expect(logged()).not.toContain('e-ticket.pdf');
  }, 30_000);

  it('an email without attachments fetches nothing and logs no pdf line', async () => {
    const source = fakeMailSource([mail({ attachments: undefined })]);
    const pdfAttachments = vi.spyOn(source, 'pdfAttachments');
    await run({ db: filingDb(), source, ollama: async () => '{"bookings":[]}' });
    expect(pdfAttachments).not.toHaveBeenCalled();
    expect(pdfLines()).toEqual([]);
  });

  it('a PDF that fails still leaves a draft', async () => {
    const readPdfsImpl = vi.fn(async () => ({ results: [], failed: { timeout: 1 }, pages: 0, chars: 0 }));
    const db = filingDb();
    const r = await run({ db, source: fakeMailSource([mail()]), readPdfsImpl, ollama: async () => '{"bookings":[]}' });
    expect(readPdfsImpl).toHaveBeenCalledTimes(1);
    expect(r.imported + r.unreadable).toBe(1);
    expect(db.saved).toHaveLength(1);
    expect(['imported', 'unreadable']).toContain(db.logRows[0].outcome);
    expect(pdfLines()[0]).toMatch(/ found=1 read=0 pages=0 chars=0 ocr_pages=0 skipped=none failed=timeout:1 /);
  });

  it('counts the pages read by OCR on the pdf line', async () => {
    const readPdfsImpl = vi.fn(async () => ({
      results: [{ ok: true, pages: [{ number: 1, lines: [{ text: 'Day 1 Stubtown', size: 1.6, heading: true }] }], pageCount: 1, readPages: 1, chars: 14, cut: 0, ocr: true, ocrPages: 1 }],
      failed: {}, pages: 1, chars: 14, ocrPages: 1,
    }));
    await run({ db: filingDb(), source: fakeMailSource([mail()]), readPdfsImpl, ollama: async () => '{"bookings":[]}' });
    expect(pdfLines()[0]).toMatch(/ found=1 read=1 pages=1 chars=14 ocr_pages=1 skipped=none failed=none /);
    expect(logged()).not.toContain('Stubtown');
  });

  it('a fetch error is counted and the email still read', async () => {
    const source = fakeMailSource([mail()]);
    source.pdfAttachments = vi.fn(async () => { throw new MailCheckError('ErrorItemNotFound', { status: 404 }); });
    const readPdfsImpl = vi.fn();
    const db = filingDb();
    const r = await run({ db, source, readPdfsImpl, ollama: async () => '{"bookings":[]}' });
    expect(r.result).toBe('ok');
    expect(readPdfsImpl).not.toHaveBeenCalled();
    expect(db.saved).toHaveLength(1);
    expect(pdfLines()[0]).toMatch(/ found=0 read=0 pages=0 chars=0 ocr_pages=0 skipped=none failed=fetch:1 /);
    expect(logged()).toMatch(/\[trips\/mail\] pdf fetch failed — status=404 code=ErrorItemNotFound/);
  });

  it('a network error or timeout while fetching is counted the same way', async () => {
    const source = fakeMailSource([mail()]);
    source.pdfAttachments = vi.fn(async () => { throw new DOMException('timed out', 'TimeoutError'); });
    const db = filingDb();
    await run({ db, source, ollama: async () => '{"bookings":[]}' });
    expect(db.saved).toHaveLength(1);
    expect(pdfLines()[0]).toMatch(/ failed=fetch:1 /);
  });

  it('the fetch\'s skip counts and the reader\'s failures are on the line, sorted', async () => {
    const source = fakeMailSource([mail()]);
    source.pdfAttachments = vi.fn(async () => ({ pdfs: [{ bytes: new Uint8Array(1), index: 0 }, { bytes: new Uint8Array(1), index: 2 }, { bytes: new Uint8Array(1), index: 4 }], skipped: { 'not-pdf': 2, inline: 1 } }));
    const readPdfsImpl = vi.fn(async () => ({ results: [{ ok: true, pages: [], readPages: 2, chars: 40, cut: 0 }], failed: { 'ocr-missing': 1, encrypted: 1 }, pages: 2, chars: 40 }));
    const ollama = vi.fn(async () => '{"bookings":[]}');
    await run({ db: filingDb(), source, readPdfsImpl, ollama, graph: { fetchImpl: 'f' } });
    expect(source.pdfAttachments).toHaveBeenCalledWith(expect.objectContaining({ internetMessageId: '<pdf-1@example.com>' }), { fetchImpl: 'f' });
    expect(pdfLines()[0]).toMatch(/ found=3 read=1 pages=2 chars=40 ocr_pages=0 skipped=inline:1,not-pdf:2 failed=encrypted:1,ocr-missing:1 /);
  });

  it('pdfLine never carries a name or text', () => {
    const line = pdfLine({ found: 2, read: 1, pages: 3, chars: 900, ocrPages: 0, skipped: { 'too-big': 1 }, failed: {}, ms: 12, name: 'secret-ticket.pdf', text: 'ZZ 123' });
    expect(line).toMatch(/^\[trips\/mail\] pdf — found=\d+ read=\d+ pages=\d+ chars=\d+ ocr_pages=\d+ skipped=\S+ failed=\S+ ms=\d+$/);
    expect(line).toBe('[trips/mail] pdf — found=2 read=1 pages=3 chars=900 ocr_pages=0 skipped=too-big:1 failed=none ms=12');
    expect(line).not.toMatch(/secret|ZZ 123/);
  });
});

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
    expect(mu.searchParams.get('$select')).toBe('id,internetMessageId,receivedDateTime,from,subject,body,internetMessageHeaders,webLink,hasAttachments');
    expect(mu.searchParams.get('$select').split(',')).toEqual(expect.arrayContaining(['id', 'hasAttachments']));
    expect(mu.searchParams.get('$top')).toBe('50');

    expect(list[0]).toEqual({
      internetMessageId: '<m1@example.com>', receivedDateTime: '2027-02-28T09:00:00Z', from: 'owner@example.com',
      subject: 'Your booking', html: '<p>hi</p>', text: null,
      headers: [{ name: 'Authentication-Results', value: 'mx.microsoft.com 1; dmarc=pass header.from=example.com' }, { name: 'X-Other', value: 'y' }],
      webLink: 'https://outlook.live.com/owa/?ItemID=AAMk%2Bsample&exvsurl=1&viewmodel=ReadMessageItem',
      graphId: 'AAMk-m1', hasAttachments: false,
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

  it('refuses an @odata.nextLink off Graph (the token goes with it): bad-next-link, never fetched, the run failed', async () => {
    const fetchImpl = vi.fn(async (url) => {
      const u = String(url);
      if (u.includes('/childFolders')) return json(200, { value: [{ id: FOLDER_ID }] });
      if (u.startsWith('https://graph.microsoft.com/')) return json(200, { value: [graphMessage()], '@odata.nextLink': 'https://evil.example/v1.0/me/messages?$skiptoken=1' });
      return json(200, { value: [] });
    });
    await expect(graphMailSource.list({ since: NOW, env: ENV, fetchImpl, getToken: async () => 't' }))
      .rejects.toMatchObject({ code: 'bad-next-link' });
    expect(fetchImpl.mock.calls.some(([u]) => String(u).includes('evil.example'))).toBe(false);

    const db = fakeDb();
    const r = await runTripMailCheck({ now: NOW, db, env: ENV, graph: { fetchImpl, getToken: async () => 't' } });
    expect(r.result).toBe('failed');
    expect(logged()).toMatch(/\[trips\/mail\] graph failed — status=none code=bad-next-link/);
    expect(fetchImpl.mock.calls.some(([u]) => String(u).includes('evil.example'))).toBe(false);
    expect(db.query.mock.calls.some(([sql]) => /trip_mail_log/.test(sql))).toBe(false);
  });

  it('a lookalike host that only starts with Graph\'s name is refused too', async () => {
    const fetchImpl = vi.fn(async (url) => (String(url).includes('/childFolders')
      ? json(200, { value: [{ id: FOLDER_ID }] })
      : json(200, { value: [], '@odata.nextLink': 'https://graph.microsoft.com.evil.example/v1.0/x' })));
    await expect(graphMailSource.list({ since: NOW, env: ENV, fetchImpl, getToken: async () => 't' }))
      .rejects.toMatchObject({ code: 'bad-next-link' });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('stops paging after 40 pages with a warning, keeping what it read', async () => {
    let n = 0;
    const fetchImpl = vi.fn(async (url) => {
      if (String(url).includes('/childFolders')) return json(200, { value: [{ id: FOLDER_ID }] });
      n += 1;
      return json(200, { value: [graphMessage({ internetMessageId: `<m${n}@x>` })],
        '@odata.nextLink': `https://graph.microsoft.com/v1.0/me/mailFolders/${FOLDER_ID}/messages?$skiptoken=${n}` });
    });
    const list = await graphMailSource.list({ since: NOW, env: ENV, fetchImpl, getToken: async () => 't' });
    expect(list).toHaveLength(40);
    expect(fetchImpl).toHaveBeenCalledTimes(41);
    expect(logged()).toMatch(/\[trips\/mail\] stopped paging — pages=40 reason=too-many-messages/);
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
    expect(JSON.parse(lastRunWrites(db)[0][1][1])).toMatchObject({ result: 'not-configured' });
    // the recorded time is the run's finish: at or just after its start
    const at = Date.parse(JSON.parse(lastRunWrites(db)[0][1][1]).at);
    expect(at).toBeGreaterThanOrEqual(NOW.getTime());
    expect(at - NOW.getTime()).toBeLessThan(5_000);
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

  it('a token that worked this boot and is then refused → failed, reason token-refused, not latched', async () => {
    let refuse = false;
    const getToken = vi.fn(async () => { if (refuse) throw new Error('invalid_grant: AADSTS700082 expired'); return 'tok'; });
    const db = fakeDb();
    expect((await runTripMailCheck({ now: NOW, db, env: ENV, graph: { fetchImpl: graphFetch(), getToken } })).result).toBe('ok');
    refuse = true;
    const r = await runTripMailCheck({ now: NOW, db, env: ENV, graph: { fetchImpl: graphFetch(), getToken } });
    expect(r.result).toBe('failed');
    expect(JSON.parse(lastRunWrites(db).at(-1)[1][1])).toMatchObject({ result: 'failed', reason: 'token-refused' });
    expect(logged()).toMatch(/\[trips\/mail\] token refused — status=token code=invalid_grant/);
    expect(logged()).not.toMatch(/not configured/);
    expect(logged()).not.toContain('AADSTS700082');
    // Not latched: the next run asks for a token again
    await runTripMailCheck({ now: NOW, db, env: ENV, graph: { fetchImpl: graphFetch(), getToken } });
    expect(getToken).toHaveBeenCalledTimes(3);
  });

  it('a Graph 403 after an ok run is token-refused too', async () => {
    const db = fakeDb();
    await runTripMailCheck({ now: NOW, db, env: ENV, graph: { fetchImpl: graphFetch(), getToken: async () => 't' } });
    const r = await runTripMailCheck({ now: NOW, db, env: ENV, graph: { fetchImpl: graphFetch({ status: { messages: 403 } }), getToken: async () => 't' } });
    expect(r.result).toBe('failed');
    expect(JSON.parse(lastRunWrites(db).at(-1)[1][1])).toMatchObject({ reason: 'token-refused' });
  });

  for (const last of [{ result: 'ok' }, { result: 'failed', reason: 'token-refused' }]) {
    it(`after a restart, a refusal when the last recorded run was ${JSON.stringify(last)} → token-refused`, async () => {
      const db = fakeDb();
      db.query.mockImplementation(async (sql) => (/^SELECT value FROM app_settings/.test(sql)
        ? { rows: [{ value: JSON.stringify({ at: NOW.toISOString(), counts: {}, ...last }) }] } : { rows: [], rowCount: 0 }));
      const getToken = vi.fn(async () => { throw new Error('interaction_required: x'); });
      const r = await runTripMailCheck({ now: NOW, db, env: ENV, graph: { fetchImpl: graphFetch(), getToken } });
      expect(r.result).toBe('failed');
      expect(JSON.parse(lastRunWrites(db).at(-1)[1][1])).toMatchObject({ result: 'failed', reason: 'token-refused' });
    });
  }

  it('refused first (never worked, last recorded not ok) → still not-configured', async () => {
    const db = fakeDb();
    db.query.mockImplementation(async (sql) => (/^SELECT value FROM app_settings/.test(sql)
      ? { rows: [{ value: JSON.stringify({ at: NOW.toISOString(), result: 'not-configured', counts: {} }) }] } : { rows: [], rowCount: 0 }));
    const getToken = vi.fn(async () => { throw new Error('invalid_grant: x'); });
    const r = await runTripMailCheck({ now: NOW, db, env: ENV, graph: { fetchImpl: graphFetch(), getToken } });
    expect(r.result).toBe('not-configured');
    // then the token is fixed and restarted: ok, then refused again → token-refused
    resetTripMailJobForTests();
    getToken.mockImplementation(async () => 'tok');
    expect((await runTripMailCheck({ now: NOW, db, env: ENV, graph: { fetchImpl: graphFetch(), getToken } })).result).toBe('ok');
    getToken.mockImplementation(async () => { throw new Error('invalid_grant: x'); });
    expect((await runTripMailCheck({ now: NOW, db, env: ENV, graph: { fetchImpl: graphFetch(), getToken } })).result).toBe('failed');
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

describe('runTripMailCheck — Check now (#731)', () => {
  it('clearNotConfigured tries the token once more after a latch; still refused → not-configured, latched again', async () => {
    const getToken = vi.fn(async () => { throw new Error('invalid_grant: AADSTS65001 consent required'); });
    const db = fakeDb();
    const run = (over = {}) => runTripMailCheck({ now: NOW, db, env: ENV, graph: { fetchImpl: graphFetch(), getToken }, ...over });
    expect((await run()).result).toBe('not-configured');
    expect(getToken).toHaveBeenCalledTimes(1);
    expect((await run()).result).toBe('not-configured');
    expect(getToken).toHaveBeenCalledTimes(1);
    // Check now: asked again, refused again, latched again
    expect(await run({ clearNotConfigured: true })).toEqual({ result: 'not-configured', checked: 0, imported: 0, rejected: 0, unreadable: 0, duplicate: 0 });
    expect(getToken).toHaveBeenCalledTimes(2);
    expect((await run()).result).toBe('not-configured');
    expect(getToken).toHaveBeenCalledTimes(2);
  });

  it('clearNotConfigured after a latch, with the token now working → ok', async () => {
    let refuse = true;
    const getToken = vi.fn(async () => { if (refuse) throw new Error('invalid_grant: x'); return 'tok'; });
    const db = fakeDb();
    const run = (over = {}) => runTripMailCheck({ now: NOW, db, env: ENV, graph: { fetchImpl: graphFetch(), getToken }, ...over });
    expect((await run()).result).toBe('not-configured');
    refuse = false;
    expect((await run()).result).toBe('not-configured');
    expect((await run({ clearNotConfigured: true })).result).toBe('ok');
  });

  it('with no Outlook settings, clearNotConfigured is still not-configured and fetches nothing', async () => {
    const fetchImpl = graphFetch();
    const r = await runTripMailCheck({ now: NOW, db: fakeDb(), env: { DEPLOY_ENV: 'prod' }, clearNotConfigured: true, graph: { fetchImpl, getToken: vi.fn() } });
    expect(r.result).toBe('not-configured');
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('a run while one is going is refused as busy; isTripMailCheckRunning says so meanwhile', async () => {
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    const getToken = vi.fn(async () => { await gate; return 'tok'; });
    const db = fakeDb();
    expect(isTripMailCheckRunning()).toBe(false);
    const first = runTripMailCheck({ now: NOW, db, env: ENV, graph: { fetchImpl: graphFetch(), getToken } });
    expect(isTripMailCheckRunning()).toBe(true);
    const second = await runTripMailCheck({ now: NOW, db, env: ENV, graph: { fetchImpl: graphFetch(), getToken } });
    expect(second).toMatchObject({ result: 'failed', busy: true, checked: 0 });
    release();
    expect((await first).result).toBe('ok');
    expect(isTripMailCheckRunning()).toBe(false);
    // The refused run wrote no last run of its own
    expect(lastRunWrites(db)).toHaveLength(1);
  });

  it('the busy skip is logged at info, not warn: routine while a long run goes on', async () => {
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    const getToken = vi.fn(async () => { await gate; return 'tok'; });
    const db = fakeDb();
    const first = runTripMailCheck({ now: NOW, db, env: ENV, graph: { fetchImpl: graphFetch(), getToken } });
    await runTripMailCheck({ now: NOW, db, env: ENV, graph: { fetchImpl: graphFetch(), getToken } });
    release();
    await first;
    const [, info, warn] = spies;
    expect(loggedText(info)).toContain('run skipped — the previous run is still going');
    expect(loggedText(warn)).not.toContain('still going');
  });

  it('records the finish time as the run\'s at, so a long run doesn\'t leave Stats with a stale time', async () => {
    let clock = 1_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => clock);
    const RUN_MS = 25 * 60_000;
    // the run takes 25 minutes (a slow token call stands in for slow model passes)
    const getToken = vi.fn(async () => { clock += RUN_MS; return 'tok'; });
    const db = fakeDb();
    expect((await runTripMailCheck({ now: NOW, db, env: ENV, graph: { fetchImpl: graphFetch(), getToken } })).result).toBe('ok');
    expect(JSON.parse(lastRunWrites(db).at(-1)[1][1]).at).toBe(new Date(NOW.getTime() + RUN_MS).toISOString());
    expect(logged()).toMatch(new RegExp(`ms=${RUN_MS} result=ok`));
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

  it('refuses the test source when the process itself is prod, whatever env says', async () => {
    const before = process.env.DEPLOY_ENV;
    process.env.DEPLOY_ENV = 'prod';
    try {
      const list = vi.fn(async () => []);
      const db = fakeDb();
      const r = await runTripMailCheck({ now: NOW, db, env: { ...ENV, DEPLOY_ENV: 'dev' }, source: { list } });
      expect(r.result).toBe('failed');
      expect(list).not.toHaveBeenCalled();
      expect(db.query).not.toHaveBeenCalled();
    } finally {
      if (before === undefined) delete process.env.DEPLOY_ENV; else process.env.DEPLOY_ENV = before;
    }
  });

  it('a run with the test source (dev) never records the last run, so the Stats row stays the real check\'s', async () => {
    const db = fakeDb();
    const r = await runTripMailCheck({ now: NOW, db, env: { ...ENV, DEPLOY_ENV: 'dev' }, source: fakeMailSource([]) });
    expect(r.result).toBe('ok');
    expect(lastRunWrites(db)).toHaveLength(0);
  });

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

// ── A filed email's push and file line (#768)
describe('filedPush and filedLine', () => {
  const LOG_ID = '11111111-2222-4333-8444-555555555555';
  const TRIP_ID = '22222222-3333-4444-8555-666666666666';
  const draft = (title, start_date, tripId = TRIP_ID, reference = 'REF-SECRET') => ({
    id: `id-${title}`, tripId, booking: { type: 'stay', title, reference, segments: [{ kind: 'stay', start_date, start_time: '15:00', start_tz: 'Europe/Lisbon' }] },
  });
  const counts = (saved, duplicate = 0, refused = 0) => ({ saved, duplicate, refused });

  it('one saved: "Booking to check", its title and day, opening its trip', () => {
    expect(filedPush({ outcome: 'imported', logId: LOG_ID, saved: [draft('Harbour Hotel', '2027-06-10')], counts: counts(1) }))
      .toEqual({ title: 'Booking to check', body: 'Harbour Hotel, 10 Jun', url: `/admin/trip.html?id=${TRIP_ID}`, tag: `trip-mail-${LOG_ID}`, kind: 'trip-mail' });
  });

  it('several saved: "N bookings to check", the first title and day, the first one\'s trip (else the Trips page)', () => {
    const saved = [draft('Harbour Hotel', '2027-06-10', null), draft('Car hire', '2027-06-09'), draft('Flight', '2027-06-14')];
    expect(filedPush({ outcome: 'imported', logId: LOG_ID, saved, counts: counts(3) }))
      .toMatchObject({ title: '3 bookings to check', body: 'Harbour Hotel, 10 Jun', url: '/admin/trips.html' });
  });

  it('unreadable: "Forwarded booking" in place of the subject title', () => {
    const push = filedPush({ outcome: 'unreadable', logId: LOG_ID, saved: [draft('Subject words REF-SECRET', '2027-02-28', null)], counts: counts(1, 0, 2) });
    expect(push).toMatchObject({ title: 'Booking to check', body: 'Forwarded booking, 28 Feb', url: '/admin/trips.html' });
  });

  it('nothing saved (every booking a duplicate): no push', () => {
    expect(filedPush({ outcome: 'duplicate', logId: LOG_ID, saved: [], counts: counts(0, 2) })).toBeNull();
  });

  it('never a reference in the push; the file line has counts, the outcome and the log id only', () => {
    const saved = [draft('Harbour Hotel', '2027-06-10'), draft('Car hire', '2027-06-10')];
    const filed = { outcome: 'imported', logId: LOG_ID, saved, counts: counts(2, 1, 1) };
    expect(JSON.stringify(filedPush(filed))).not.toContain('REF-SECRET');
    const line = filedLine(filed);
    expect(line).toBe(`[trips/mail] filed — saved=2 duplicate=1 refused=1 outcome=imported log=${LOG_ID}`);
    for (const secret of ['REF-SECRET', 'Harbour', 'Car hire', 'Lisbon', '2027-06-10', TRIP_ID]) expect(line).not.toContain(secret);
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

describe('runTripMailCheck — the Settings page\'s model settings (#772)', () => {
  const DEV_ENV = { ...ENV, DEPLOY_ENV: 'dev', TRIPS_OLLAMA_TIMEOUT_MS: '60000', TRIPS_OLLAMA_CTX: '8192', TRIPS_OLLAMA_MODEL: 'env-model', OLLAMA_HOST: 'http://ollama.test:11434' };
  const AUTH = [{ name: 'Authentication-Results', value: 'mx.microsoft.com 1; dmarc=pass action=none header.from=example.com' }];
  const mail = () => ({
    internetMessageId: '<settings-1@example.com>', receivedDateTime: '2099-03-01T09:00:00Z', from: 'owner@example.com',
    subject: 'Your booking', text: 'Booking for a stay somewhere made up.', html: null, headers: AUTH,
  });
  // saves anything; the trips model settings read answers `saved`
  function settingsDb(saved) {
    const query = vi.fn(async (sql, params) => {
      if (/FROM app_settings WHERE key = ANY/.test(sql) && params?.[0]?.includes('trips_ollama_timeout_ms')) {
        return { rows: Object.entries(saved).map(([key, value]) => ({ key, value })) };
      }
      if (/INSERT INTO trip_bookings/.test(sql)) return { rows: [{ id: 'b1' }] };
      if (/INSERT INTO trip_segments/.test(sql)) return { rows: [{ id: 's1' }] };
      if (/INSERT INTO trip_mail_log/.test(sql)) return { rows: [{ id: 7 }] };
      return { rows: [], rowCount: 0 };
    });
    return { query, connect: vi.fn(async () => ({ query, release: vi.fn() })) };
  }
  const run = (db) => runTripMailCheck({ now: NOW, env: DEV_ENV, db, source: fakeMailSource([mail()]), readSettings: async () => null, send: async () => ({}) });
  const generateBodies = (fetchMock) => fetchMock.mock.calls.filter(([u]) => String(u).endsWith('/api/generate')).map(([, o]) => JSON.parse(o.body));

  it('the saved model, window and timeout reach the model call, and the debug line says settings=saved', async () => {
    const fetchMock = vi.fn(async () => ({ ok: true, json: async () => ({ response: '{"bookings":[]}' }) }));
    vi.stubGlobal('fetch', fetchMock);
    const db = settingsDb({ trips_ollama_model: 'saved-model', trips_ollama_timeout_ms: '300000', trips_ollama_ctx: '16384' });
    const r = await run(db);
    vi.unstubAllGlobals();
    expect(r.result).toBe('ok');
    const bodies = generateBodies(fetchMock);
    expect(bodies.length).toBeGreaterThan(0);
    expect(bodies[0]).toMatchObject({ model: 'saved-model', options: { num_ctx: 16384 } });
    expect(logged()).toContain('asking the local model — model=saved-model think=off timeout_ms=300000 ctx=16384 settings=saved');
    // read once for the run, not once per model call
    const reads = db.query.mock.calls.filter(([sql, p]) => /FROM app_settings WHERE key = ANY/.test(sql) && p?.[0]?.includes('trips_ollama_timeout_ms'));
    expect(reads).toHaveLength(1);
  });

  it('nothing saved → the env values, settings=env', async () => {
    const fetchMock = vi.fn(async () => ({ ok: true, json: async () => ({ response: '{"bookings":[]}' }) }));
    vi.stubGlobal('fetch', fetchMock);
    await run(settingsDb({}));
    vi.unstubAllGlobals();
    expect(generateBodies(fetchMock)[0]).toMatchObject({ model: 'env-model', options: { num_ctx: 8192 } });
    expect(logged()).toContain('model=env-model think=off timeout_ms=60000 ctx=8192 settings=env');
  });
});
