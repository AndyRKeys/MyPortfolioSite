/**
 * Push reminders on real PostgreSQL (#549, part 3).
 *
 * - Migration 010: reminder_time on tasks and routines, and notification_sends,
 *   whose unique (kind, item_id, for_date) key makes each send happen once.
 * - sendDueReminders / sendMorningSummaryIfDue with the real sender against the
 *   loopback fake push service: no push ever leaves the machine. Every "now" is
 *   passed in, and switches are saved explicitly (Vitest runs with DEPLOY_ENV=dev,
 *   where they default off).
 */
import { describe, it, expect, beforeEach, afterEach, afterAll } from 'vitest';
import { readFile } from 'fs/promises';
import { generateVAPIDKeys } from 'web-push';
import { pool, resetWorkspace, api, createTask, createRoutine } from './helpers.js';
import { savePushSettings, PUSH_SETTINGS_KEYS } from '../../utils/pushSettings.js';
import { sendDueReminders, sendMorningSummaryIfDue } from '../../utils/reminders.js';
import { queueEvent, NOTIFY_KINDS } from '../../utils/notificationSends.js';
import { runRoutinesJob } from '../../utils/routinesJob.js';
import { makeTaskNow } from '../../utils/workspaceRoutines.js';
import { runDeployReportPush } from '../../utils/deployReportPush.js';
import { startFakePushService, newTestSubscription, decryptPayload } from '../helpers/fakePushService.js';

const sqlFile = (path) => readFile(new URL(`../../db/${path}`, import.meta.url), 'utf8');
const TASK_ID = '11111111-2222-4333-8444-555555555555';

beforeEach(async () => {
  await resetWorkspace();
  await pool.query('TRUNCATE notification_sends, push_subscriptions');
  await pool.query('DELETE FROM app_settings WHERE key = ANY($1)', [Object.values(PUSH_SETTINGS_KEYS)]);
});

afterAll(async () => {
  await pool.end();
});

describe('schema', () => {
  it('010 is re-runnable', async () => {
    const sql = await sqlFile('migrations/010_push_reminders.sql');
    await pool.query(sql);
    await pool.query(sql);
  });

  it('reminder_time is a nullable TIME on tasks and routines', async () => {
    const { rows } = await pool.query(
      `SELECT table_name, data_type, is_nullable FROM information_schema.columns
       WHERE column_name = 'reminder_time' AND table_name IN ('workspace_tasks', 'workspace_routines') ORDER BY 1`,
    );
    expect(rows).toEqual([
      { table_name: 'workspace_routines', data_type: 'time without time zone', is_nullable: 'YES' },
      { table_name: 'workspace_tasks', data_type: 'time without time zone', is_nullable: 'YES' },
    ]);
  });

  it('one row per (kind, item, day), also when item_id is null', async () => {
    const add = (kind, item, day) => pool.query(
      `INSERT INTO notification_sends (kind, item_id, for_date, state) VALUES ($1, $2, $3, 'claimed')`, [kind, item, day]);
    await add('morning-summary', null, '2027-01-04');
    await expect(add('morning-summary', null, '2027-01-04')).rejects.toMatchObject({ code: '23505' });
    await add('task-reminder', TASK_ID, '2027-01-04');
    await expect(add('task-reminder', TASK_ID, '2027-01-04')).rejects.toMatchObject({ code: '23505' });
    await add('task-reminder', TASK_ID, '2027-01-05');
    await add('task-overdue', TASK_ID, '2027-01-04');
  });

  it('kind and state are checked', async () => {
    await expect(pool.query(`INSERT INTO notification_sends (kind, for_date, state) VALUES ('other', '2027-01-04', 'claimed')`))
      .rejects.toMatchObject({ code: '23514' });
    await expect(pool.query(`INSERT INTO notification_sends (kind, for_date, state) VALUES ('morning-summary', '2027-01-04', 'done')`))
      .rejects.toMatchObject({ code: '23514' });
  });
});

// ── Sending (real sender, fake push service)

const vapid = generateVAPIDKeys();
const ENV = { VAPID_PUBLIC_KEY: vapid.publicKey, VAPID_PRIVATE_KEY: vapid.privateKey, VAPID_SUBJECT: 'https://andykeys.me', DEPLOY_ENV: 'prod' };
const ALL_ON = { morningSummary: true, summaryTime: '07:30', taskReminders: true, routineEvents: false, overdueEvents: false };
const DAY = '2027-01-04';          // January: UK time = UTC
const at = (hhmm, day = DAY) => new Date(`${day}T${hhmm}:00Z`);

