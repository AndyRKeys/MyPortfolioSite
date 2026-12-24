/**
 * Re-processes uploads stuck at media_status 'pending' (#634).
 *
 * Before #634, a photo or video added in the travel editor could finish
 * processing before the memory was saved; the worker's UPDATE then matched no
 * row and the saved row stayed 'pending' for good, with no thumbnail. This
 * fixes rows left behind like that (and any other stuck row):
 *   - derivatives already on disk → marked ready with their URLs
 *   - original on disk, no derivatives → processed again (same code as the worker)
 *   - original gone → marked 'error'
 *
 * Usage (inside the backend container; see docs/RUNBOOK.md):
 *   node scripts/reprocess-stuck-media.js --dry-run          # list, change nothing
 *   node scripts/reprocess-stuck-media.js                    # fix them
 *   node scripts/reprocess-stuck-media.js --older-than 60    # only rows pending > 60 min (default 15)
 *
 * Safe to run again: it only looks at rows still 'pending'.
 * Output: one line per upload, then
 *   [media-reprocess] done — found=N ready_from_disk=N reprocessed=N failed=N missing_original=N skipped=N dry_run=yes|no
 * Exits 1 if any upload failed or was missing its original.
 */

// The structured logger would print JSON lines between this script's own
// lines; keep it to warnings unless asked. Set before the imports load it.
process.env.LOG_LEVEL = process.env.MEDIA_REPROCESS_LOG_LEVEL || 'warn';

const args = process.argv.slice(2);
const dryRun = args.includes('--dry-run');
const olderIdx = args.indexOf('--older-than');
const olderThanMinutes = olderIdx >= 0 ? Number(args[olderIdx + 1]) : 15;
if (!Number.isInteger(olderThanMinutes) || olderThanMinutes < 0) {
  console.log('[media-reprocess] --older-than needs a whole number of minutes, e.g. --older-than 15');
  process.exit(2);
}

const { pool } = await import('../db/pool.js');
const { processJob } = await import('../workers/mediaProcessor.js');
const { reprocessStuckMedia } = await import('../utils/mediaReprocess.js');

const LABELS = {
  'ready-from-disk':  dryRun ? 'would mark ready (derivatives on disk)' : 'marked ready (derivatives on disk)',
  'reprocessed':      dryRun ? 'would process again'                    : 'processed again — ready',
  'failed':           'processing failed — marked error',
  'missing-original': dryRun ? 'would mark error (original file missing)' : 'marked error (original file missing)',
  'skipped':          'skipped',
};

let exitCode = 0;
try {
  console.log(`[media-reprocess] looking for uploads pending more than ${olderThanMinutes} min${dryRun ? ' (dry run — nothing will change)' : ''}`);
  const results = await reprocessStuckMedia({ db: pool, olderThanMinutes, dryRun, processJob });
  const count = (action) => results.filter((r) => r.action === action).length;
  for (const r of results) {
    const tag = r.action === 'failed' || r.action === 'missing-original' ? '[FAIL]' : r.action === 'skipped' ? '[SKIP]' : '[OK]  ';
    console.log(`  ${tag} ${r.mediaUrl} — ${LABELS[r.action]}${r.detail ? `: ${r.detail}` : ''}`);
  }
  console.log(`[media-reprocess] done — found=${results.length} ready_from_disk=${count('ready-from-disk')} reprocessed=${count('reprocessed')} failed=${count('failed')} missing_original=${count('missing-original')} skipped=${count('skipped')} dry_run=${dryRun ? 'yes' : 'no'}`);
  if (count('failed') || count('missing-original')) exitCode = 1;
} catch (err) {
  console.log(`[media-reprocess] error — ${err.message}`);
  exitCode = 1;
} finally {
  await pool.end();
}
process.exit(exitCode);
