/**
 * Seed script — sample Workspace tasks, notes and tags for the dev server (#548, #550)
 *
 * Usage (inside the backend container; seed-dev-data.sh runs it for you):
 *   node scripts/seed-workspace.js [api-root]
 *
 * api-root defaults to this container's own backend, http://localhost:$PORT.
 * Uses SEED_TOKEN if set, otherwise signs a token with JWT_SECRET.
 *
 * Goes through the API, so validation and the activity log work as usual.
 * Dates are set from today's UK date, so every group on the Tasks page has
 * something in it and the dashboard's "Due now" list has six. Then it adds six
 * Markdown notes, two of them pinned (seed-workspace-notes.js).
 *
 * Safe to run again: a task or note whose title is already there is skipped.
 * To get fresh dates, delete the sample tasks on the Tasks page, then run it again.
 * Exits 1 if anything couldn't be added or isn't where it should be.
 */
import jwt from 'jsonwebtoken';
import { ukDate } from '../utils/ukDate.js';
import { seedNotes } from './seed-workspace-notes.js';

const apiRoot = (process.argv[2] || `http://localhost:${process.env.PORT || 3001}`).replace(/\/$/, '');

// The UK date `days` from today, as YYYY-MM-DD
function day(days) {
  return ukDate(new Date(Date.now() + days * 24 * 60 * 60 * 1000));
}

// due is days from today, or null. group is where the Tasks page should show it.
const TASKS = [
  { title: 'Renew the www certificate', due: -3, priority: 'high', tags: ['server'], group: 'overdue',
    details: 'Add www to the certificate, then check https://www.andykeys.me loads without a warning.' },
  { title: 'Pay the window cleaner', due: -2, tags: ['home'], group: 'overdue' },
  { title: 'Reply to the Dependabot alerts', due: -1, tags: ['site'], group: 'overdue' },
  { title: 'Install server updates', due: 0, tags: ['server'], group: 'today' },
  { title: 'Book the car in for its MOT', due: 0, priority: 'high', tags: ['home'], group: 'today' },
  { title: 'Update the CV', due: 0, tags: ['site'], group: 'today' },
  { title: 'Check last night\'s backup restores', due: 1, tags: ['server'], group: 'later' },
  { title: 'Write the TidyAI blog post', due: 7, tags: ['site'], group: 'later',
    details: 'Cover why it exists and what it does so far.\nNotes: https://github.com/AndyRKeys' },
  { title: 'Renew the home insurance', due: 30, tags: ['home'], group: 'later' },
  { title: 'Tidy the garage and sort out the recycling for a trip to the tip before the weekend', tags: ['home'], group: 'none' },
  { title: 'Try Home Assistant alerts for the server', priority: 'low', tags: ['home', 'server'], group: 'none' },
  { title: 'Read up on upgrading to PostgreSQL 17', priority: 'low', group: 'none' },
  { title: 'Fix the travel map on small phones', tags: ['site'], done: true, group: 'done' },
  { title: 'Set up log rotation', due: -5, tags: ['server'], done: true, group: 'done' },
];

function token() {
  if (process.env.SEED_TOKEN) return process.env.SEED_TOKEN;
  if (!process.env.JWT_SECRET) throw new Error('JWT_SECRET is not set, and there is no SEED_TOKEN');
  return jwt.sign({ userId: 'dev-seed-user' }, process.env.JWT_SECRET, { expiresIn: '10m' });
}

const headers = { Authorization: `Bearer ${token()}`, 'Content-Type': 'application/json' };

async function call(method, path, body) {
  const res = await fetch(`${apiRoot}/workspace${path}`, { method, headers, body: body && JSON.stringify(body) });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`${method} ${path}: HTTP ${res.status} ${data.error || ''}`.trim());
  return data;
}

const groupOf = task => (task.done ? 'done' : task.due_state);

async function main() {
  console.log(`[seed:workspace] Adding sample tasks via ${apiRoot}/workspace`);
  const before = new Set((await call('GET', '/tasks?status=all')).map(t => t.title));
  let added = 0, skipped = 0, failed = 0;

  for (const { title, due, priority, tags, details, done } of TASKS) {
    if (before.has(title)) { skipped++; continue; }
    try {
      const task = await call('POST', '/tasks', {
        title, priority, tags, details, due_date: due === undefined ? null : day(due),
      });
      if (done) await call('PATCH', `/tasks/${task.id}`, { done: true });
      console.log(`  [OK]   ${title}`);
      added++;
    } catch (err) {
      console.log(`  [FAIL] ${title} — ${err.message}`);
      failed++;
    }
  }
  console.log(`[seed:workspace] added=${added} skipped=${skipped} failed=${failed}${skipped ? ` (${skipped} already there)` : ''}`);

  // Read them back: each sample task once, in the group the Tasks page should show it in
  const now = await call('GET', '/tasks?status=all');
  let wrong = 0;
  for (const { title, group } of TASKS) {
    const found = now.filter(t => t.title === title);
    if (found.length !== 1) {
      console.log(`  [FAIL] "${title}" is there ${found.length} times, expected once`);
      wrong++;
    } else if (!before.has(title) && groupOf(found[0]) !== group) {
      // Ones added on an earlier day have moved on since, so only today's are checked
      console.log(`  [FAIL] "${title}" shows as ${groupOf(found[0])}, expected ${group}`);
      wrong++;
    }
  }
  const due = (await call('GET', '/tasks?due=now')).length;

  console.log(`[seed:workspace] Adding sample notes via ${apiRoot}/workspace/notes`);
  const notes = await seedNotes(call);
  wrong += notes.wrong;
  failed += notes.failed;

  // Last, and covering tasks and notes: deploy.sh reads its check= for the deploy summary
  const checked = wrong || notes.failed ? 'failed' : 'ok';
  console.log(`[seed:workspace] check=${checked} wrong=${wrong} due_now=${due}`);
  return failed || wrong ? 1 : 0;
}

main().then(code => process.exit(code), (err) => {
  console.log(`  [FAIL] ${err.message}${err.cause ? ` (${err.cause.code || err.cause.message})` : ''}`);
  console.log('[seed:workspace] status=failed — is the backend running?');
  process.exit(1);
});