let fake;
const subs = [];
async function addDevice(prefix = 'ok') {
  const sub = newTestSubscription(fake.url, prefix);
  subs.push(sub);
  await pool.query(
    `INSERT INTO push_subscriptions (endpoint, p256dh, auth, label) VALUES ($1, $2, $3, 'Chrome on Android')`,
    [sub.endpoint, sub.keys.p256dh, sub.keys.auth],
  );
  return sub;
}
// Every payload the fake push service received, decrypted
const payloads = () => fake.requests.map((r) => {
  const sub = subs.find((s) => new URL(s.endpoint).pathname === r.path);
  return decryptPayload(r.body, sub);
});
const sends = async () => (await pool.query(
  `SELECT kind, item_id, to_char(for_date, 'YYYY-MM-DD') AS for_date, state, attempts FROM notification_sends ORDER BY created_at, kind`)).rows;
const deps = { env: ENV };
const reminders = (now) => sendDueReminders(now, deps);
const summary = (now) => sendMorningSummaryIfDue(now, deps);
const done = (id) => api('patch', `/workspace/tasks/${id}`).send({ done: true }).expect(200);

describe('task reminders', () => {
  beforeEach(async () => {
    fake = await startFakePushService();
    subs.length = 0;
    await savePushSettings(ALL_ON);
  });
  afterEach(async () => { await fake.close(); });

  it('sends a due timed task once, with its title', async () => {
    await addDevice();
    const t = await createTask({ title: 'Call the bank', details: 'About the fee', due_date: DAY, reminder_time: '09:00' });
    expect(await reminders(at('09:00'))).toMatchObject({ due: 1, sent: 1, failed: 0, skipped: 0 });
    expect(payloads()).toEqual([{ title: 'Call the bank', body: 'About the fee', url: '/admin/workspace/tasks.html', tag: `task-${t.id}`, kind: 'task-reminder' }]);
    await reminders(at('09:01'));
    expect(fake.requests).toHaveLength(1);
    expect(await sends()).toEqual([{ kind: 'task-reminder', item_id: t.id, for_date: DAY, state: 'sent', attempts: 1 }]);
  });

  it('two ticks at once send once', async () => {
    await addDevice();
    await createTask({ title: 'x', due_date: DAY, reminder_time: '09:00' });
    await Promise.all([reminders(at('09:00')), reminders(at('09:00'))]);
    expect(fake.requests).toHaveLength(1);
  });

  it('not before its time, not done tasks, not tomorrow\'s, not untimed ones', async () => {
    await addDevice();
    await createTask({ title: 'later today', due_date: DAY, reminder_time: '10:00' });
    const d = await createTask({ title: 'done', due_date: DAY, reminder_time: '08:00' });
    await done(d.id);
    await createTask({ title: 'tomorrow', due_date: '2027-01-05', reminder_time: '08:00' });
    await createTask({ title: 'no time', due_date: DAY });
    await createTask({ title: 'no date', reminder_time: '08:00' });
    expect(await reminders(at('09:00'))).toMatchObject({ due: 0, sent: 0 });
    expect(fake.requests).toHaveLength(0);
    expect(await sends()).toEqual([]);
  });

  it('switch off: nothing claimed; switched on later the same day: sent (R8)', async () => {
    await addDevice();
    await savePushSettings({ taskReminders: false });
    await createTask({ title: 'x', due_date: DAY, reminder_time: '09:00' });
    await reminders(at('09:00'));
    expect(await sends()).toEqual([]);
    await savePushSettings({ taskReminders: true });
    await reminders(at('15:00'));
    expect(fake.requests).toHaveLength(1);
  });

  it('moved later after sending: no second push', async () => {
    await addDevice();
    const t = await createTask({ title: 'x', due_date: DAY, reminder_time: '09:00' });
    await reminders(at('09:00'));
    await api('patch', `/workspace/tasks/${t.id}`).send({ reminder_time: '10:00' }).expect(200);
    await reminders(at('10:00'));
    expect(fake.requests).toHaveLength(1);
  });

  it('due date moved to tomorrow: reminds tomorrow', async () => {
    await addDevice();
    const t = await createTask({ title: 'x', due_date: DAY, reminder_time: '09:00' });
    await reminders(at('09:00'));
    await api('patch', `/workspace/tasks/${t.id}`).send({ due_date: '2027-01-05' }).expect(200);
    await reminders(at('09:00', '2027-01-05'));
    expect(fake.requests).toHaveLength(2);
  });

  it('same-day catch-up, never the next day', async () => {
    await addDevice();
    await createTask({ title: 'caught up', due_date: DAY, reminder_time: '09:00' });
    expect(await reminders(at('15:00'))).toMatchObject({ sent: 1 });
    await createTask({ title: 'missed', due_date: DAY, reminder_time: '22:00' });
    expect(await reminders(at('08:00', '2027-01-05'))).toMatchObject({ due: 0, sent: 0 });
    expect(payloads().map((p) => p.title)).toEqual(['caught up']);
  });

  it('fall-back day: a 01:30 reminder goes once, not twice', async () => {
    await addDevice();
    await createTask({ title: 'x', due_date: '2027-10-31', reminder_time: '01:30' });
    await reminders(new Date('2027-10-31T00:30:00Z'));   // 01:30 BST
    await reminders(new Date('2027-10-31T01:30:00Z'));   // 01:30 GMT
    expect(fake.requests).toHaveLength(1);
  });

  it('spring-forward day: a 01:30 reminder goes once, at 02:00 BST', async () => {
    await addDevice();
    await createTask({ title: 'x', due_date: '2027-03-28', reminder_time: '01:30' });
    expect(await reminders(new Date('2027-03-28T00:59:00Z'))).toMatchObject({ sent: 0 });   // 00:59 GMT
    expect(await reminders(new Date('2027-03-28T01:00:00Z'))).toMatchObject({ sent: 1 });   // 02:00 BST
  });

  it('a failing device is retried, 3 attempts in all', async () => {
    await addDevice('error');
    const t = await createTask({ title: 'x', due_date: DAY, reminder_time: '09:00' });
    for (const m of ['09:00', '09:01', '09:02', '09:03']) await reminders(at(m));
    expect(fake.requests).toHaveLength(3);
    expect(await sends()).toEqual([{ kind: 'task-reminder', item_id: t.id, for_date: DAY, state: 'failed', attempts: 3 }]);
  });

  it('no devices: skipped, never retried — a device added later gets no backlog', async () => {
    await createTask({ title: 'x', due_date: DAY, reminder_time: '09:00' });
    expect(await reminders(at('09:00'))).toMatchObject({ skipped: 1 });
    expect((await sends())[0].state).toBe('skipped');
    await addDevice();
    await reminders(at('09:01'));
    expect(fake.requests).toHaveLength(0);
  });

  it('VAPID unset: skipped, never retried', async () => {
    await addDevice();
    await createTask({ title: 'x', due_date: DAY, reminder_time: '09:00' });
    expect(await sendDueReminders(at('09:00'), { env: { DEPLOY_ENV: 'prod' } })).toMatchObject({ skipped: 1 });
    await reminders(at('09:01'));
    expect(fake.requests).toHaveLength(0);
  });
});

