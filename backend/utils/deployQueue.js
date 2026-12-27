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
// DRY RUN (#616): a dry run from the dashboard ends on that banner, not COMPLETE.
export const SENTINEL_RE = /║\s+.*DEPLOY (COMPLETE|FAILED|ROLLED BACK|DRY RUN) —/;
export const ANSI_RE     = /\x1b\[[0-9;]*m/g;
const POLL_MS = 150;
export const MAX_WAIT_MS = 15 * 60 * 1000; // 15 minutes per run, from its marker

// Banner word → run status, as deployLogParser.js END_STATUS names them.
const SENTINEL_STATUS = { 'COMPLETE': 'ok', 'FAILED': 'failed', 'ROLLED BACK': 'rolled_back', 'DRY RUN': 'dry_run' };

// ── Deploy options (#616)
// The deploy.sh options the dashboard may send, and where each is allowed.
// The backend refuses anything else with a 400 (parseDeployOptions); the
// daemon checks again and maps each name to its own fixed flag
// (deploy-daemon.sh, deploy_option_flags): keep the two tables the same.
// --quiet stays internal and --rollback has its own buttons.
export const DEPLOY_OPTIONS = {
  seed:            { flag: '--seed',            envs: ['dev'] },
  dry_run:         { flag: '--dry-run',         envs: ['dev', 'prod'] },
  skip_regression: { flag: '--skip-regression', envs: ['dev'] },
  // #742: quick dev deploys without the backend tests / the browser suites
  skip_vitest:     { flag: '--skip-vitest',     envs: ['dev'] },
  skip_browser:    { flag: '--skip-browser',    envs: ['dev'] },
  // #652: after a clean dev deploy, refresh the sudo-free host installs
  // (HOST_SCRIPT_INSTALLERS in deploy-lib-checks.sh) from the deployed branch
  install_host_scripts: { flag: '--install-host-scripts', envs: ['dev'] },
};

// What a daemon from #616 applies: its features file has no options= line
// (#652). A newer daemon lists its names, and the backend queues only those.
export const LEGACY_DAEMON_OPTIONS = ['seed', 'dry_run', 'skip_regression'];

// The options the page may offer in this env, in display order
export function deployOptionsFor(env) {
  return Object.keys(DEPLOY_OPTIONS).filter((name) => DEPLOY_OPTIONS[name].envs.includes(env));
}

// Checks a request's `options`. Returns { options: [names that are on] } or
// { error }. Absent or {} means no options. Only known names, each a real
// boolean, each allowed in this env; anything else is an error, never ignored.
export function parseDeployOptions(raw, env) {
  if (raw === undefined || raw === null) return { options: [] };
  if (typeof raw !== 'object' || Array.isArray(raw)) return { error: 'options must be an object of true/false values' };
  const on = [];
  for (const [name, value] of Object.entries(raw)) {
    if (!Object.hasOwn(DEPLOY_OPTIONS, name)) return { error: `Unknown deploy option '${String(name).slice(0, 40)}'` };
    if (typeof value !== 'boolean') return { error: `Deploy option '${name}' must be true or false` };
    if (!DEPLOY_OPTIONS[name].envs.includes(env)) return { error: `Deploy option '${name}' is not available on ${env}` };
    if (value) on.push(name);
  }
  return { options: Object.keys(DEPLOY_OPTIONS).filter((name) => on.includes(name)) };
}

// ── Daemon features file and option triggers (#616, review)
// A daemon that applies options writes .daemon-features into the queue folder
// when it starts, removes it when it stops, and refreshes its mtime every
// DAEMON_HEARTBEAT_SECONDS (deploy-daemon.sh, start_heartbeat). Options are
// queued only while that file names the option queue and is fresh: a daemon
// from before #616 ignores options (a ticked Dry run would deploy for real),
// and since #629 a prod deploy of an older main can install one. A file left
// by a daemon that was SIGKILLed or replaced stops being fresh within
// DAEMON_FEATURES_MAX_AGE_MS. The container can't see host pids, so the mtime
// is the liveness signal; host and container share the clock.
//
// Second line of defence: a trigger WITH options is written as
// <ts>-<env>.opts, which an old daemon (it globs *.json) never runs. Plain
// deploys and rollbacks stay <ts>-<env>.json, so they work with either daemon.
export const DAEMON_FEATURES_FILE = '.daemon-features';
export const DAEMON_FEATURES_MAX_AGE_MS = 60_000;
export const OPTIONS_TRIGGER_EXT = '.opts';
export const PLAIN_TRIGGER_EXT = '.json';

// { supported, reason, ageSeconds?, instance?, options? } — reason is ok |
// missing | old-daemon (file without deploy_options=1 / options_queue=opts) |
// stale. options (#652): the option names this daemon applies, from its
// options= line (known names only), or LEGACY_DAEMON_OPTIONS without one.
// Read through a file handle: route tests mock fs/promises.stat.
export async function daemonOptionsStatus({ now = Date.now() } = {}) {
  const queueDir = process.env.DEPLOY_QUEUE_DIR || '/deploy-queue';
  let fh;
  try {
    fh = await fsPromises.open(path.join(queueDir, DAEMON_FEATURES_FILE), 'r');
  } catch {
    return { supported: false, reason: 'missing' };
  }
  try {
    const st   = await fh.stat();
    const text = await fh.readFile('utf8');
    const instance = text.match(/^instance=([A-Za-z0-9-]{1,64})$/m)?.[1];
    if (!/^deploy_options=1$/m.test(text) || !/^options_queue=opts$/m.test(text) || !instance) {
      return { supported: false, reason: 'old-daemon' };
    }
    const listed = text.match(/^options=([a-z_,]{0,200})$/m)?.[1];
    const options = listed === undefined
      ? [...LEGACY_DAEMON_OPTIONS]
      : listed.split(',').filter((name) => Object.hasOwn(DEPLOY_OPTIONS, name));
    const ageMs = now - st.mtimeMs;
    const ageSeconds = Math.round(ageMs / 1000);
    // A future mtime beyond the limit is as suspect as an old one
    if (!Number.isFinite(ageMs) || Math.abs(ageMs) > DAEMON_FEATURES_MAX_AGE_MS) {
      return { supported: false, reason: 'stale', ageSeconds, instance, options };
    }
    return { supported: true, reason: 'ok', ageSeconds, instance, options };
  } catch {
    return { supported: false, reason: 'missing' };
  } finally {
    await fh.close().catch(() => {});
  }
}

export async function daemonSupportsOptions() {
  return (await daemonOptionsStatus()).supported;
}

// ── Host scripts install record (#652)
// install-claude-session.sh writes where the installed host scripts came from
// to ~/deploy-queue/.host-scripts (one host, so both sites read the same file).
// Returns { installer, branch, commit, installed_at, state, released } or null when
// there is no record. Every field is checked: anything else is left out, and a
// record without a valid branch is treated as unreadable. Display only — it
// never decides what runs. state (#652 review) is partial when the installer
// stopped after replacing a copy: never released, whatever the branch.
export const HOST_SCRIPTS_FILE = '.host-scripts';
const HOST_SCRIPTS_FIELDS = {
  installer:    /^[a-z0-9-]{1,40}$/,
  branch:       /^[A-Za-z0-9._/-]{1,100}$/,
  commit:       /^(?:[0-9a-f]{40}|unknown)$/,
  installed_at: /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/,
  state:        /^(?:complete|partial)$/,
};

export async function readHostScriptsRecord() {
  const queueDir = process.env.DEPLOY_QUEUE_DIR || '/deploy-queue';
  let fh;
  try {
    fh = await fsPromises.open(path.join(queueDir, HOST_SCRIPTS_FILE), 'r');
  } catch {
    return null;
  }
  try {
    const { buffer, bytesRead } = await fh.read({ buffer: Buffer.alloc(4096), position: 0 });
    const text = buffer.subarray(0, bytesRead).toString('utf8');
    const record = {};
    for (const [key, re] of Object.entries(HOST_SCRIPTS_FIELDS)) {
      const value = text.match(new RegExp(`^${key}=(.*)$`, 'm'))?.[1];
      if (value !== undefined && re.test(value)) record[key] = value;
    }
    if (!record.branch) {
      logger.warn({ file: HOST_SCRIPTS_FILE }, '[deploy-status] host scripts record unreadable — no valid branch=, not shown');
      return null;
    }
    // Records from before the state field were only written after a full run
    const state = record.state ?? 'complete';
    return { installer: record.installer ?? 'unknown', branch: record.branch, commit: record.commit ?? 'unknown',
      installed_at: record.installed_at ?? null, state, released: record.branch === 'main' && state === 'complete' };
  } catch (err) {
    logger.warn({ err: err.message }, '[deploy-status] host scripts record could not be read');
    return null;
  } finally {
    await fh.close().catch(() => {});
  }
}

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
// options (#616, deploys only): names from parseDeployOptions, written as
// { name: true } into a <ts>-<env>.opts file; none means no "options" field
// and the usual <ts>-<env>.json, exactly as before.
// Returns the payload written plus `file` (its name), so callers can log
// exactly what was queued.
// Throws if the file can't be written (EACCES, ENOSPC): callers must treat
// that as "nothing queued".
export async function writeQueueTrigger(env, { rollbackSha = null, branch = null, runId = null, options = [] } = {}) {
  const queueDir = process.env.DEPLOY_QUEUE_DIR || '/deploy-queue';
  const payload = { env, requested_at: new Date().toISOString() };
  if (runId) payload.run_id = runId;
  if (rollbackSha) payload.rollback_sha = rollbackSha;
  else if (branch) payload.branch = branch;
  if (!rollbackSha && options.length) payload.options = Object.fromEntries(options.map((name) => [name, true]));
  // Options → .opts, which only a daemon that applies them reads (see above)
  const ext = payload.options ? OPTIONS_TRIGGER_EXT : PLAIN_TRIGGER_EXT;
  const file = `${Date.now()}-${env}${ext}`;
  await fsPromises.writeFile(path.join(queueDir, file), JSON.stringify(payload));
  return { ...payload, file };
}

// Two separate limits (#629 review): a request queued behind another deploy
// can wait a long time before the daemon even starts it, and that wait must
// not eat into the time its own run is allowed.
//   MARKER_WAIT_MS  how long to wait for this run's "[deploy-daemon] run=<id>"
//                   marker — long enough to sit behind one or two full deploys
//   MAX_WAIT_MS     how long the run may take, counted from its marker (or,
//                   without a runId, from the start of the tail)
export const MARKER_WAIT_MS = 30 * 60 * 1000;

// Reads bytes [from, to) of a file. Returns null if it can't be read.
async function readRange(file, from, to) {
  if (to <= from) return Buffer.alloc(0);
  const fh = await fsPromises.open(file, 'r');
  try {
    const buf = Buffer.alloc(to - from);
    const { bytesRead } = await fh.read(buf, 0, buf.length, from);
    return buf.subarray(0, bytesRead);
  } finally {
    await fh.close();
  }
}

// Async generator: tails logPath from fromByte, yielding new lines as they arrive.
// Returns when a deploy-completion sentinel is seen, signal is aborted, or a
// time limit is hit. Callers that need to know which (#632) pass an `outcome`
// object; on return it holds
//   { reason: 'sentinel' | 'aborted' | 'timeout', status?, sawRun, limit? }
// status is ok | failed | rolled_back for a sentinel. limit, for a timeout,
// says which limit was hit: 'marker' (the daemon never started this run
// within markerWaitMs) or 'run' (no end banner within maxWaitMs of the run
// starting). A timeout is NOT a finished deploy and must not be reported as one.
// With `runId`, lines before the daemon's "[deploy-daemon] run=<runId>"
// marker are skipped (they belong to another run) and their banners ignored.
// Buffers partial data across reads so that:
//  - multi-byte UTF-8 chars split at a read boundary are not garbled (StringDecoder)
//  - only complete lines are yielded (no half-written lines from the daemon)
//  - the sentinel is matched per complete line, so it cannot be missed when a
//    write lands across two polls, and ANSI codes cannot break the match
//  - log rotation is followed (#559): a new inode, or a file smaller than our
//    offset, means "new file": read it from byte 0. Before switching, the
//    unread end of the old file is read from <log>.1 (where rotate-log.sh
//    moved it) so lines written just before a rotation — possibly this run's
//    marker — are not lost (#629 review).
//  - resuming a run (runId with fromByte 0) also looks in <log>.1 for the
//    marker, in case a rotation moved the run's start there.
export async function* tailLogFile(logPath, fromByte, signal, {
  runId = null, outcome = {}, maxWaitMs = MAX_WAIT_MS, markerWaitMs = MARKER_WAIT_MS,
} = {}) {
  let offset = fromByte;
  let decoder = new StringDecoder('utf8');
  let pending = '';
  let ino = null;
  let inRun = !runId;
  outcome.sawRun = inRun;
  const started = Date.now();
  let runDeadline = inRun ? started + maxWaitMs : null;
  const markerDeadline = started + markerWaitMs;
  const deadline = () => (inRun ? runDeadline : markerDeadline);

  // Yields the clean lines of `text` that belong to this run; returns the
  // end-banner word if one of them is a sentinel.
  function* handleLines(lines) {
    let sentinel = null;
    for (const line of lines) {
      const clean = line.replace(ANSI_RE, '');
      if (!inRun) {
        if (!isRunMarker(clean, runId)) continue;   // another run's output
        inRun = true;
        outcome.sawRun = true;
        runDeadline = Date.now() + maxWaitMs;
        logger.info({ runId, waitedMs: Date.now() - started }, '[deploy-stream] run marker found — following this run');
      }
      if (clean.trim()) yield clean;
      const m = clean.match(SENTINEL_RE);
      if (m) sentinel = m[1];
    }
    return sentinel;
  }
  const finish = (sentinel) => {
    outcome.reason = 'sentinel';
    outcome.status = SENTINEL_STATUS[sentinel];
  };

  // Resume: the marker may already have been rotated into <log>.1
  if (runId && fromByte === 0) {
    const rotated = `${logPath}.1`;
    try {
      const st  = await fsPromises.stat(rotated);
      const buf = await readRange(rotated, 0, st.size);
      const text = buf.toString('utf8');
      if (text.includes(`[deploy-daemon] run=${runId}`)) {
        const lines = text.split('\n');
        if (lines.at(-1) === '') lines.pop();
        logger.info({ runId, file: rotated }, '[deploy-stream] resume: run marker is in the rotated log — replaying it first');
        const sentinel = yield* handleLines(lines);
        if (sentinel) return finish(sentinel);
      }
    } catch { /* no rotated log — nothing to look at */ }
  }

  while (!signal?.aborted && Date.now() < deadline()) {
    let size;
    try {
      const st = await fsPromises.stat(logPath);
      size = st.size;
      const inodeChanged = ino !== null && st.ino !== ino;
      if (inodeChanged || size < offset) {
        logger.info({ logPath, previousOffset: offset, size, inodeChanged },
          '[deploy-stream] Log rotated or truncated — following new file from byte 0');
        if (inodeChanged) {
          // Drain what was written to the old file after our last read
          let drained = null;
          try {
            const old = await fsPromises.stat(`${logPath}.1`);
            if (old.ino === ino && old.size > offset) drained = await readRange(`${logPath}.1`, offset, old.size);
          } catch { /* .1 gone or never there: nothing to drain */ }
          const tail = drained ? pending + decoder.write(drained) : pending;
          const lines = (tail + decoder.end()).split('\n');
          if (lines.at(-1) === '') lines.pop();
          if (drained) {
            logger.info({ logPath, bytes: drained.length }, '[deploy-stream] read the end of the rotated log before following the new one');
          }
          const sentinel = yield* handleLines(lines);
          if (sentinel) return finish(sentinel);
        }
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
      const buf = await readRange(logPath, offset, size);
      offset += buf.length;

      const lines = (pending + decoder.write(buf)).split('\n');
      pending = lines.pop(); // incomplete tail — kept for the next read

      const sentinel = yield* handleLines(lines);
      if (sentinel) return finish(sentinel);
    } else {
      await sleep(POLL_MS);
    }
  }
  outcome.reason = signal?.aborted ? 'aborted' : 'timeout';
  if (outcome.reason === 'timeout') {
    outcome.limit = inRun ? 'run' : 'marker';
    logger.warn({ logPath, runId, sawRun: outcome.sawRun, limit: outcome.limit, maxWaitMs, markerWaitMs },
      outcome.limit === 'run'
        ? '[deploy-stream] timed out — run started but no end banner within the run limit; reporting an error, not done'
        : '[deploy-stream] timed out — daemon never started this run within the wait limit; reporting an error, not done');
  }
}

function sleep(ms) {
  return new Promise(r => setTimeout(r, ms));
}
