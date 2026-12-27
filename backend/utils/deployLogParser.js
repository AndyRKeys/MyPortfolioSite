import fsPromises from 'fs/promises';

// eslint-disable-next-line no-control-regex
const ANSI_RE    = /\x1b\[[0-9;]*m/g;
const stripAnsi  = s => s.replace(ANSI_RE, '');

const START_RE    = /║\s+🚀\s+(?:Dev|Prod) Deploy\s+—\s+(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2})/;
// End-of-run verdict banner from print_deploy_status (deploy-lib-report.sh).
// Matched on the TEXT, not the icon: the ↩️ icon carries a variation selector
// and icons may change; the status words are the contract (#584).
const END_RE = /║\s+\S+\s+DEPLOY (COMPLETE|FAILED|ROLLED BACK|DRY RUN)\s+—\s+\w+\s+—\s+(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2})/;
const END_STATUS = {
  'COMPLETE':    'ok',
  'FAILED':      'failed',
  'ROLLED BACK': 'rolled_back',
  'DRY RUN':     'dry_run',
};

// The suites a deploy left out on request (#742), from its [deploy:tests] line
// (run_post_deploy_tests in deploy-lib-tests.sh). Known names only.
const SKIPPED_RE = /^\[deploy:tests\] (?:step=\d+ )?status=skipped suites=(\S+)/;
const SUITES = ['backend', 'browser', 'regression'];
export function skippedSuites(line) {
  return (SKIPPED_RE.exec(line)?.[1] ?? '').split(',').filter((name) => SUITES.includes(name));
}

export function parseDeployRuns(logText, limit = 2) {
  if (!limit) return [];
  const lines = logText.split('\n');
  const runs  = [];
  let current = null;

  for (const line of lines) {
    const startMatch = line.match(START_RE);
    if (startMatch) {
      current = { started_at: startMatch[1], lines: [], skipped: [] };
    }
    if (current) {
      current.lines.push(line);
      const skipped = skippedSuites(line);
      if (skipped.length) current.skipped = skipped;
      const end = line.match(END_RE);
      if (end) {
        runs.push({
          started_at: current.started_at,
          ended_at:   end[2],
          status:     END_STATUS[end[1]],
          tests_skipped: current.skipped,
          raw:        stripAnsi(current.lines.join('\n')),
        });
        current = null;
      }
    }
  }

  return runs.slice(-limit).reverse();
}

// ── Bounded log reading for deploy history (#559)
// The deploy log used to be read whole on every history request (it grew to
// several MB). Read only the last maxBytes; if that holds fewer than minRuns
// complete runs (e.g. just after rotation), prepend the tail of <log>.1.
// A run cut off at the start of a tail has no START line, so the parser skips
// it rather than mis-reporting it.
export const DEPLOY_HISTORY_READ_BYTES = 2 * 1024 * 1024;

async function readTail(filePath, maxBytes) {
  const fh = await fsPromises.open(filePath, 'r');
  try {
    const { size } = await fh.stat();
    const start = Math.max(0, size - maxBytes);
    const buf = Buffer.alloc(size - start);
    await fh.read(buf, 0, buf.length, start);
    let text = buf.toString('utf8');
    if (start > 0) text = text.slice(text.indexOf('\n') + 1); // drop the partial first line
    return text;
  } finally {
    await fh.close();
  }
}

export async function readRecentDeployLog(logPath, { maxBytes = DEPLOY_HISTORY_READ_BYTES, minRuns = 2 } = {}) {
  let current = '';
  try { current = await readTail(logPath, maxBytes); } catch { /* not created yet */ }
  if (parseDeployRuns(current, minRuns).length >= minRuns) return current;
  try {
    const previous = await readTail(`${logPath}.1`, maxBytes);
    return previous + '\n' + current;
  } catch {
    return current; // no rotated copy yet
  }
}
