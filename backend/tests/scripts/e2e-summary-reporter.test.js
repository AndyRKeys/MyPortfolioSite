/**
 * The shared Playwright summary reporter (#535): one machine-readable line
 * per deploy step, counted across browsers and worker restarts.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import SummaryReporter from '../../tests/e2e/summary-reporter.js';

const SUITES = { 'a.spec.js': 'suite-a', 'b.spec.js': 'suite-b' };

function fakeTest(file, project, title = 't') {
  return { title, location: { file: `/x/tests/e2e/${file}` }, parent: { project: () => ({ name: project }) } };
}
function fakeRoot(tests) {
  return { allTests: () => tests };
}
function run(reporter, planned, results, { endStatus = 'passed', errors = 0 } = {}) {
  reporter.onBegin({}, fakeRoot(planned));
  for (const [t, status, annotations = []] of results) reporter.onTestEnd(t, { status, annotations });
  for (let i = 0; i < errors; i++) reporter.onError({ message: 'boom' });
  const lines = [];
  const spy = vi.spyOn(console, 'log').mockImplementation((l) => lines.push(l));
  reporter.onEnd({ status: endStatus });
  spy.mockRestore();
  return lines;
}

afterEach(() => vi.restoreAllMocks());

describe('SummaryReporter', () => {
  it('prints one OK line per mapped suite with counts and browsers', () => {
    const c1 = fakeTest('a.spec.js', 'chromium');
    const f1 = fakeTest('a.spec.js', 'firefox');
    const s1 = fakeTest('a.spec.js', 'firefox', 'skip');
    const lines = run(new SummaryReporter({ suites: SUITES }), [c1, f1, s1], [
      [c1, 'passed'], [f1, 'passed'], [s1, 'skipped'],
    ]);
    expect(lines).toEqual(['[suite-a] status=OK tests=3 passed=2 failed=0 skipped=1 browsers=chromium,firefox']);
  });

  it('counts failed and timed-out tests and marks the line FAIL', () => {
    const t1 = fakeTest('a.spec.js', 'chromium', 'one');
    const t2 = fakeTest('a.spec.js', 'chromium', 'two');
    const t3 = fakeTest('a.spec.js', 'chromium', 'three');
    const lines = run(new SummaryReporter({ suites: SUITES }), [t1, t2, t3], [
      [t1, 'failed'], [t2, 'timedOut'], [t3, 'passed'],
    ], { endStatus: 'failed' });
    expect(lines).toEqual(['[suite-a] status=FAIL tests=3 passed=1 failed=2 skipped=0 browsers=chromium']);
  });

  it('counts planned tests that never ran as failed (crash, kill)', () => {
    const t1 = fakeTest('a.spec.js', 'chromium', 'one');
    const t2 = fakeTest('a.spec.js', 'chromium', 'two');
    const lines = run(new SummaryReporter({ suites: SUITES }), [t1, t2], [[t1, 'passed']], { endStatus: 'interrupted' });
    expect(lines).toEqual(['[suite-a] status=FAIL tests=2 passed=1 failed=1 skipped=0 browsers=chromium']);
  });

  it('fails every line on an error outside a test', () => {
    const t1 = fakeTest('a.spec.js', 'chromium');
    const lines = run(new SummaryReporter({ suites: SUITES }), [t1], [[t1, 'passed']], { endStatus: 'failed', errors: 1 });
    expect(lines).toEqual(['[suite-a] status=FAIL tests=1 passed=1 failed=0 skipped=0 browsers=chromium errors=1']);
  });

  it('sums numeric annotations as extra keys in first-seen order', () => {
    const p1 = fakeTest('b.spec.js', 'chromium', 'p1');
    const p2 = fakeTest('b.spec.js', 'chromium', 'p2');
    const lines = run(new SummaryReporter({ suites: SUITES }), [p1, p2], [
      [p1, 'passed', [{ type: 'pages', description: '1' }, { type: 'violations', description: '0' }]],
      [p2, 'failed', [{ type: 'pages', description: '1' }, { type: 'violations', description: '2' }]],
    ], { endStatus: 'failed' });
    expect(lines).toEqual(['[suite-b] status=FAIL tests=2 passed=1 failed=1 skipped=0 browsers=chromium pages=2 violations=2']);
  });

  it('ignores spec files it has no prefix for, and prints nothing for suites that did not run', () => {
    const other = fakeTest('other.spec.js', 'chromium');
    expect(run(new SummaryReporter({ suites: SUITES }), [other], [[other, 'failed']])).toEqual([]);
  });
});
