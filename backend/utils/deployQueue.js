import fsPromises from 'fs/promises';
import path from 'path';
import crypto from 'crypto';
import { StringDecoder } from 'string_decoder';
import { logger } from './logger.js';

// Sentinel pattern that signals deploy completion in the log.
// Anchored to the banner box character (║) printed by print_deploy_status
// (deploy-lib-report.sh) so free text — e.g. a commit message printed during
// Phase 2 "Deployment details" that happens to contain "DEPLOY COMPLETE" —
// can never falsely end the stream early.
const SENTINEL_RE = /║\s+.*DEPLOY (COMPLETE|FAILED|ROLLED BACK) —/;
const ANSI_RE     = /\x1b\[[0-9;]*m/g;
const POLL_MS = 150;
export const MAX_WAIT_MS = 15 * 60 * 1000; // 15 minutes

// Banner word → run status, as deployLogParser.js END_STATUS names them.
const SENTINEL_STATUS = { 'COMPLETE': 'ok', 'FAILED': 'failed', 'ROLLED BACK': 'rolled_back' };

// Run IDs (#632): the backend puts one in every trigger; the daemon writes
// "[deploy-daemon] run=<id> …" to the deploy log before that run's output.
// The stream follows only the lines after its own marker, so it can never
// end on another run's banner. Same character rule as the daemon's check.
export const RUN_ID_RE = /^[A-Za-z0-9-]{8,64}$/;

export function newRunId() {
  return crypto.randomUUID();
}

// True if line is the daemon's marker for exactly this run (not one whose ID
// merely starts with it). Plain string search: no regex built from input.
function isRunMarker(line, runId) {
  const tag = `[deploy-daemon] run=${runId}`;
  const at  = line.indexOf(tag);
  if (at < 0) return false;
  const next = line.charAt(at + tag.length);
  return next === '' || /\s/.test(next);
}

// Write a JSON trigger file to the queue directory.
// The host daemon picks it up within ~2s, switches to `branch` with
// switch-branch.sh (#627) and calls deploy.sh. A rollback carries
// rollback_sha and no branch: the daemon resets to that commit instead.
// run_id (#632) lets the stream pick out this request's output — see RUN_ID_RE.
// Returns the payload written, so callers can log exactly what was queued.
// Throws if the file can't be written (EACCES, ENOSPC): callers must treat
// that as "nothing queued".
export async function writeQueueTrigger(env, { rollbackSha = null, branch = null, runId = null } = {}) {
  const queueDir = process.env.DEPLOY_QUEUE_DIR || '/deploy-queue';
  const filename = `${Date.now()}-${env}.json`;
  const payload = { env, requested_at: new Date().toISOString() };
  if (runId) payload.run_id = runId;
  if (rollbackSha) payload.rollback_sha = rollbackSha;
  else if (branch) payload.branch = branch;
  await fsPromises.writeFile(path.join(queueDir, filename), JSON.stringify(payload));
  return payload;
}

// Async generator: tails logPath from fromByte, yielding new lines as they arrive.
// Returns when a deploy-completion sentinel is seen, signal is aborted, or timeout.
// Callers that need to know which (#632) pass an `outcome` object; on return
// it holds { reason: 'sentinel' | 'aborted' | 'timeout', status?, sawRun? }:
// status is ok | failed | rolled_back for a sentinel. A timeout is NOT a
// finished deploy and must not be reported as one.
// With `runId`, lines before the daemon's "[deploy-daemon] run=<runId>"
// marker are skipped (they belong to another run) and their banners ignored.
// Buffers partial data across reads so that:
//  - multi-byte UTF-8 chars split at a read boundary are not garbled (StringDecoder)
//  - only complete lines are yielded (no half-written lines from the daemon)
//  - the sentinel is matched per complete line, so it cannot be missed when a
//    write lands across two polls, and ANSI codes cannot break the match
//  - log rotation is followed (#559): deploy.sh renames the log to .1 at the
//    start of a run, AFTER the admin console snapshotted fromByte from the old
//    file. A new inode, or a file smaller than our offset, means "new file":
//    read it from byte 0, which is exactly this run's output.
export async function* tailLogFile(logPath, fromByte, signal, { runId = null, outcome = {}, maxWaitMs = MAX_WAIT_MS } = {}) {
  let offset = fromByte;
  const deadline = Date.now() + maxWaitMs;
  let decoder = new StringDecoder('utf8');
  let pending = '';
  let ino = null;
  let inRun = !runId;
  outcome.sawRun = inRun;

  while (!signal?.aborted && Date.now() < deadline) {
    let size;
    try {
      const st = await fsPromises.stat(logPath);
      size = st.size;
      if ((ino !== null && st.ino !== ino) || size < offset) {
        logger.info({ logPath, previousOffset: offset, size, inodeChanged: ino !== null && st.ino !== ino },
          '[deploy-stream] Log rotated or truncated — following new file from byte 0');
        offset  = 0;
        pending = '';
        decoder = new StringDecoder('utf8');
      }
      ino = st.ino;
    } catch {
      await sleep(POLL_MS);
      continue;
    }

    if (size > offset) {
      const buf = Buffer.alloc(size - offset);
      const fh = await fsPromises.open(logPath, 'r');
      try {
        await fh.read(buf, 0, buf.length, offset);
      } finally {
        await fh.close();
      }
      offset = size;

      const lines = (pending + decoder.write(buf)).split('\n');
      pending = lines.pop(); // incomplete tail — kept for the next read

      let sentinel = null;
      for (const line of lines) {
        const clean = line.replace(ANSI_RE, '');
        if (!inRun) {
          if (!isRunMarker(clean, runId)) continue;   // another run's output
          inRun = true;
          outcome.sawRun = true;
          logger.info({ runId }, '[deploy-stream] run marker found — following this run');
        }
        if (clean.trim()) yield clean;
        const m = clean.match(SENTINEL_RE);
        if (m) sentinel = m[1];
      }
      if (sentinel) {
        outcome.reason = 'sentinel';
        outcome.status = SENTINEL_STATUS[sentinel];
        return;
      }
    } else {
      await sleep(POLL_MS);
    }
  }
  outcome.reason = signal?.aborted ? 'aborted' : 'timeout';
  if (outcome.reason === 'timeout') {
    logger.warn({ logPath, runId, sawRun: outcome.sawRun, maxWaitMs },
      '[deploy-stream] timed out waiting for the end banner — reporting an error, not done');
  }
}

function sleep(ms) {
  return new Promise(r => setTimeout(r, ms));
}
