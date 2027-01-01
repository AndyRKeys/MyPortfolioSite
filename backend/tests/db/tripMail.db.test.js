/**
 * The trips mail check (#731) on real PostgreSQL, with the test mail source
 * (DEPLOY_ENV=dev) and a stub push sender: each forwarded email is read once
 * per database (dev and prod both import it; a reset database re-reading 30
 * days doesn't duplicate), rejected senders are logged and never read again,
 * a booking already held (same reference and first-segment start) is a
 * duplicate, an unreadable email is still an `other` draft, an emailed draft
 * never lands on a dev sample trip, every booking an email holds is filed on
 * its own (#768: duplicates skipped, refused ones dropped, one push with the
 * count, booking_count on the log row), and no log line carries the subject,
 * From or reference.
 */
import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest';
import { readFileSync } from 'node:fs';
import { pool, resetWorkspace } from './helpers.js';
import { logger } from '../../utils/logger.js';
import { loggedText } from '../helpers/loggedText.js';
import { matchTrip, insertBooking } from '../../utils/trips.js';
import { withTransaction } from '../../db/transaction.js';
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

// Each booking with its first segment's start as 'YYYY-MM-DD' or 'YYYY-MM-DDTHH:MM'. Bookings filed
// from one email share created_at (one transaction), so they are ordered by that start next
const FIRST_START = `to_char(s.start_date, 'YYYY-MM-DD') || COALESCE(to_char(s.start_time, '"T"HH24:MI'), '')`;
const bookings = async () => (await pool.query(
  `SELECT b.id, b.trip_id, b.type, b.status, b.source, b.source_message_id, b.title, b.reference, ${FIRST_START} AS start_local
   FROM trip_bookings b JOIN trip_segments s ON s.booking_id = b.id AND s.position = 0
   ORDER BY b.created_at, s.start_date, s.start_time NULLS FIRST, b.id`)).rows;
// { booking, segments }: the booking's flags and each segment's, as stored (null when none)
const storedFlags = async () => (await pool.query(
  `SELECT b.review_flags AS booking,
          (SELECT json_agg(s.review_flags ORDER BY s.position) FROM trip_segments s WHERE s.booking_id = b.id) AS segments
   FROM trip_bookings b ORDER BY b.created_at, b.id`)).rows;
const mailLog = async () => (await pool.query(
  'SELECT id, message_id, outcome, reason, sender_masked, booking_id, booking_count, received_at FROM trip_mail_log ORDER BY created_at')).rows;
// A booking already on the site (by hand: no source message), with one segment
const addBooking = ({ tripId = null, type = 'flight', status = tripId ? 'confirmed' : 'draft', title = 'By hand', reference, start_date, start_time = null, tz = 'Europe/London' }) =>
  withTransaction((client) => insertBooking(client, tripId,
    { type, title, reference, segments: [{ kind: type, start_date, start_time, start_tz: tz }] }, { status }));
const filedLines = () => spies[1].mock.calls.flat().map(String).filter((l) => l.startsWith('[trips/mail] filed'));
// The plain `other` draft's flags (noneFlags): the subject title, an arrival time that is no booked time, the placeholder zone
const PLAIN_FLAGS = { booking: [{ field: 'title', reason: 'title-subject' }], segments: [[
  { field: 'start_date', reason: 'time-unknown' }, { field: 'start_time', reason: 'time-unknown' }, { field: 'start_tz', reason: 'zone-fallback' }]] };
