#!/usr/bin/env node
/**
 * Shim for running Playwright tests from the deploy pipeline.
 *
 * The pipeline calls: npm run <script> -- $NGINX_URL
 * (matching the legacy Puppeteer convention of passing the base URL as a
 * positional arg). Playwright does not accept a URL as a positional arg —
 * it treats unrecognised positionals as test-file filters, matching nothing.
 *
 * This shim detects a trailing http(s) URL, captures it as NGINX_URL (which
 * playwright.config.js already reads), strips it from the arg list, then
 * delegates to `playwright test` with the remaining args intact.
 *
 * Browsers (#535): when the args name no --project, one is added per name in
 * E2E_BROWSERS (default chromium) — see e2e-browsers.js. A bad list exits 2.
 */

import { execFileSync } from 'child_process';
import { projectArgs } from './e2e-browsers.js';

const args = process.argv.slice(2); // strip node + this script
const lastArg = args.at(-1) ?? '';

if (/^https?:\/\//.test(lastArg)) {
  // Propagate the URL so playwright.config.js baseURL resolves correctly
  process.env.NGINX_URL = lastArg;
  args.pop();
}

let finalArgs;
try {
  finalArgs = projectArgs(args, process.env.E2E_BROWSERS);
} catch (err) {
  console.error(err.message);
  process.exit(2);
}

const browsers = finalArgs.filter((a) => a.startsWith('--project=')).map((a) => a.slice('--project='.length));
console.log(`[run-e2e] browsers=${browsers.join(',') || 'config-default'} args=${finalArgs.length}`);

execFileSync('npx', ['playwright', 'test', ...finalArgs], {
  stdio: 'inherit',
  env: process.env,
});
