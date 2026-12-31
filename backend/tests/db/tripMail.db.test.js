/**
 * The trips mail check (#731) on real PostgreSQL, with the test mail source
 * (DEPLOY_ENV=dev) and a stub push sender: each forwarded email is read once
 * per database (dev and prod both import it; a reset database re-reading 30
 * days doesn't duplicate), rejected senders are logged and never read again,
 * a booking already held (same reference and start) is a duplicate, an
 * unreadable email is still an `other` draft, an emailed draft never lands on
 * a dev sample trip, and no log line carries the subject, From or reference.
 */
import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest';
import { readFileSync } from 'node:fs';
import { pool, resetWorkspace } from './helpers.js';
import { logger } from '../../utils/logger.js';
import { loggedText } from '../helpers/loggedText.js';
import { matchTrip } from '../../utils/trips.js';
import { runTripMailCheck, fakeMailSource, resetTripMailJobForTests, TRIPS_MAIL_LAST_RUN_KEY } from '../../utils/tripMailJob.js';

const fixture = (name) => readFileSync(new URL(`../fixtures/trip-mail/${name}`, import.meta.url), 'utf8');
const FLIGHT_HTML = fixture('flight-jsonld.html');   // EX123 LGW→BCN, 2027-03-12 14:05 Europe/London, reference TEST01

const NOW = new Date('2027-03-01T10:00:00Z');
const OWNER = 'owner@example.com';
const ENV = { DEPLOY_ENV: 'dev', ADMIN_EMAIL: 'admin@example.net', TRIPS_ALLOWED_SENDERS: OWNER };
const SUBJECT = 'Secret subject words';
const PASS_HEADERS = [
  { name: 'Authentication-Results', value: 'mx.microsoft.com 1; spf=fail smtp.mailfrom=forwarder.example; dkim=pass (signature was verified) header.d=example.com;dmarc=pass action=none header.from=example.com;compauth=pass reason=100' },
  { name: 'Received', value: 'from relay.example' },
];

const message = (over = {}) => ({
  internetMessageId: '<flight-1@example.com>', receivedDateTime: '2027-02-28T09:00:00Z',
  from: OWNER, subject: SUBJECT, html: FLIGHT_HTML, text: null, headers: PASS_HEADERS, ...over,
});

let send;
let ollama;
let spies;
const settingsOn = async () => ({ tripMail: true });
const run = (msgs, over = {}) => runTripMailCheck({
  now: NOW, db: pool, env: ENV, source: fakeMailSource(msgs), send, ollama, readSettings: settingsOn, ...over,
});

const bookings = async () => (await pool.query(
  `SELECT id, trip_id, type, status, source, source_message_id, title, reference,
          to_char(start_local, 'YYYY-MM-DD"T"HH24:MI') AS start_local FROM trip_bookings ORDER BY created_at`)).rows;
const storedFlags = async () => (await pool.query('SELECT review_flags FROM trip_bookings ORDER BY created_at')).rows.map((r) => r.review_flags);
const mailLog = async () => (await pool.query(
  'SELECT id, message_id, outcome, reason, sender_masked, booking_id, received_at FROM trip_mail_log ORDER BY created_at')).rows;
const mailSends = async () => (await pool.query(
  "SELECT item_id, state, for_date::text FROM notification_sends WHERE kind = 'trip-mail'")).rows;
const addTrip = async (name, start, end, { sample = false } = {}) => (await pool.query(
  'INSERT INTO trips (name, start_date, end_date, is_sample) VALUES ($1, $2, $3, $4) RETURNING id', [name, start, end, sample])).rows[0].id;

beforeEach(async () => {
  await resetWorkspace();
  await pool.query("TRUNCATE trip_mail_log, notification_sends; DELETE FROM app_settings WHERE key = 'trips_mail_last_run'");
  resetTripMailJobForTests();
  send = vi.fn(async () => ({ status: 'sent' }));
  ollama = vi.fn(async () => { throw new Error('no model here'); });
  spies = ['debug', 'info', 'warn', 'error'].map((l) => vi.spyOn(logger, l));
});
afterAll(async () => { vi.restoreAllMocks(); await pool.end(); });