// Markup the database refuses: a flight landing before it leaves
const refusedFlight = (ref, day = '2027-06-11') => ({
  '@type': 'FlightReservation', reservationNumber: ref,
  reservationFor: {
    '@type': 'Flight', flightNumber: '31',
    departureAirport: { name: 'Somewhere', iataCode: 'QQQ' }, departureTime: `${day}T10:00:00Z`,
    arrivalAirport: { name: 'Elsewhere', iataCode: 'ZZZ' }, arrivalTime: `${day}T09:00:00Z`,
  },
});
const carHire = (ref) => ({
  '@type': 'RentalCarReservation', reservationNumber: ref, provider: { name: 'Example Car Hire' },
  pickupLocation: { name: 'Station desk', timeZone: 'Europe/Lisbon' }, pickupTime: '2027-06-10T12:00:00+01:00',
});
const jsonLd = (...items) => `<script type="application/ld+json">${JSON.stringify(items)}</script>`;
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
    expect(log).toMatchObject({ message_id: '<flight-1@example.com>', outcome: 'imported', booking_id: b.id, booking_count: 1, reason: null });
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
    expect(await matchTrip(pool, '2027-03-12')).toBeNull();
    await run([message()]);
    expect((await bookings())[0].trip_id).toBeNull();
    const realId = await addTrip('Real trip', '2027-03-11', '2027-03-13');
    expect(await matchTrip(pool, '2027-03-12')).toBe(realId);
    expect(realId).not.toBe(sampleId);
  });

  it('a model-read booking counts as imported', async () => {
    ollama = vi.fn(async () => JSON.stringify({ type: 'activity', title: 'Museum tour', start_local: '2027-03-13T10:00', start_tz: 'Europe/Madrid' }));
    const r = await run([message({ html: '<p>Your museum tour is booked.</p>' })]);
    expect(r).toMatchObject({ imported: 1, unreadable: 0 });
    expect((await bookings())[0]).toMatchObject({ type: 'activity', status: 'draft' });
    // the model's own zone is saved as a review flag on the segment's field (migrations 014, 016), not as a note
    expect(await storedFlags()).toEqual([{ booking: null, segments: [[{ field: 'start_tz', reason: 'zone-model' }]] }]);
  });

  it('a partly read email is still imported (#768): the type from its segment, a stand-in start date, both flags stored', async () => {
    ollama = vi.fn(async (prompt) => (prompt.startsWith('You find the dates of travel legs') ? '{}' : JSON.stringify({ bookings: [{
      type: 'event', title: 'Museum tour', segments: [{ kind: 'activity', start_local: '10:00', start_tz: 'Europe/Madrid', start_place: { name: 'Sample Museum' } }] }] })));
    const r = await run([message({ html: '<p>Your museum tour at 10:00 is booked.</p>' })]);
    expect(r).toMatchObject({ imported: 1, unreadable: 0 });
    // the received date in London, date-only: a stand-in never pushes
    expect((await bookings())[0]).toMatchObject({ type: 'activity', status: 'draft', start_local: '2027-02-28' });
    const [flags] = await storedFlags();
    expect(flags.booking).toEqual([{ field: 'type', reason: 'type-guessed' }]);
    expect(flags.segments[0]).toContainEqual({ field: 'start_date', reason: 'date-missing' });
  });

  it('a first segment on a received-date stand-in is left unfiled, and its push says "date to set" (#768 I1)', async () => {
    await addTrip('Covers the received day', '2027-02-20', '2027-03-05');
    ollama = vi.fn(async (prompt) => (prompt.startsWith('You find the dates of travel legs') ? '{}' : JSON.stringify({ bookings: [{
      type: 'activity', title: 'Museum tour', segments: [{ kind: 'activity', start_local: '10:00', start_place: { name: 'Sample Museum', city: 'Madrid', country: 'ES' } }] }] })));
    await run([message({ html: '<p>Your museum tour at 10:00 is booked.</p>' })]);
    const [b] = await bookings();
    expect(b).toMatchObject({ trip_id: null, start_local: '2027-02-28' });
    expect(send.mock.calls[0][0].body).toMatch(/, date to set$/);
    expect(send.mock.calls[0][0].url).toBe('/admin/trips.html');
  });

  it('an email no reading can save keeps what the model read on the plain draft, flagged (#768)', async () => {
    ollama = vi.fn(async () => JSON.stringify({ bookings: [{ type: 'journey', provider: 'Example Air',
      segments: [{ start_local: '10:05', details: { flight_number: 'EX 31', departure_airport: 'LGW', arrival_airport: 'BCN' } }] }] }));
    const r = await run([message({ html: '<p>Flight EX 31 LGW to BCN, departs 10:05.</p>' })]);
    expect(r).toMatchObject({ imported: 0, unreadable: 1 });
    const { rows: [b] } = await pool.query('SELECT type, provider, notes FROM trip_bookings');
    expect(b).toEqual({ type: 'other', provider: 'Example Air', notes: 'EX 31 LGW→BCN 10:05' });
    const [flags] = await storedFlags();
    expect(flags.booking).toEqual(expect.arrayContaining([{ field: 'provider', reason: 'model-unchecked' }, { field: 'notes', reason: 'model-unchecked' }]));
  });

  it('a draft from markup has no review flags', async () => {
    await run([message()]);
    expect(await storedFlags()).toEqual([{ booking: null, segments: [null] }]);
  });

  it('no push, and nothing claimed, when Trips email pushes are off', async () => {
    await run([message()], { readSettings: async () => ({ tripMail: false }) });
    expect(send).not.toHaveBeenCalled();
    expect(await mailSends()).toEqual([]);
    expect(await bookings()).toHaveLength(1);
  });

  it('an email with two bookings files both, notes nothing, and pushes "2 bookings to check" once', async () => {
    const tripId = await addTrip('Porto', '2027-06-09', '2027-06-14');
    const r = await run([message({ html: fixture('stay-car-jsonld.html') })]);
    expect(r).toEqual({ result: 'ok', checked: 1, imported: 1, rejected: 0, unreadable: 0, duplicate: 0 });
    const all = await bookings();
    expect(all.map((b) => [b.type, b.reference, b.trip_id, b.status])).toEqual([
      ['car', 'TEST43', tripId, 'draft'], ['stay', 'TEST42', tripId, 'draft']]);
    expect((await pool.query('SELECT notes FROM trip_bookings')).rows).toEqual([{ notes: null }, { notes: null }]);
    const [log] = await mailLog();
    // booking_id is the first saved: the hotel, first in the email
    const hotel = all.find((b) => b.type === 'stay');
    expect(log).toMatchObject({ outcome: 'imported', booking_id: hotel.id, booking_count: 2 });
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0][0]).toMatchObject({ title: '2 bookings to check', body: `${hotel.title}, 10 Jun`, url: `/admin/trip.html?id=${tripId}` });
    expect(JSON.stringify(send.mock.calls[0][0])).not.toMatch(/TEST4[23]/);
    expect(await mailSends()).toHaveLength(1);
    expect(filedLines()).toEqual([`[trips/mail] filed — saved=2 duplicate=0 refused=0 outcome=imported log=${log.id}`]);
  });

  it('a single-booking email says "Booking to check" and has no note', async () => {
    await run([message()]);
    expect(send.mock.calls[0][0].title).toBe('Booking to check');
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
    expect((await mailLog())[0]).toMatchObject({ outcome: 'unreadable', booking_id: b.id, booking_count: 1 });
    expect(await storedFlags()).toEqual([PLAIN_FLAGS]);
    // The subject (which can carry a booking reference) stays off the lock screen
    expect(send.mock.calls[0][0]).toMatchObject({ title: 'Booking to check', body: 'Forwarded booking, 28 Feb' });
    expect(JSON.stringify(send.mock.calls[0][0])).not.toContain(SUBJECT);
  });

  it('a booking the site already has (same reference and start date) is a duplicate: no draft, no push', async () => {
    const tripId = await addTrip('Barcelona', '2027-03-11', '2027-03-16');
    // Another time on the same day still matches: the rule is the first segment's start date
    const heldId = await addBooking({ tripId, reference: 'TEST01', start_date: '2027-03-12', start_time: '09:00' });
    const r = await run([message()]);
    expect(r).toMatchObject({ checked: 1, imported: 0, duplicate: 1 });
    expect(await bookings()).toHaveLength(1);
    const [log] = await mailLog();
    expect(log).toMatchObject({ outcome: 'duplicate', reason: null, booking_id: heldId, booking_count: 0 });
    expect(filedLines()).toEqual([`[trips/mail] filed — saved=0 duplicate=1 refused=0 outcome=duplicate log=${log.id}`]);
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

  it('the same reference on another start date is not a duplicate', async () => {
    await addBooking({ title: 'Earlier', reference: 'TEST01', start_date: '2027-01-02', start_time: '08:00' });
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
    expect((await mailLog())[0]).toMatchObject({ outcome: 'unreadable', reason: 'insert-refused', booking_count: 1 });
    expect(await storedFlags()).toEqual([PLAIN_FLAGS]);
  });

  it('a model reply that ends before it starts loses only its end, and is imported', async () => {
    ollama = vi.fn(async () => JSON.stringify({ type: 'flight', title: 'Odd flight', start_local: '2027-03-13T10:00', start_tz: 'Europe/London',
      end_local: '2027-03-13T09:00', end_tz: 'Europe/London' }));
    const r = await run([message({ html: '<p>odd</p>' })]);
    expect(r).toMatchObject({ result: 'ok', imported: 1, unreadable: 0 });
    expect((await bookings())[0]).toMatchObject({ type: 'flight', title: 'Odd flight', start_local: '2027-03-13T10:00' });
    expect((await pool.query('SELECT end_date, end_time, end_tz FROM trip_segments')).rows[0]).toEqual({ end_date: null, end_time: null, end_tz: null });
    expect(await storedFlags()).toEqual([{ booking: null, segments: [[
      { field: 'start_tz', reason: 'zone-model' }, { field: 'end_date', reason: 'dropped' }, { field: 'end_tz', reason: 'dropped' }]] }]);
  });
});

