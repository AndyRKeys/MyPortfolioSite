// Characterisation test for dotenv (#707 batch 3). Written and passing on
// dotenv 16.6.1 before the upgrade, so the upgrade can't quietly change:
//   - how a .env file is parsed (quotes, comments, newlines, `=` in values)
//   - that settings already in the environment win over the file
//   - that a missing file is not an error that stops anything
//   - that loading prints nothing (dotenv 17+ logs "injected env (N)" by
//     default; the backend's logs go through pino only, and scripts such as
//     send-deploy-push.js run inside the deploy, whose output is captured)
//
// In the containers there is no .env in /app (compose passes the settings as
// environment variables), so the load finds no file. Both cases are tested.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import dotenv from 'dotenv';

const require = createRequire(import.meta.url);
const backendDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const poolUrl = pathToFileURL(path.join(backendDir, 'db/pool.js')).href;
const dotenvConfigUrl = pathToFileURL(require.resolve('dotenv/config')).href;

// ── Parsing
const SAMPLE = [
  '# a comment line',
  'PLAIN=value',
  'SPACED = spaced value  ',
  'INLINE=abc # trailing comment',
  'HASH_QUOTED="abc # not a comment"',
  "SINGLE='single $NOT_EXPANDED'",
  'DOUBLE="line1\\nline2"',
  "SINGLE_NL='line1\\nline2'",
  'BACKTICK=`it\'s "both"`',
  'EQUALS=a=b=c',
  'BASE64=BPx-y_z0==',
  'EMPTY=',
  'EMPTY_QUOTED=""',
  'export EXPORTED=yes',
  'CRON="59 23 * * *"',
  'URL=https://andykeys.me/path?x=1&y=2',
  'TILDE=~/backups/dev       # ~ is not expanded',
  'MULTI="first',
  'second"',
  'DOLLAR=pa$$word',
  'JSON={"a":1}',
  'CRLF=windows\r',
  '',
].join('\n');

describe('dotenv parse', () => {
  it('parses the value shapes our .env templates use, unchanged', () => {
    expect(dotenv.parse(SAMPLE)).toEqual({
      PLAIN: 'value',
      SPACED: 'spaced value',
      INLINE: 'abc',
      HASH_QUOTED: 'abc # not a comment',
      SINGLE: 'single $NOT_EXPANDED',
      DOUBLE: 'line1\nline2',
      SINGLE_NL: 'line1\\nline2',
      BACKTICK: 'it\'s "both"',
      EQUALS: 'a=b=c',
      BASE64: 'BPx-y_z0==',
      EMPTY: '',
      EMPTY_QUOTED: '',
      EXPORTED: 'yes',
      CRON: '59 23 * * *',
      URL: 'https://andykeys.me/path?x=1&y=2',
      TILDE: '~/backups/dev',
      MULTI: 'first\nsecond',
      DOLLAR: 'pa$$word',
      JSON: '{"a":1}',
      CRLF: 'windows',
    });
  });
});

// ── config()
describe('dotenv config', () => {
  let dir;
  beforeAll(() => { dir = mkdtempSync(path.join(tmpdir(), 'dotenv-char-')); });
  afterAll(() => { rmSync(dir, { recursive: true, force: true }); });

  it('fills unset keys and never overwrites one already set', () => {
    const file = path.join(dir, 'a.env');
    writeFileSync(file, 'NEW_KEY=from-file\nSET_KEY=from-file\n');
    const target = { SET_KEY: 'from-env' };
    const result = dotenv.config({ path: file, processEnv: target, quiet: true });
    expect(result.error).toBeUndefined();
    expect(result.parsed).toEqual({ NEW_KEY: 'from-file', SET_KEY: 'from-file' });
    expect(target).toEqual({ NEW_KEY: 'from-file', SET_KEY: 'from-env' });
  });

  it('returns an ENOENT error for a missing file instead of throwing, and sets nothing', () => {
    const target = {};
    const result = dotenv.config({ path: path.join(dir, 'missing.env'), processEnv: target, quiet: true });
    expect(result.error?.code).toBe('ENOENT');
    expect(target).toEqual({});
  });
});

// ── Loading prints nothing
// Runs a child node in an empty temp folder (its own cwd, so its own .env or
// none) with no DOTENV_* settings, and captures everything it prints.
function runChild(code, cwd) {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([k]) => !k.startsWith('DOTENV_')),
  );
  const out = spawnSync(process.execPath, ['--input-type=module', '-e', code], {
    cwd, env, encoding: 'utf8', timeout: 20000,
  });
  return { status: out.status, stdout: out.stdout, stderr: out.stderr };
}

describe('loading .env is silent', () => {
  let emptyDir;
  let withEnvDir;
  beforeAll(() => {
    emptyDir = mkdtempSync(path.join(tmpdir(), 'dotenv-none-'));
    withEnvDir = mkdtempSync(path.join(tmpdir(), 'dotenv-file-'));
    writeFileSync(path.join(withEnvDir, '.env'), 'ENV_CHAR_PROBE=loaded\n');
  });
  afterAll(() => {
    rmSync(emptyDir, { recursive: true, force: true });
    rmSync(withEnvDir, { recursive: true, force: true });
  });

  // server.js's first line
  it("import 'dotenv/config' with no .env prints nothing", () => {
    const r = runChild(`await import(${JSON.stringify(dotenvConfigUrl)});`, emptyDir);
    expect(r).toEqual({ status: 0, stdout: '', stderr: '' });
  });

  it("import 'dotenv/config' loads a .env and prints nothing", () => {
    const r = runChild(
      `await import(${JSON.stringify(dotenvConfigUrl)}); process.stdout.write(process.env.ENV_CHAR_PROBE ?? 'unset');`,
      withEnvDir,
    );
    expect(r).toEqual({ status: 0, stdout: 'loaded', stderr: '' });
  });

  // db/pool.js is imported by the server and by every backend script
  // (send-deploy-push.js, seed-dev.js, reprocess-stuck-media.js, …)
  it('importing db/pool.js with no .env prints nothing', () => {
    const r = runChild(`const { pool } = await import(${JSON.stringify(poolUrl)}); await pool.end();`, emptyDir);
    expect(r).toEqual({ status: 0, stdout: '', stderr: '' });
  });

  it('importing db/pool.js loads a .env and prints nothing', () => {
    const r = runChild(
      `const { pool } = await import(${JSON.stringify(poolUrl)}); await pool.end(); process.stdout.write(process.env.ENV_CHAR_PROBE ?? 'unset');`,
      withEnvDir,
    );
    expect(r).toEqual({ status: 0, stdout: 'loaded', stderr: '' });
  });
});