describe('importing a forwarded booking', () => {
  it('files a draft on the matching trip, logs it imported, pushes "Booking to check" once', async () => {
    const tripId = await addTrip('Barcelona', '2027-03-11', '2027-03-16');
    const r = await run([message()]);
    expect(r).toEqual({ result: 'ok', checked: 1, imported: 1, rejected: 0, unreadable: 0, duplicate: 0 });

    const [b] = await bookings();
    expect(b).toMatchObject({ trip_id: tripId, type: 'flight', status: 'draft', source: 'email',
      source_message_id: '<flight-1@example.com>', reference: 'TEST01', start_local: '2027-03-12T14:05' });
    const [log] = await mailLog();
    expect(log).toMatchObject({ message_id: '<flight-1@example.com>', outcome: 'imported', booking_id: b.id, reason: null });
    expect(log.received_at.toISOString()).toBe('2027-02-28T09:00:00.000Z');

    expect(send).toHaveBeenCalledTimes(1);
    const [msg] = send.mock.calls[0];
    expect(msg).toMatchObject({ title: 'Booking to check', body: `${b.title}, 12 Mar`, url: `/admin/trip.html?id=${tripId}`, kind: 'trip-mail' });
    expect(JSON.stringify(msg)).not.toContain('TEST01');
    expect(await mailSends()).toEqual([{ item_id: log.id, state: 'sent', for_date: '2027-03-01' }]);

    // The test source never records a last run: the Stats row is the real check's alone
    const { rows } = await pool.query('SELECT value FROM app_settings WHERE key = $1', [TRIPS_MAIL_LAST_RUN_KEY]);
    expect(rows).toEqual([]);
  });

  it('is imported once across two runs', async () => {
    await run([message()]);
    const second = await run([message()]);
    expect(second).toMatchObject({ result: 'ok', checked: 0, imported: 0 });
    expect(await bookings()).toHaveLength(1);
    expect(await mailLog()).toHaveLength(1);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('a second database (its own empty log and bookings) imports it once too: both environments get it', async () => {
    await run([message()]);
    // The other environment: same mailbox, its own database
    await pool.query('TRUNCATE trip_mail_log, notification_sends; DELETE FROM trip_bookings');
    const other = await run([message()]);
    expect(other).toMatchObject({ checked: 1, imported: 1 });
    await run([message()]);
    expect(await bookings()).toHaveLength(1);
    expect(await mailLog()).toHaveLength(1);
  });

  it('a reset database re-reading 30 days of mail imports each message once', async () => {
    const msgs = [message(), message({ internetMessageId: '<flight-2@example.com>', html: fixture('hotel-microdata.html') })];
    await run(msgs);
    await pool.query('TRUNCATE trip_mail_log, notification_sends; DELETE FROM trip_bookings');
    await run(msgs);
    await run(msgs);
    expect(await bookings()).toHaveLength(2);
    expect((await mailLog()).map((l) => l.outcome)).toEqual(['imported', 'imported']);
  });

  it('with no trip covering the date, the draft is unfiled and the push opens the Trips page', async () => {
    await run([message()]);
    expect((await bookings())[0]).toMatchObject({ trip_id: null, status: 'draft' });
    expect(send.mock.calls[0][0].url).toBe('/admin/trips.html');
  });

  it('never files an emailed draft onto a dev sample trip (Ruling 16)', async () => {
    const sampleId = await addTrip('Sample trip', '2027-03-10', '2027-03-20', { sample: true });
    expect(await matchTrip(pool, '2027-03-12T14:05', 'Europe/London')).toBeNull();
    await run([message()]);
    expect((await bookings())[0].trip_id).toBeNull();
    const realId = await addTrip('Real trip', '2027-03-11', '2027-03-13');
    expect(await matchTrip(pool, '2027-03-12T14:05', 'Europe/London')).toBe(realId);
    expect(realId).not.toBe(sampleId);
  });

  it('a model-read booking counts as imported', async () => {
    ollama = vi.fn(async () => JSON.stringify({ type: 'activity', title: 'Museum tour', start_local: '2027-03-13T10:00', start_tz: 'Europe/Madrid' }));
    const r = await run([message({ html: '<p>Your museum tour is booked.</p>' })]);
    expect(r).toMatchObject({ imported: 1, unreadable: 0 });
    expect((await bookings())[0]).toMatchObject({ type: 'activity', status: 'draft' });
    // the model's own zone is saved as a review flag on the field (migration 014), not as a note
    expect(await storedFlags()).toEqual([[{ field: 'start_tz', reason: 'zone-model' }]]);
  });

  it('a draft from markup has no review flags', async () => {
    await run([message()]);
    expect(await storedFlags()).toEqual([null]);
  });

  it('no push, and nothing claimed, when Trips email pushes are off', async () => {
    await run([message()], { readSettings: async () => ({ tripMail: false }) });
    expect(send).not.toHaveBeenCalled();
    expect(await mailSends()).toEqual([]);
    expect(await bookings()).toHaveLength(1);
  });

  it('an email with two bookings imports the first, notes how many, and says "(1 of 2)" in the push', async () => {
    const leg = (n, time) => ({ '@type': 'FlightReservation', reservationNumber: `MULTI${n}`,
      reservationFor: { flightNumber: String(n), departureAirport: { name: 'X', timeZone: 'Europe/London' }, departureTime: time } });
    const html = `<script type="application/ld+json">${JSON.stringify([leg(1, '2027-03-12T08:00:00Z'), leg(2, '2027-03-19T08:00:00Z')])}</script>`;
    const r = await run([message({ html })]);
    expect(r).toMatchObject({ imported: 1 });
    const { rows } = await pool.query('SELECT notes, reference FROM trip_bookings');
    expect(rows).toEqual([{ reference: 'MULTI1', notes: 'This email had 2 bookings; only the first was imported. Add the others by hand.' }]);
    expect(send.mock.calls[0][0].body).toMatch(/, 12 Mar \(1 of 2\)$/);
  });

  it('a single-booking email has no "(1 of N)" and no note', async () => {
    await run([message()]);
    expect(send.mock.calls[0][0].body).not.toContain(' of ');
    expect((await pool.query('SELECT notes FROM trip_bookings')).rows[0].notes).toBeNull();
  });

  it('a push that throws does not undo the import', async () => {
    send = vi.fn(async () => { throw new Error('push down'); });
    const r = await run([message()]);
    expect(r).toMatchObject({ result: 'ok', imported: 1 });
    expect(await mailSends()).toEqual([expect.objectContaining({ state: 'failed' })]);
  });
});

describe('unreadable and duplicate emails', () => {
  it('an unreadable email becomes an `other` draft titled with the subject, logged unreadable', async () => {
    const r = await run([message({ html: '<p>Thanks for booking.</p>' })]);
    expect(r).toMatchObject({ checked: 1, imported: 0, unreadable: 1 });
    const [b] = await bookings();
    expect(b).toMatchObject({ type: 'other', status: 'draft', title: SUBJECT, source: 'email' });
    expect((await mailLog())[0]).toMatchObject({ outcome: 'unreadable', booking_id: b.id });
    expect(await storedFlags()).toEqual([[{ field: 'title', reason: 'title-subject' }, { field: 'start_local', reason: 'time-unknown' }, { field: 'start_tz', reason: 'zone-fallback' }]]);
    // The subject (which can carry a booking reference) stays off the lock screen
    expect(send.mock.calls[0][0]).toMatchObject({ title: 'Booking to check', body: 'Forwarded booking, 28 Feb' });
    expect(JSON.stringify(send.mock.calls[0][0])).not.toContain(SUBJECT);
  });

  it('a booking the site already has (same reference and start) is a duplicate: no draft, no push', async () => {
    const tripId = await addTrip('Barcelona', '2027-03-11', '2027-03-16');
    const { rows } = await pool.query(
      `INSERT INTO trip_bookings (trip_id, type, title, reference, start_local, start_tz)
       VALUES ($1, 'flight', 'By hand', 'TEST01', '2027-03-12 14:05', 'Europe/London') RETURNING id`, [tripId]);
    const r = await run([message()]);
    expect(r).toMatchObject({ checked: 1, imported: 0, duplicate: 1 });
    expect(await bookings()).toHaveLength(1);
    expect((await mailLog())[0]).toMatchObject({ outcome: 'duplicate', booking_id: rows[0].id });
    expect(send).not.toHaveBeenCalled();
    expect((await run([message()])).checked).toBe(0);
  });

  it('a deleted log row for a message whose draft is still held is a duplicate, not a failure every run', async () => {
    await run([message()]);
    await pool.query('DELETE FROM trip_mail_log');
    send.mockClear();
    // Its reference changed by hand, so only the source_message_id ties it to the email
    await pool.query("UPDATE trip_bookings SET reference = 'EDITED'");
    const r = await run([message()]);
    expect(r).toMatchObject({ result: 'ok', checked: 1, imported: 0, duplicate: 1 });
    const [held] = await bookings();
    expect(await bookings()).toHaveLength(1);
    expect((await mailLog())[0]).toMatchObject({ outcome: 'duplicate', reason: 'already-imported', booking_id: held.id });
    expect(send).not.toHaveBeenCalled();
    expect(loggedText(spies)).toMatch(/\[trips\/mail\] duplicate — reason=already-imported/);
    expect((await run([message()])).checked).toBe(0);
  });

  it('with the draft deleted first, deleting the log row imports the email again', async () => {
    await run([message()]);
    await pool.query('DELETE FROM trip_bookings');
    await pool.query('DELETE FROM trip_mail_log');
    expect((await run([message()])).imported).toBe(1);
  });

  it('the same reference on another start is not a duplicate', async () => {
    await pool.query(`INSERT INTO trip_bookings (type, status, title, reference, start_local, start_tz)
      VALUES ('flight', 'draft', 'Earlier', 'TEST01', '2027-01-02 08:00', 'Europe/London')`);
    expect((await run([message()])).imported).toBe(1);
  });

  it('a booking the database refuses (ends before it starts) is kept as an `other` draft, logged unreadable', async () => {
    // Markup is taken as written, so only the database catches its end before its start
    const html = `<script type="application/ld+json">${JSON.stringify({
      '@type': 'FlightReservation', reservationNumber: 'TEST31',
      reservationFor: {
        '@type': 'Flight', flightNumber: '31',
        departureAirport: { name: 'Somewhere', iataCode: 'QQQ' }, departureTime: '2027-03-13T10:00:00Z',
        arrivalAirport: { name: 'Elsewhere', iataCode: 'ZZZ' }, arrivalTime: '2027-03-13T09:00:00Z',
      },
    })}</script>`;
    const r = await run([message({ html })]);
    expect(r).toMatchObject({ result: 'ok', unreadable: 1 });
    expect((await bookings())[0]).toMatchObject({ type: 'other', title: SUBJECT });
    expect((await mailLog())[0]).toMatchObject({ outcome: 'unreadable', reason: 'insert-refused' });
    expect(await storedFlags()).toEqual([[{ field: 'title', reason: 'title-subject' }, { field: 'start_local', reason: 'time-unknown' }, { field: 'start_tz', reason: 'zone-fallback' }]]);
  });

  it('a model reply that ends before it starts loses only its end, and is imported', async () => {
    ollama = vi.fn(async () => JSON.stringify({ type: 'flight', title: 'Odd flight', start_local: '2027-03-13T10:00', start_tz: 'Europe/London',
      end_local: '2027-03-13T09:00', end_tz: 'Europe/London' }));
    const r = await run([message({ html: '<p>odd</p>' })]);
    expect(r).toMatchObject({ result: 'ok', imported: 1, unreadable: 0 });
    expect((await bookings())[0]).toMatchObject({ type: 'flight', title: 'Odd flight', start_local: '2027-03-13T10:00' });
    expect((await pool.query('SELECT end_local, end_tz FROM trip_bookings')).rows[0]).toEqual({ end_local: null, end_tz: null });
    expect(await storedFlags()).toEqual([[
      { field: 'start_tz', reason: 'zone-model' }, { field: 'end_local', reason: 'dropped' }, { field: 'end_tz', reason: 'dropped' }]]);
  });
});

describe('rejected senders', () => {
  it('a sender who is not the owner is logged rejected with a masked sender, pushed without it, never read', async () => {
    const r = await run([message({ from: 'stranger@example.org', html: '<p>no markup</p>' })]);
    expect(r).toMatchObject({ checked: 1, rejected: 1, imported: 0 });
    expect(ollama).not.toHaveBeenCalled();
    expect(await bookings()).toEqual([]);
    const [log] = await mailLog();
    expect(log).toMatchObject({ outcome: 'rejected', reason: 'not-owner', sender_masked: 'st***@example.org', booking_id: null });
    expect(send).toHaveBeenCalledTimes(1);
    const [msg] = send.mock.calls[0];
    expect(msg).toMatchObject({ title: 'Trips email rejected', body: 'sender check failed', url: '/admin/trips.html', kind: 'trip-mail' });
    expect(JSON.stringify(msg)).not.toMatch(/stranger|example\.org/);
    expect(loggedText(spies)).toMatch(/\[trips\/mail\] rejected — reason=not-owner sender=st\*\*\*@example\.org/);
  });

  it('three rejected in one run → one push with the count, claimed once', async () => {
    const r = await run(['a', 'b', 'c'].map((x) => message({ internetMessageId: `<rej-${x}@x>`, from: `stranger-${x}@example.org` })));
    expect(r.rejected).toBe(3);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0][0]).toMatchObject({ title: '3 Trips emails rejected', body: 'sender check failed', url: '/admin/trips.html' });
    expect(await mailSends()).toHaveLength(1);
    expect(await mailLog()).toHaveLength(3);
  });

  it('a rejected one alongside an imported one: one reject push and one "Booking to check"', async () => {
    await run([message(), message({ internetMessageId: '<rej@x>', from: 'stranger@example.org' })]);
    expect(send.mock.calls.map(([m]) => m.title).sort()).toEqual(['Booking to check', 'Trips email rejected']);
  });

  it('a huge From is kept masked and cut to 120 characters, in the log row and the log line', async () => {
    const from = `${'x'.repeat(50)}@${'d'.repeat(300)}.example`;
    await run([message({ from })]);
    const [log] = await mailLog();
    expect(log.sender_masked).toHaveLength(120);
    expect(log.sender_masked.startsWith('xx***@')).toBe(true);
    expect(loggedText(spies)).toMatch(/rejected — reason=not-owner sender=xx\*\*\*@d+/);
    expect(loggedText(spies)).not.toContain('d'.repeat(200));
  });

  it('a rejected message is not checked again', async () => {
    await run([message({ from: 'stranger@example.org' })]);
    const again = await run([message({ from: 'stranger@example.org' })]);
    expect(again).toMatchObject({ checked: 0, rejected: 0 });
    expect(await mailLog()).toHaveLength(1);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('the owner address without a passing Outlook result is auth-failed', async () => {
    const headers = [{ name: 'Authentication-Results', value: 'mx.microsoft.com 1; dkim=fail header.d=example.com;dmarc=fail header.from=example.com' }];
    const r = await run([message({ headers })]);
    expect(r.rejected).toBe(1);
    expect((await mailLog())[0]).toMatchObject({ outcome: 'rejected', reason: 'auth-failed', sender_masked: 'ow***@example.com' });
  });
});

describe('what the logs never carry', () => {
  it('no subject, From address or reference in any log line, across every outcome', async () => {
    await pool.query(`INSERT INTO trip_bookings (type, status, title, reference, start_local, start_tz)
      VALUES ('stay', 'draft', 'Held', 'TEST02', '2027-03-12 15:00', 'Europe/Madrid')`);
    await run([
      message(),
      message({ internetMessageId: '<dup@x>', html: fixture('hotel-microdata.html') }),
      message({ internetMessageId: '<none@x>', html: '<p>nothing</p>' }),
      message({ internetMessageId: '<rej@x>', from: 'stranger@example.org' }),
    ]);
    const text = loggedText(spies);
    expect(text).toMatch(/\[trips\/mail\] run — checked=4 imported=1 rejected=1 unreadable=1 duplicate=1 ms=\d+/);
    for (const secret of [SUBJECT, OWNER, 'stranger@example.org', 'TEST01', 'TEST02']) expect(text).not.toContain(secret);
  });
});

// ── Read again (#731, #763 pulled into #764): a `requeued` log row is read once more
describe('Read again: a requeued email', () => {
  const requeue = (messageId = '<flight-1@example.com>') => pool.query(
    "UPDATE trip_mail_log SET outcome = 'requeued', booking_id = NULL WHERE message_id = $1 RETURNING id", [messageId]);
  const LATER = new Date('2027-03-02T10:00:00Z');

  it('is read once more: a second draft beside the untouched first, the same log row updated, no new row', async () => {
    await run([message()]);
    const [first] = await bookings();
    const firstRow = (await pool.query('SELECT * FROM trip_bookings WHERE id = $1', [first.id])).rows[0];
    const [{ id: logId }] = (await requeue()).rows;
    send.mockClear();

    const r = await run([message()], { now: LATER });
    // Its reference and start match the first draft: still a new draft, not a duplicate
    expect(r).toEqual({ result: 'ok', checked: 1, imported: 1, rejected: 0, unreadable: 0, duplicate: 0 });
    const all = await bookings();
    expect(all).toHaveLength(2);
    expect(all.map((b) => b.source_message_id)).toEqual(['<flight-1@example.com>', '<flight-1@example.com>']);
    expect(all.map((b) => b.reference)).toEqual(['TEST01', 'TEST01']);
    expect((await pool.query('SELECT * FROM trip_bookings WHERE id = $1', [first.id])).rows[0]).toEqual(firstRow);
    const log = await mailLog();
    expect(log).toHaveLength(1);
    expect(log[0]).toMatchObject({ id: logId, outcome: 'imported', reason: null, booking_id: all[1].id });
    // Same push rules: a "Booking to check" for the new draft (a later day, so its own claim)
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0][0]).toMatchObject({ title: 'Booking to check' });
    expect(loggedText(spies)).toContain(`[trips/mail] reread — log=${logId}`);
    for (const secret of [SUBJECT, OWNER, 'TEST01']) expect(loggedText(spies)).not.toContain(secret);

    // And then it is read like any other: skipped
    expect((await run([message()], { now: LATER })).checked).toBe(0);
    expect(await bookings()).toHaveLength(2);
  });

  it('a requeued unreadable email becomes a new `other` draft, logged unreadable on the same row', async () => {
    await run([message({ html: '<p>nothing</p>' })]);
    await requeue();
    const r = await run([message({ html: '<p>nothing</p>' })]);
    expect(r).toMatchObject({ checked: 1, unreadable: 1 });
    expect((await bookings()).map((b) => b.type)).toEqual(['other', 'other']);
    expect((await mailLog()).map((l) => l.outcome)).toEqual(['unreadable']);
  });

  it('a requeued email whose first draft was deleted is imported again', async () => {
    await run([message()]);
    await pool.query('DELETE FROM trip_bookings');
    await requeue();
    expect((await run([message()])).imported).toBe(1);
    expect(await bookings()).toHaveLength(1);
  });

  it('two runs at once import it once: the second is refused while the first runs', async () => {
    await run([message()]);
    await requeue();
    const [a, b] = await Promise.all([run([message()]), run([message()])]);
    expect([a.busy, b.busy].filter(Boolean)).toHaveLength(1);
    expect(a.imported + b.imported).toBe(1);
    expect(await bookings()).toHaveLength(2);
    expect(await mailLog()).toHaveLength(1);
  });

  it('a row another run finished first (no longer requeued when this one saves) is rolled back: no extra draft', async () => {
    await run([message({ html: '<p>nothing</p>' })]);
    const before = (await mailLog())[0];
    await requeue();
    // While this run reads the email, another one finishes the row first
    ollama = vi.fn(async () => {
      await pool.query("UPDATE trip_mail_log SET outcome = 'imported', booking_id = $1 WHERE id = $2", [before.booking_id, before.id]);
      return JSON.stringify({ type: 'activity', title: 'Museum tour', start_local: '2027-03-13T10:00', start_tz: 'Europe/Madrid' });
    });
    send.mockClear();
    const r = await run([message({ html: '<p>nothing</p>' })]);
    expect(r).toMatchObject({ result: 'ok', checked: 1, imported: 0, unreadable: 0 });
    expect(await bookings()).toHaveLength(1);
    expect((await mailLog())[0]).toMatchObject({ id: before.id, outcome: 'imported', booking_id: before.booking_id });
    expect(send).not.toHaveBeenCalled();
  });

  it('a requeued rejected email is sender-checked again, and imported once the allow list has the sender', async () => {
    // Same domain as the passing Authentication-Results, so only the allow list decides
    const stranger = message({ from: 'stranger@example.com' });
    await run([stranger]);
    const [{ id: logId }] = (await requeue()).rows;

    // Still not allowed: rejected again on the same row, never read
    const again = await run([stranger], { now: LATER });
    expect(again).toMatchObject({ checked: 1, rejected: 1, imported: 0 });
    expect(ollama).not.toHaveBeenCalled();
    expect(await mailLog()).toEqual([expect.objectContaining({ id: logId, outcome: 'rejected', reason: 'not-owner', sender_masked: 'st***@example.com' })]);
    expect(await bookings()).toEqual([]);

    // Now allowed
    await requeue();
    const allowed = await run([stranger], { env: { ...ENV, TRIPS_ALLOWED_SENDERS: `${OWNER},stranger@example.com` } });
    expect(allowed).toMatchObject({ checked: 1, imported: 1, rejected: 0 });
    const [b] = await bookings();
    expect(await mailLog()).toEqual([expect.objectContaining({ id: logId, outcome: 'imported', reason: null, sender_masked: null, booking_id: b.id })]);
    expect((await run([stranger])).checked).toBe(0);
  });

  it('a row that is not requeued is still skipped, whatever its outcome', async () => {
    await pool.query(`INSERT INTO trip_mail_log (message_id, outcome) VALUES
      ('<s1@x>', 'imported'), ('<s2@x>', 'duplicate'), ('<s3@x>', 'unreadable'), ('<s4@x>', 'rejected')`);
    const r = await run(['<s1@x>', '<s2@x>', '<s3@x>', '<s4@x>'].map((id) => message({ internetMessageId: id })));
    expect(r.checked).toBe(0);
    expect(await bookings()).toEqual([]);
  });
});