describe('morning summary and events', () => {
  beforeEach(async () => {
    fake = await startFakePushService();
    subs.length = 0;
    await savePushSettings(ALL_ON);
  });
  afterEach(async () => { await fake.close(); });

  it('sent once at its time, with counts and titles', async () => {
    await addDevice();
    await createTask({ title: 'Today A', due_date: DAY });
    await createTask({ title: 'Today B', due_date: DAY, priority: 'high' });
    await createTask({ title: 'Late one', due_date: '2027-01-02' });
    await createTask({ title: 'Undated' });
    expect(await summary(at('07:29'))).toMatchObject({ result: 'not-yet' });
    expect(await summary(at('07:30'))).toMatchObject({ result: 'sent' });
    expect(await summary(at('07:31'))).toMatchObject({ result: 'already' });
    const [p] = payloads();
    expect(p).toMatchObject({ title: 'Morning summary', tag: 'morning-summary', kind: 'morning-summary', url: '/admin/workspace/tasks.html' });
    expect(p.body.startsWith('2 tasks today, 1 overdue')).toBe(true);
    expect(p.body).toContain('Late one, Today B, Today A');
    expect(fake.requests).toHaveLength(1);
  });

  it('switched off with no events: nothing sent', async () => {
    await addDevice();
    await savePushSettings({ morningSummary: false });
    await createTask({ title: 'x', due_date: DAY });
    expect(await summary(at('07:30'))).toMatchObject({ result: 'empty' });
    expect(fake.requests).toHaveLength(0);
  });

  it('an empty day: nothing sent, and the day is claimed', async () => {
    await addDevice();
    expect(await summary(at('07:30'))).toMatchObject({ result: 'empty' });
    await createTask({ title: 'added at 8', due_date: DAY });
    expect(await summary(at('08:00'))).toMatchObject({ result: 'already' });
    expect(fake.requests).toHaveLength(0);
  });

  it('catch-up within 4 hours; past that it is skipped and queued events wait', async () => {
    await addDevice();
    await createTask({ title: 'x', due_date: DAY });
    expect(await summary(at('11:00'))).toMatchObject({ result: 'sent' });
    await savePushSettings({ routineEvents: true });
    const t = await createTask({ title: 'from a routine', due_date: '2027-01-09' });
    await queueEvent(pool, { kind: NOTIFY_KINDS.routineTask, itemId: t.id, forDate: '2027-01-05' });
    expect(await summary(at('11:31', '2027-01-05'))).toMatchObject({ result: 'too-late' });
    expect((await sends()).find((r) => r.kind === 'routine-task').state).toBe('queued');
    expect(fake.requests).toHaveLength(1);
  });

  it('events folded in when the summary is on; done or deleted tasks dropped', async () => {
    await addDevice();
    await savePushSettings({ routineEvents: true, overdueEvents: true });
    const open = await createTask({ title: 'Pay rent', due_date: '2027-01-09' });
    const ticked = await createTask({ title: 'Ticked one', due_date: '2027-01-09' });
    const gone = await createTask({ title: 'Deleted one', due_date: '2027-01-09' });
    for (const t of [open, ticked, gone]) await queueEvent(pool, { kind: NOTIFY_KINDS.routineTask, itemId: t.id, forDate: '2027-01-03' });
    await done(ticked.id);
    await api('delete', `/workspace/tasks/${gone.id}`).expect(200);
    await createTask({ title: 'Was due yesterday', due_date: '2027-01-03' });
    expect(await summary(at('07:30'))).toMatchObject({ result: 'sent' });
    const [p] = payloads();
    expect(p.body).toContain('New from routines: Pay rent');
    expect(p.body).toContain('Overdue: Was due yesterday');
    expect(p.body).not.toContain('Ticked one');
    expect(p.body).not.toContain('Deleted one');
    const rows = await sends();
    const stateOf = (id) => rows.find((r) => r.item_id === id && r.kind === 'routine-task').state;
    expect([stateOf(open.id), stateOf(ticked.id), stateOf(gone.id)]).toEqual(['sent', 'skipped', 'skipped']);
  });

  it('a summary of nothing but dropped events is not sent', async () => {
    await addDevice();
    await savePushSettings({ routineEvents: true });
    const gone = await createTask({ title: 'Deleted one', due_date: '2027-01-09' });
    await queueEvent(pool, { kind: NOTIFY_KINDS.routineTask, itemId: gone.id, forDate: '2027-01-03' });
    await api('delete', `/workspace/tasks/${gone.id}`).expect(200);
    expect(await summary(at('07:30'))).toMatchObject({ result: 'empty' });
    expect(fake.requests).toHaveLength(0);
  });

  it('events alone when the summary is off: one notification per kind', async () => {
    await addDevice();
    await savePushSettings({ morningSummary: false, routineEvents: true, overdueEvents: true });
    const a = await createTask({ title: 'Routine A', due_date: '2027-01-09' });
    const b = await createTask({ title: 'Routine B', due_date: '2027-01-09' });
    for (const t of [a, b]) await queueEvent(pool, { kind: NOTIFY_KINDS.routineTask, itemId: t.id, forDate: '2027-01-03' });
    await createTask({ title: 'Was due yesterday', due_date: '2027-01-03' });
    expect(await summary(at('07:30'))).toMatchObject({ result: 'sent' });
    const got = payloads().sort((x, y) => x.tag.localeCompare(y.tag));
    expect(got.map((p) => p.tag)).toEqual(['routine-task', 'task-overdue']);
    expect(got[0]).toMatchObject({ title: 'New from routines', body: 'Routine A, Routine B' });
    expect(got[1]).toMatchObject({ title: 'Now overdue', body: 'Was due yesterday' });
    expect((await sends()).find((r) => r.kind === 'morning-summary').state).toBe('skipped');
  });

  it('events switched off are drained, not sent (R6)', async () => {
    await addDevice();
    await savePushSettings({ morningSummary: false, routineEvents: false });
    const t = await createTask({ title: 'Routine A', due_date: '2027-01-09' });
    await queueEvent(pool, { kind: NOTIFY_KINDS.routineTask, itemId: t.id, forDate: '2027-01-03' });
    await summary(at('07:30'));
    expect((await sends()).find((r) => r.kind === 'routine-task').state).toBe('skipped');
    await savePushSettings({ routineEvents: true });
    await summary(at('07:30', '2027-01-05'));
    expect(fake.requests).toHaveLength(0);
  });

  it('a routine paused before summary time drops its event; its task stays', async () => {
    await addDevice();
    await savePushSettings({ morningSummary: false, routineEvents: true });
    const r = await createRoutine({ title: 'Bins', interval_unit: 'week', interval_count: 1, next_due: '2027-01-09' });
    const { rows } = await pool.query(
      `INSERT INTO workspace_tasks (title, due_date, routine_id, routine_due) VALUES ('Bins', '2027-01-09', $1, '2027-01-09') RETURNING id`, [r.id]);
    await queueEvent(pool, { kind: NOTIFY_KINDS.routineTask, itemId: rows[0].id, forDate: '2027-01-03' });
    await api('patch', `/workspace/routines/${r.id}`).send({ active: false }).expect(200);
    expect(await summary(at('07:30'))).toMatchObject({ result: 'empty' });
    expect(fake.requests).toHaveLength(0);
  });

  it("a routine task made by the daily job reaches the next summary; Run now's never does", async () => {
    await addDevice();
    await savePushSettings({ morningSummary: false, routineEvents: true });
    await createRoutine({ title: 'Bins', interval_unit: 'week', interval_count: 1, next_due: '2027-01-04' });
    const manual = await createRoutine({ title: 'Boiler service', interval_unit: 'month', interval_count: 12, next_due: '2027-06-01' });
    expect(await runRoutinesJob({ now: at('00:05'), trigger: 'schedule', db: pool })).toMatchObject({ result: 'ok', created: 1 });
    expect((await makeTaskNow(manual.id)).created).toBe(true);
    expect(await summary(at('07:30'))).toMatchObject({ result: 'sent' });
    expect(payloads()).toEqual([expect.objectContaining({ title: 'New from routines', body: 'Bins' })]);
  });

  it('a failed summary releases it and its events for the next tick', async () => {
    await addDevice('error');
    await savePushSettings({ routineEvents: true });
    const t = await createTask({ title: 'Routine A', due_date: '2027-01-09' });
    await queueEvent(pool, { kind: NOTIFY_KINDS.routineTask, itemId: t.id, forDate: '2027-01-03' });
    expect(await summary(at('07:30'))).toMatchObject({ result: 'failed' });
    expect(await summary(at('07:31'))).toMatchObject({ result: 'failed' });
    expect(fake.requests).toHaveLength(2);
    expect((await sends()).map((r) => [r.kind, r.state, r.attempts])).toEqual([
      ['routine-task', 'failed', 2], ['morning-summary', 'failed', 2],
    ]);
  });
});

