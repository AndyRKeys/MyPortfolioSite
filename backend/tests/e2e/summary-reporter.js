/**
 * One machine-readable summary line per deploy step (#535).
 *
 *   [<prefix>] status=OK|FAIL tests=N passed=N failed=N skipped=N browsers=a,b [<metric>=N …] [errors=N]
 *
 * Printed from the reporter, not a spec's afterAll: Playwright restarts the
 * worker after a failed test, so an afterAll counter prints a partial line per
 * worker. Here the counts cover every browser and every worker of the run.
 *
 * - Only spec files named in the `suites` option (file name → prefix) count.
 * - A planned test that never reported (crash, kill) counts as failed.
 * - An error outside any test fails every line (errors=N).
 * - A test adds a metric with testInfo.annotations.push({ type, description: '<number>' });
 *   the line sums each type (e.g. pages=9 violations=0).
 */
import path from 'path';

const FAILED = new Set(['failed', 'timedOut', 'interrupted']);

export default class SummaryReporter {
  constructor({ suites = {} } = {}) {
    this.suites = suites;
    this.stats = new Map(); // prefix → counts
    this.errors = 0;
  }

  // ── Which step a test belongs to (undefined: not ours)
  prefixFor(test) {
    return this.suites[path.basename(test.location.file)];
  }

  statsFor(prefix) {
    if (!this.stats.has(prefix)) {
      this.stats.set(prefix, { planned: 0, passed: 0, failed: 0, skipped: 0, browsers: new Set(), metrics: new Map() });
    }
    return this.stats.get(prefix);
  }

  onBegin(_config, rootSuite) {
    for (const test of rootSuite.allTests()) {
      const prefix = this.prefixFor(test);
      if (!prefix) continue;
      const s = this.statsFor(prefix);
      s.planned++;
      const project = test.parent?.project?.();
      if (project?.name) s.browsers.add(project.name);
    }
  }

  onTestEnd(test, result) {
    const prefix = this.prefixFor(test);
    if (!prefix) return;
    const s = this.statsFor(prefix);
    if (result.status === 'passed') s.passed++;
    else if (result.status === 'skipped') s.skipped++;
    else if (FAILED.has(result.status)) s.failed++;
    for (const { type, description } of result.annotations ?? []) {
      const n = Number(description);
      if (description === undefined || description === '' || !Number.isFinite(n)) continue;
      s.metrics.set(type, (s.metrics.get(type) ?? 0) + n);
    }
  }

  onError() {
    this.errors++;
  }

  onEnd() {
    for (const [prefix, s] of this.stats) {
      const ran = s.passed + s.failed + s.skipped;
      const failed = s.failed + Math.max(0, s.planned - ran);
      const status = failed === 0 && this.errors === 0 ? 'OK' : 'FAIL';
      const order = ['chromium', 'firefox', 'webkit'];
      const browsers = [...s.browsers].sort((a, b) => order.indexOf(a) - order.indexOf(b)).join(',');
      const parts = [`[${prefix}] status=${status}`, `tests=${s.planned}`, `passed=${s.passed}`,
        `failed=${failed}`, `skipped=${s.skipped}`, `browsers=${browsers}`];
      for (const [type, n] of s.metrics) parts.push(`${type}=${n}`);
      if (this.errors) parts.push(`errors=${this.errors}`);
      console.log(parts.join(' '));
    }
  }

  printsToStdio() {
    return false;
  }
}
