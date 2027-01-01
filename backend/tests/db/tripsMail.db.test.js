/**
 * The Forwarded emails routes (#731; #763 pulled into #764) on real
 * PostgreSQL: the log's 30-day window, order and booking join, and Read
 * again's refusals and its update (the old draft kept). The check that
 * follows runs for real with no Outlook settings here, so it is
 * not-configured and the row stays queued, as on a site whose mailbox no
 * longer holds the email.
 */
import { describe, it, expect, beforeEach, afterAll } from 'vitest';
import { api, pool, resetWorkspace, auditRows } from './helpers.js';
import { resetTripMailJobForTests } from '../../utils/tripMailJob.js';
import { withTransaction } from '../../db/transaction.js';
import { insertBooking } from '../../utils/trips.js';

const addLog = async ({ messageId, outcome = 'imported', receivedDaysAgo = 1, bookingId = null, sender = null, reason = null }) => (await pool.query(
  `INSERT INTO trip_mail_log (message_id, received_at, outcome, booking_id, sender_masked, reason)
   VALUES ($1, now() - make_interval(days => $2), $3, $4, $5, $6) RETURNING id`,
  [messageId, receivedDaysAgo, outcome, bookingId, sender, reason])).rows[0].id;
// An email draft with one segment, as the mail check files it
const addDraft = (title, tripId = null) => withTransaction((client) => insertBooking(client, tripId,
  { type: 'flight', title, segments: [{ kind: 'flight', start_date: '2027-05-01', start_time: '09:30', start_tz: 'Europe/London' }] },
  { status: 'draft', source: 'email', sourceMessageId: `<${title}@mail.test>` }));

beforeEach(async () => {
  await resetWorkspace();
  await pool.query("TRUNCATE trip_mail_log, notification_sends; DELETE FROM app_settings WHERE key = 'trips_mail_last_run'; DELETE FROM rate_limits");
  resetTripMailJobForTests();
});
afterAll(() => pool.end());

describe('GET /trips/mail/log', () => {
  it('lists the last 30 days newest first, with the booking (filed or not) or null', async () => {
    const tripId = (await pool.query("INSERT INTO trips (name, start_date, end_date) VALUES ('Lisbon', '2027-05-01', '2027-05-07') RETURNING id")).rows[0].id;
    const filed = await addDraft('Filed flight', tripId);
    const unfiled = await addDraft('Unfiled flight');
    const a = await addLog({ messageId: '<a@x>', receivedDaysAgo: 3, bookingId: filed });
    const b = await addLog({ messageId: '<b@x>', receivedDaysAgo: 1, bookingId: unfiled, outcome: 'unreadable' });
    const c = await addLog({ messageId: '<c@x>', receivedDaysAgo: 2, outcome: 'rejected', reason: 'not-owner', sender: 'st***@example.org' });
    await addLog({ messageId: '<old@x>', receivedDaysAgo: 31 });
    const res = await api('get', '/trips/mail/log');
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.body.log.map((r) => r.id)).toEqual([b, c, a]);
    expect(res.body.log[0].booking).toEqual({ id: unfiled, title: 'Unfiled flight', type: 'flight', status: 'draft', trip_id: null });
    expect(res.body.log[1]).toMatchObject({ outcome: 'rejected', reason: 'not-owner', sender_masked: 'st***@example.org', booking: null });
    expect(res.body.log[2].booking).toMatchObject({ id: filed, trip_id: tripId });
  });

  it('returns each row\'s Outlook link (migration 015), null when there is none', async () => {
    const link = 'https://outlook.office.com/mail/inbox/id/AAMk%2Bsample';
    const withLink = await addLog({ messageId: '<l@x>', receivedDaysAgo: 1 });
    await pool.query('UPDATE trip_mail_log SET web_link = $1 WHERE id = $2', [link, withLink]);
    const without = await addLog({ messageId: '<n@x>', receivedDaysAgo: 2 });
    const { log } = (await api('get', '/trips/mail/log')).body;
    expect(log.map((r) => [r.id, r.web_link])).toEqual([[withLink, link], [without, null]]);
  });

  it('returns each row\'s booking_count (migration 016), null for a row read before it', async () => {
    const three = await addLog({ messageId: '<three@x>', receivedDaysAgo: 1 });
    await pool.query('UPDATE trip_mail_log SET booking_count = 3 WHERE id = $1', [three]);
    const old = await addLog({ messageId: '<old016@x>', receivedDaysAgo: 2 });
    const { log } = (await api('get', '/trips/mail/log')).body;
    expect(log.map((r) => [r.id, r.booking_count])).toEqual([[three, 3], [old, null]]);
  });

  it('a deleted booking leaves its row with booking null', async () => {
    const id = await addDraft('Gone');
    await addLog({ messageId: '<g@x>', bookingId: id });
    await pool.query('DELETE FROM trip_bookings WHERE id = $1', [id]);
    expect((await api('get', '/trips/mail/log')).body.log[0].booking).toBeNull();
  });
});

describe('POST /trips/mail/log/:id/reread', () => {
  it('queues the email, keeps its old draft untouched, audits the id only, and runs the check', async () => {
    const draft = await addDraft('Keep me');
    const before = (await pool.query('SELECT * FROM trip_bookings WHERE id = $1', [draft])).rows[0];
    const id = await addLog({ messageId: '<r@x>', bookingId: draft });
    const res = await api('post', `/trips/mail/log/${id}/reread`);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ queued: true, result: 'not-configured' });
    expect((await pool.query('SELECT outcome, booking_id FROM trip_mail_log WHERE id = $1', [id])).rows)
      .toEqual([{ outcome: 'requeued', booking_id: null }]);
    expect((await pool.query('SELECT * FROM trip_bookings WHERE id = $1', [draft])).rows[0]).toEqual(before);
    expect((await auditRows()).filter((r) => r.action === 'trips.mail.reread'))
      .toEqual([{ action: 'trips.mail.reread', entity_type: 'trip_mail_log', entity_id: id, detail: { actor: 'db-test' } }]);   // actor: the test token's sub (helpers.js)

    // Shown as queued, and a second press is refused
    expect((await api('get', '/trips/mail/log')).body.log[0]).toMatchObject({ id, outcome: 'requeued', booking: null });
    const again = await api('post', `/trips/mail/log/${id}/reread`);
    expect(again.status).toBe(409);
  });

  it('404 for a row that is not there; 409 for one older than 30 days', async () => {
    expect((await api('post', '/trips/mail/log/11111111-2222-4333-8444-555555555555/reread')).status).toBe(404);
    const old = await addLog({ messageId: '<old@x>', receivedDaysAgo: 31 });
    const res = await api('post', `/trips/mail/log/${old}/reread`);
    expect(res.status).toBe(409);
    expect((await pool.query('SELECT outcome FROM trip_mail_log WHERE id = $1', [old])).rows[0].outcome).toBe('imported');
  });
});

describe('POST /trips/mail/check-now', () => {
  it('runs the real check: with no Outlook settings it answers not-configured, audited', async () => {
    const res = await api('post', '/trips/mail/check-now');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ result: 'not-configured', checked: 0, imported: 0, rejected: 0, unreadable: 0, duplicate: 0 });
    expect((await auditRows()).filter((r) => r.action === 'trips.mail.check_now'))
      .toEqual([{ action: 'trips.mail.check_now', entity_type: 'trip_mail', entity_id: null, detail: { actor: 'db-test', result: 'not-configured' } }]);
  });
});