// ── The link to the original email (migration 015; #767 pulled into #764)

describe('web_link: the email in Outlook on the web', () => {
  const LINK = 'https://outlook.live.com/owa/?ItemID=AAMk%2Bsample&exvsurl=1&viewmodel=ReadMessageItem';
  const BAD = 'https://evil.example/owa/?ItemID=AAMk%2Bsample';
  const links = async () => (await pool.query('SELECT message_id, web_link FROM trip_mail_log ORDER BY message_id')).rows;

  it('is a nullable TEXT column on trip_mail_log', async () => {
    const { rows } = await pool.query(
      `SELECT data_type, is_nullable FROM information_schema.columns
       WHERE table_schema = current_schema() AND table_name = 'trip_mail_log' AND column_name = 'web_link'`);
    expect(rows).toEqual([{ data_type: 'text', is_nullable: 'YES' }]);
  });

  it('migration 015 is re-runnable and keeps the rows', async () => {
    await run([message({ webLink: LINK })]);
    const sql = readFileSync(new URL('../../db/migrations/015_trips_mail_web_link.sql', import.meta.url), 'utf8');
    await pool.query(sql);
    await pool.query(sql);
    expect(await links()).toEqual([{ message_id: '<flight-1@example.com>', web_link: LINK }]);
  });

  it('an Outlook link is saved with the row; any other is stored null with a debug marker, never the URL', async () => {
    await run([
      message({ webLink: LINK }),
      message({ internetMessageId: '<flight-2@example.com>', webLink: BAD, html: fixture('hotel-microdata.html') }),
      message({ internetMessageId: '<flight-3@example.com>', from: 'stranger@example.org', webLink: LINK }),
    ]);
    expect(await links()).toEqual([
      { message_id: '<flight-1@example.com>', web_link: LINK },
      { message_id: '<flight-2@example.com>', web_link: null },
      { message_id: '<flight-3@example.com>', web_link: LINK },   // a rejected email keeps its link too
    ]);
    const debug = spies[0].mock.calls.flat().map(String).join('\n');
    expect(debug).toMatch(/\[trips\/mail\] link dropped — web_link=dropped reason=not-outlook/);
    const text = loggedText(spies);
    expect(text).not.toContain('evil.example');
    expect(text).not.toContain('outlook.live.com');
    expect(text).not.toContain('AAMk');
  });

  it('never goes into a push', async () => {
    await run([message({ webLink: LINK })]);
    expect(JSON.stringify(send.mock.calls)).not.toContain('outlook');
  });

  it('a re-read updates it: an older row with no link gets one, and a dropped one clears it', async () => {
    await run([message()]);
    expect(await links()).toEqual([{ message_id: '<flight-1@example.com>', web_link: null }]);
    await pool.query("UPDATE trip_mail_log SET outcome = 'requeued', booking_id = NULL");
    await run([message({ webLink: LINK })], { now: new Date('2027-03-02T10:00:00Z') });
    expect(await links()).toEqual([{ message_id: '<flight-1@example.com>', web_link: LINK }]);
    await pool.query("UPDATE trip_mail_log SET outcome = 'requeued', booking_id = NULL");
    await run([message({ webLink: BAD })], { now: new Date('2027-03-03T10:00:00Z') });
    expect(await links()).toEqual([{ message_id: '<flight-1@example.com>', web_link: null }]);
  });
  // Round 5: rows logged before links were saved get theirs from the next check's listing
  describe('links filled on rows already logged', () => {
    const OTHER = 'https://outlook.office.com/mail/id/AAMk%2Bother';
    const filled = () => spies[1].mock.calls.flat().map(String).filter((l) => l.startsWith('[trips/mail] links filled'));

    it('a row without a link is filled; one with a link, a non-Outlook link and a requeued row are left alone; nothing new is imported', async () => {
      await run([
        message(),
        message({ internetMessageId: '<flight-2@example.com>', webLink: OTHER, html: fixture('hotel-microdata.html') }),
        message({ internetMessageId: '<flight-3@example.com>', from: 'stranger@example.org' }),
      ]);
      await pool.query("INSERT INTO trip_mail_log (message_id, outcome) VALUES ('<flight-4@example.com>', 'requeued')");
      const before = (await bookings()).length;
      spies.forEach((s) => s.mockClear());
      send.mockClear();
      const later = new Date('2027-03-02T10:00:00Z');
      const r = await run([
        message({ webLink: LINK }),                                                  // filled
        message({ internetMessageId: '<flight-2@example.com>', webLink: LINK }),     // has one already: kept
        message({ internetMessageId: '<flight-3@example.com>', from: 'stranger@example.org', webLink: BAD }),   // not Outlook: ignored
      ], { now: later });
      expect(r).toMatchObject({ result: 'ok', checked: 0, imported: 0 });
      expect(await links()).toEqual([
        { message_id: '<flight-1@example.com>', web_link: LINK },
        { message_id: '<flight-2@example.com>', web_link: OTHER },
        { message_id: '<flight-3@example.com>', web_link: null },
        { message_id: '<flight-4@example.com>', web_link: null },
      ]);
      expect((await bookings()).length).toBe(before);
      expect(send).not.toHaveBeenCalled();
      expect(filled()).toEqual(['[trips/mail] links filled — n=1']);
      expect(loggedText(spies)).not.toContain('outlook');
    });

    it('a requeued row is never filled by the listing: the re-read sets it, and one UPDATE per run at most', async () => {
      await pool.query("INSERT INTO trip_mail_log (message_id, outcome) VALUES ('<flight-1@example.com>', 'requeued'), ('<a@example.com>', 'imported'), ('<b@example.com>', 'imported')");
      const sql = [];
      const db = { query: (text, params) => { sql.push(text); return pool.query(text, params); }, connect: () => pool.connect() };
      await run([
        message({ webLink: LINK }),
        message({ internetMessageId: '<a@example.com>', webLink: LINK }),
        message({ internetMessageId: '<b@example.com>', webLink: OTHER }),
      ], { db });
      const backfills = sql.filter((q) => /UPDATE trip_mail_log\s+SET web_link/i.test(q));
      expect(backfills).toHaveLength(1);
      expect(await links()).toEqual([
        { message_id: '<a@example.com>', web_link: LINK },
        { message_id: '<b@example.com>', web_link: OTHER },
        { message_id: '<flight-1@example.com>', web_link: LINK },   // from the re-read itself
      ]);
      expect(filled()).toEqual(['[trips/mail] links filled — n=2']);
    });

    it('nothing to fill: no UPDATE and no log line', async () => {
      await run([message({ webLink: LINK })]);
      spies.forEach((s) => s.mockClear());
      await run([message({ webLink: LINK })], { now: new Date('2027-03-02T10:00:00Z') });
      expect(filled()).toEqual([]);
    });
  });
});
