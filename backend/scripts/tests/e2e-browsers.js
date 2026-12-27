/**
 * Which Playwright projects (browsers) a run uses (#535).
 *
 * The deploy passes E2E_BROWSERS (a comma list, e.g. "chromium,firefox") to
 * the browser steps whose browsers the owner ticks per deploy. An npm script
 * that names its own --project (the public steps, always both browsers)
 * keeps them. Names come from a fixed list: E2E_BROWSERS reaches the
 * Playwright command line, so anything unknown is refused, never passed on.
 */

// ── Known browsers (keep in step with playwright.config.js projects)
export const E2E_BROWSER_NAMES = ['chromium', 'firefox'];
const DEFAULT_BROWSERS = 'chromium';

// ── Parse E2E_BROWSERS into a checked list
function parseBrowsers(envValue) {
  const raw = envValue === undefined ? DEFAULT_BROWSERS : envValue;
  const names = raw.split(',').map((s) => s.trim());
  if (names.every((n) => n === '')) {
    throw new Error(`[run-e2e] E2E_BROWSERS is empty — expected one or more of ${E2E_BROWSER_NAMES.join(',')}`);
  }
  const seen = new Set();
  for (const name of names) {
    if (!E2E_BROWSER_NAMES.includes(name)) {
      throw new Error(`[run-e2e] unknown browser ${JSON.stringify(name)} in E2E_BROWSERS — expected one or more of ${E2E_BROWSER_NAMES.join(',')}`);
    }
    if (seen.has(name)) {
      throw new Error(`[run-e2e] browser ${JSON.stringify(name)} listed twice in E2E_BROWSERS`);
    }
    seen.add(name);
  }
  return names;
}

// ── Add --project per browser unless the args already name one
export function projectArgs(args, envValue) {
  if (args.some((a) => a === '--project' || a.startsWith('--project='))) return [...args];
  return [...args, ...parseBrowsers(envValue).map((name) => `--project=${name}`)];
}
