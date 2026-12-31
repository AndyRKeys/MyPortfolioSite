/**
 * Adds the dev sample data (#616): blog posts, travel memories, Workspace
 * tasks, notes, snippets, bookmarks and routines, and trips with their bookings
 * (#731), from scripts/seed-data.js, the same list and the same code
 * (utils/devSeed.js) as "Add sample data" on the dev Deploy page.
 *
 * Usage (inside the dev backend container; seed-dev-data.sh runs it for you):
 *   node scripts/seed-dev.js
 *
 * Talks to the database directly (the container's DB_* settings), so it needs
 * no login token. Refuses to run unless DEPLOY_ENV is dev.
 *
 * Safe to run again: anything whose title is already there is skipped. Then
 * every sample is read back: each Workspace item once, and the ones added now
 * in the right group, pinned state and tags, and each trip with all its bookings.
 *
 * Output: one [OK]/[FAIL] line per item added or failed, then
 *     Seeded : N items
 *     Skipped: N items (already there)
 *   [dev-seed] add — added=N skipped=N removed=0 failed=N check=ok|failed
 *   [seed:workspace] check=ok|failed wrong=N due_now=N
 * The last line is what deploy.sh's run_dev_seed reads for the deploy summary
 * (scripts/deploy/deploy-lib-tests.sh); change both together.
 * Exits 1 if anything couldn't be added or isn't where it should be.
 */

if (process.env.DEPLOY_ENV !== 'dev') {
  console.log(`  [FAIL] DEPLOY_ENV is ${process.env.DEPLOY_ENV || 'not set'}, not dev — sample data is for the dev site only`);
  console.log('[seed:workspace] check=failed wrong=0 due_now=0');
  process.exit(1);
}

// The structured logger would print JSON lines into the deploy log; this
// script prints its own plain lines instead. Set before the imports load it.
process.env.LOG_LEVEL = process.env.SEED_LOG_LEVEL || 'warn';

const { addSampleData, SAMPLE_KINDS } = await import('../utils/devSeed.js');
const { logAudit } = await import('../utils/audit.js');
const { pool } = await import('../db/pool.js');

// logAudit takes a request; this is who did it when there is none
const SCRIPT_ACTOR = { headers: {}, socket: {}, user: { sub: 'seed-dev-data.sh' } };

async function main() {
  console.log('[seed:workspace] Adding sample posts, travel memories, tasks, notes, snippets, bookmarks, routines and trips');
  const r = await addSampleData();
  for (const item of r.items) {
    const label = SAMPLE_KINDS[item.type].label;
    if (item.status === 'added')  console.log(`  [OK]   ${label}: ${item.title}`);
    if (item.status === 'failed') console.log(`  [FAIL] ${label}: ${item.title} — ${item.error}`);
  }
  for (const problem of r.problems.filter((p) => !p.includes("couldn't be added"))) console.log(`  [FAIL] ${problem}`);
  for (const warning of r.warnings) console.log(`  [WARN] ${warning} — older copies; remove them under Sample data on the dev Deploy page`);
  await logAudit(SCRIPT_ACTOR, 'seed.add', 'seed', null, {
    added: r.added, skipped: r.skipped, failed: r.failed, check: r.check, by_type: r.by_type, via: 'seed-dev.js',
  });
  console.log(`  Seeded : ${r.added} items`);
  console.log(`  Skipped: ${r.skipped} items (already there)`);
  if (r.failed) console.log(`  Failed : ${r.failed} items`);
  console.log(`[dev-seed] add — added=${r.added} skipped=${r.skipped} removed=0 failed=${r.failed} check=${r.check}`);
  // Last: deploy.sh reads its check= for the deploy summary
  console.log(`[seed:workspace] check=${r.check} wrong=${r.wrong} due_now=${r.due_now}`);
  return r.check === 'ok' ? 0 : 1;
}

main()
  .then(async (code) => { await pool.end().catch(() => {}); process.exit(code); })
  .catch(async (err) => {
    console.log(`  [FAIL] ${err.message}${err.code ? ` (${err.code})` : ''}`);
    console.log('[seed:workspace] check=failed wrong=0 due_now=0 status=failed — is the database up?');
    await pool.end().catch(() => {});
    process.exit(1);
  });