// ── Filing every booking an email holds (#768): duplicates per booking, refused ones dropped
describe('filing several bookings from one email', () => {
  const STAY_CAR = () => message({ internetMessageId: '<stay-car@example.com>', html: fixture('stay-car-jsonld.html') });

  it('a hotel already held and a new car: the car is saved, imported, booking_count 1, one "Booking to check"', async () => {
    const tripId = await addTrip('Porto', '2027-06-09', '2027-06-14');
    const heldId = await addBooking({ tripId, type: 'stay', reference: 'TEST42', start_date: '2027-06-10', tz: 'Europe/Lisbon' });
    const r = await run([STAY_CAR()]);
    expect(r).toMatchObject({ checked: 1, imported: 1, duplicate: 0, unreadable: 0 });
    const all = await bookings();
    expect(all.map((b) => [b.type, b.reference, b.source])).toEqual([['stay', 'TEST42', 'manual'], ['car', 'TEST43', 'email']]);
    const car = all[1];
    expect(car.id).not.toBe(heldId);
    const [log] = await mailLog();
    expect(log).toMatchObject({ outcome: 'imported', reason: null, booking_id: car.id, booking_count: 1 });
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0][0]).toMatchObject({ title: 'Booking to check', body: `${car.title}, 10 Jun`, url: `/admin/trip.html?id=${tripId}` });
    expect(filedLines()).toEqual([`[trips/mail] filed — saved=1 duplicate=1 refused=0 outcome=imported log=${log.id}`]);
  });

  it('every booking a duplicate: duplicate, no draft, no push, booking_id the first held', async () => {
    const hotel = await addBooking({ type: 'stay', reference: 'TEST42', start_date: '2027-06-10', tz: 'Europe/Lisbon' });
    await addBooking({ type: 'car', reference: 'TEST43', start_date: '2027-06-10', tz: 'Europe/Lisbon' });
    const r = await run([STAY_CAR()]);
    expect(r).toMatchObject({ checked: 1, imported: 0, duplicate: 1 });
    expect(await bookings()).toHaveLength(2);
    expect((await mailLog())[0]).toMatchObject({ outcome: 'duplicate', reason: null, booking_id: hotel, booking_count: 0 });
    expect(send).not.toHaveBeenCalled();
    expect(await mailSends()).toEqual([]);
    expect(filedLines()[0]).toMatch(/filed — saved=0 duplicate=2 refused=0 outcome=duplicate /);
  });

  it('one refused and one saved: the saved one is imported, the refused one dropped (saved=1 refused=1)', async () => {
    const r = await run([message({ html: jsonLd(refusedFlight('TEST31'), carHire('TEST44')) })]);
    expect(r).toMatchObject({ result: 'ok', imported: 1, unreadable: 0 });
    const all = await bookings();
    expect(all.map((b) => [b.type, b.reference])).toEqual([['car', 'TEST44']]);
    const [log] = await mailLog();
    expect(log).toMatchObject({ outcome: 'imported', reason: null, booking_id: all[0].id, booking_count: 1 });
    expect(send.mock.calls[0][0]).toMatchObject({ title: 'Booking to check', body: `${all[0].title}, 10 Jun` });
    expect(filedLines()).toEqual([`[trips/mail] filed — saved=1 duplicate=0 refused=1 outcome=imported log=${log.id}`]);
  });

  it('all refused: the plain `other` draft, unreadable, insert-refused, its push never naming the subject', async () => {
    const r = await run([message({ html: jsonLd(refusedFlight('TEST31'), refusedFlight('TEST32', '2027-06-12')) })]);
    expect(r).toMatchObject({ result: 'ok', imported: 0, unreadable: 1 });
    const all = await bookings();
    expect(all).toHaveLength(1);
    expect(all[0]).toMatchObject({ type: 'other', title: SUBJECT, reference: null });
    expect(await storedFlags()).toEqual([PLAIN_FLAGS]);
    const [log] = await mailLog();
    expect(log).toMatchObject({ outcome: 'unreadable', reason: 'insert-refused', booking_id: all[0].id, booking_count: 1 });
    expect(send.mock.calls[0][0]).toMatchObject({ title: 'Booking to check', body: 'Forwarded booking, 28 Feb' });
    expect(JSON.stringify(send.mock.calls[0][0])).not.toContain(SUBJECT);
    expect(filedLines()).toEqual([`[trips/mail] filed — saved=1 duplicate=0 refused=2 outcome=unreadable log=${log.id}`]);
  });

  it('a duplicate and a refused one, nothing saved: still the plain draft, so the refused booking is not lost unseen', async () => {
    await addBooking({ type: 'car', reference: 'TEST44', start_date: '2027-06-10', tz: 'Europe/Lisbon' });
    const r = await run([message({ html: jsonLd(refusedFlight('TEST31'), carHire('TEST44')) })]);
    expect(r).toMatchObject({ imported: 0, duplicate: 0, unreadable: 1 });
    expect((await mailLog())[0]).toMatchObject({ outcome: 'unreadable', reason: 'insert-refused', booking_count: 1 });
    expect(filedLines()[0]).toMatch(/filed — saved=1 duplicate=1 refused=1 outcome=unreadable /);
  });

  it('two bookings in one email with the same reference: merged into one draft with both segments, never a duplicate of itself (#768)', async () => {
    const seg = (start) => ({ kind: 'activity', start_local: start, start_place: { city: 'Porto', country: 'PT' } });
    ollama = vi.fn(async () => JSON.stringify({ bookings: [
      { type: 'activity', title: 'Sample walking tour', reference: 'TEST45', segments: [seg('2027-06-10T09:00')] },
      { type: 'activity', title: 'Sample river cruise', reference: 'test45', segments: [seg('2027-06-10T15:00')] },
    ] }));
    const r = await run([message({ internetMessageId: '<two-same-ref@example.com>', html: '<p>Your activities, booking reference TEST45</p>' })]);
    expect(r).toMatchObject({ checked: 1, imported: 1, duplicate: 0 });
    const all = await bookings();
    expect(all.map((b) => [b.reference, b.start_local])).toEqual([['TEST45', '2027-06-10T09:00']]);
    const { rows } = await pool.query('SELECT start_time FROM trip_segments WHERE booking_id = $1 ORDER BY position', [all[0].id]);
    expect(rows.map((row) => String(row.start_time).slice(0, 5))).toEqual(['09:00', '15:00']);
    expect((await mailLog())[0]).toMatchObject({ outcome: 'imported', booking_count: 1 });
    expect(filedLines()[0]).toMatch(/filed — saved=1 duplicate=0 refused=0 outcome=imported /);
  });

  it('a re-read sets booking_count again on the same row, and files every booking beside the old drafts', async () => {
    await run([STAY_CAR()]);
    const [{ id: logId, booking_count: first }] = await mailLog();
    expect(first).toBe(2);
    await pool.query("UPDATE trip_mail_log SET outcome = 'requeued', booking_id = NULL, booking_count = NULL");
    send.mockClear();
    const r = await run([STAY_CAR()], { now: new Date('2027-03-02T10:00:00Z') });
    expect(r).toMatchObject({ checked: 1, imported: 1, duplicate: 0 });
    expect(await bookings()).toHaveLength(4);
    const log = await mailLog();
    expect(log).toHaveLength(1);
    expect(log[0]).toMatchObject({ id: logId, outcome: 'imported', booking_count: 2 });
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0][0].title).toBe('2 bookings to check');
  });

  it('the file line and the push carry no reference, subject or From', async () => {
    await run([STAY_CAR()]);
    const text = loggedText(spies);
    for (const secret of ['TEST42', 'TEST43', SUBJECT, OWNER, 'Sample Harbour', 'Porto']) {
      expect(filedLines().join('\n')).not.toContain(secret);
      // the hotel's name is the push's title, by design
      if (secret !== 'Sample Harbour') expect(JSON.stringify(send.mock.calls.map(([m]) => m))).not.toContain(secret);
    }
    expect(text).not.toMatch(/TEST4[23]/);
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
    await addBooking({ type: 'stay', title: 'Held', reference: 'TEST02', start_date: '2027-03-12', start_time: '15:00', tz: 'Europe/Madrid' });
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
    expect(log[0]).toMatchObject({ id: logId, outcome: 'imported', reason: null, booking_id: all[1].id, booking_count: 1 });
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