// ── Abroad (#731): clock-time pushes follow the zone the owner is in. The zone
// is passed in here; working it out from trips is tests/db/tripZone.db.test.js.

describe('abroad: the zone you are in', () => {
  const TOKYO = { ...deps, zone: 'Asia/Tokyo' };
  const LONDON = { ...deps, zone: 'Europe/London' };
  const utc = (iso) => new Date(iso);

  beforeEach(async () => {
    fake = await startFakePushService();
    subs.length = 0;
    await savePushSettings(ALL_ON);
  });
  afterEach(async () => { await fake.close(); });

  it('the 07:30 summary in Tokyo goes at 22:30 UTC the evening before, for_date the Tokyo date', async () => {
    await addDevice();
    await createTask({ title: 'Temple visit', due_date: '2027-06-02' });
    expect(await sendMorningSummaryIfDue(utc('2027-06-01T22:29:00Z'), TOKYO)).toMatchObject({ result: 'not-yet' });
    expect(await sendMorningSummaryIfDue(utc('2027-06-01T22:30:00Z'), TOKYO)).toMatchObject({ result: 'sent' });
    expect(payloads()[0].body.startsWith('1 task today')).toBe(true);
    expect(await sends()).toEqual([{ kind: 'morning-summary', item_id: null, for_date: '2027-06-02', state: 'sent', attempts: 1 }]);
  });

  it('zone flips Tokyo → London the same real day: no second summary for 2 June, and London\'s 1 June is past its window', async () => {
    await addDevice();
    await createTask({ title: 'x', due_date: '2027-06-02' });
    // Tokyo 07:30 on 2 June: sent, for_date 2027-06-02
    expect(await sendMorningSummaryIfDue(utc('2027-06-01T22:30:00Z'), TOKYO)).toMatchObject({ result: 'sent' });
    // One minute later the zone is London: 23:31 on 1 June there, long after
    // 07:30 + 4 h, so London's 1 June summary is too late (not claimed, not sent)
    expect(await sendMorningSummaryIfDue(utc('2027-06-01T22:31:00Z'), LONDON)).toMatchObject({ result: 'too-late' });
    // London 07:30 on 2 June (06:30Z): 2 June was already claimed by the Tokyo
    // summary, so nothing more. At most one per local date: a lost London 2 June
    // summary beats a duplicate.
    expect(await sendMorningSummaryIfDue(utc('2027-06-02T06:30:00Z'), LONDON)).toMatchObject({ result: 'already' });
    expect(fake.requests).toHaveLength(1);
    expect((await sends()).map((r) => r.for_date)).toEqual(['2027-06-02']);
    // London 3 June: a new for_date, sent as normal
    expect(await sendMorningSummaryIfDue(utc('2027-06-03T06:30:00Z'), LONDON)).toMatchObject({ result: 'sent' });
    expect(fake.requests).toHaveLength(2);
  });

  it('a task due 2 June at 09:00 rings at 09:00 Tokyo time (00:00 UTC), once, also after the zone flips to London', async () => {
    await addDevice();
    const t = await createTask({ title: 'Check out', due_date: '2027-06-02', reminder_time: '09:00' });
    // 08:59 in Tokyo: not yet
    expect(await sendDueReminders(utc('2027-06-01T23:59:00Z'), TOKYO)).toMatchObject({ due: 0, sent: 0 });
    expect(await sendDueReminders(utc('2027-06-02T00:00:00Z'), TOKYO)).toMatchObject({ due: 1, sent: 1 });
    expect(await sends()).toEqual([{ kind: 'task-reminder', item_id: t.id, for_date: '2027-06-02', state: 'sent', attempts: 1 }]);
    // Back in London, 09:00 BST on 2 June: same for_date, already sent
    expect(await sendDueReminders(utc('2027-06-02T08:00:00Z'), LONDON)).toMatchObject({ due: 0, sent: 0 });
    expect(fake.requests).toHaveLength(1);
  });

  it('in UK time (no zone) the same task waits for 09:00 BST, as before', async () => {
    await addDevice();
    await createTask({ title: 'Check out', due_date: '2027-06-02', reminder_time: '09:00' });
    expect(await sendDueReminders(utc('2027-06-02T00:00:00Z'), deps)).toMatchObject({ due: 0 });
    expect(await sendDueReminders(utc('2027-06-02T08:00:00Z'), deps)).toMatchObject({ due: 1, sent: 1 });
  });
});

describe('deploy results', () => {
  const REPORT = 'DEPLOY-REPORT v1\nverdict: COMPLETE\nenv: dev\nbranch: dev\nsha: 1234abcdef\n@@report\n'
    + '[deploy:vitest] step=5 status=ok tests=812 passed=812 failed=0\n@@problems\nFAIL tests/x.test.js > secret test name\n';
  beforeEach(async () => { fake = await startFakePushService(); subs.length = 0; });
  afterEach(async () => { await fake.close(); });

  it('one deploy push reaches the fake push service, [dev]-titled on dev', async () => {
    await addDevice();
    await savePushSettings({ deployResults: true });
    expect(await runDeployReportPush({ input: REPORT, env: { ...ENV, DEPLOY_ENV: 'dev' } })).toEqual({ status: 'sent', reason: 'sent', devices: 1 });
    expect(payloads()).toEqual([{
      title: '[dev] Deploy COMPLETE — dev', body: 'dev@1234abc\nVitest 812 passed, 0 failed', url: '/admin/deploy.html', tag: 'deploy', kind: 'deploy',
    }]);
  });

  it('switched off: nothing reaches the push service', async () => {
    await addDevice();
    await savePushSettings({ deployResults: false });
    expect(await runDeployReportPush({ input: REPORT, env: ENV })).toEqual({ status: 'skipped', reason: 'off', devices: 0 });
    expect(fake.requests).toHaveLength(0);
  });

  it('unsaved on dev: on by default (owner decision), so it is sent', async () => {
    await addDevice();
    expect((await runDeployReportPush({ input: REPORT, env: { ...ENV, DEPLOY_ENV: 'dev' } })).status).toBe('sent');
  });
});
