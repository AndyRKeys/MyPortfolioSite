import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, writeFileSync, readFileSync, readdirSync, rmSync, utimesSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

import { queueDir, readStatus, writeTrigger, readResult } from '../../utils/aiLabQueue.js';

const ID = '11111111-2222-4333-8444-555555555555';
let dir;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'ai-lab-q-'));
  process.env.AI_LAB_QUEUE_DIR = dir;
});
afterEach(() => {
  delete process.env.AI_LAB_QUEUE_DIR;
  rmSync(dir, { recursive: true, force: true });
});

describe('queueDir', () => {
  it('reads the env var at call time and defaults to /ai-lab-queue', () => {
    expect(queueDir()).toBe(dir);
    delete process.env.AI_LAB_QUEUE_DIR;
    expect(queueDir()).toBe('/ai-lab-queue');
  });
});

describe('readStatus', () => {
  const put = (obj) => writeFileSync(join(dir, 'status.json'), JSON.stringify(obj));

  it('is fresh within 60 s and stale beyond, using the injected clock', async () => {
    put({ mode: 'terminal', recent: [] });
    const now = Date.now();
    expect((await readStatus({ now })).online).toBe(true);
    expect((await readStatus({ now: now + 61_000 })).reason).toBe('stale');
    expect((await readStatus({ now: now - 61_000 })).reason).toBe('stale');
  });

  it('keeps only known fields and falls back on bad types', async () => {
    put({ mode: 'weird', session: 'x', remote_control: 'yes', recent: [{ id: ID, title: 5, extra: 1, open: 'true' }] });
    const { status } = await readStatus();
    expect(status.mode).toBeNull();
    expect(status.session).toEqual({ name: 'claude', running: false, windows: [], window_list: [] });
    expect(status.remote_control).toBe(false);
    expect(status.recent).toEqual([{ id: ID, title: '', folder: '', branch: '', updated_at: '', open: false }]);
  });

  it('keeps window ids and names, dropping entries with a bad id', async () => {
    put({ session: { name: 'claude', running: true, windows: ['a', 'b'], window_list: [
      { id: '@0', name: 'a', extra: 1 }, { id: '@1' }, { id: '1', name: 'bad' }, { id: '@1;rm', name: 'x' }, 'str', null,
    ] } });
    const { status } = await readStatus();
    expect(status.session.window_list).toEqual([{ id: '@0', name: 'a' }, { id: '@1', name: '' }]);
  });

  it('keeps a window\'s session_id only when it is a valid id (#723)', async () => {
    put({ session: { running: true, window_list: [
      { id: '@0', name: 'main' }, { id: '@1', name: 'n-1227-101552', session_id: ID }, { id: '@2', name: 'x', session_id: '<b>' },
    ] } });
    expect((await readStatus()).status.session.window_list).toEqual([
      { id: '@0', name: 'main' }, { id: '@1', name: 'n-1227-101552', session_id: ID }, { id: '@2', name: 'x' },
    ]);
  });

  it('keeps allow_envs names, drops bad ones, and is null from a daemon that does not send it', async () => {
    put({ allow_envs: ['prod', 'dev', 5, 'Bad Name', ''] });
    expect((await readStatus()).status.allow_envs).toEqual(['prod', 'dev']);
    put({});
    expect((await readStatus()).status.allow_envs).toBeNull();
  });

  it('is invalid for a JSON array', async () => {
    put([]);
    expect((await readStatus()).reason).toBe('invalid');
  });

  it('uses the file mtime for age', async () => {
    put({ recent: [] });
    const t = (Date.now() - 30_000) / 1000;
    utimesSync(join(dir, 'status.json'), t, t);
    const r = await readStatus();
    expect(r.online).toBe(true);
    expect(r.ageSeconds).toBeGreaterThanOrEqual(29);
  });
});

describe('writeTrigger', () => {
  it('writes <ms>-<action>.json with the trigger shape and leaves no temp file', async () => {
    const { run_id, file } = await writeTrigger('resume', { env: 'dev', session_id: ID });
    expect(file).toMatch(/^\d+-resume-[0-9a-f-]{36}\.json$/);
    expect(readdirSync(dir)).toEqual([file]);
    expect(JSON.parse(readFileSync(join(dir, file), 'utf8'))).toEqual({
      action: 'resume', run_id, requested_at: expect.any(String), env: 'dev', session_id: ID,
    });
  });

  it('gives two triggers in the same millisecond different names, so neither replaces the other', async () => {
    const spy = vi.spyOn(Date, 'now').mockReturnValue(1767225600000);
    try {
      const a = await writeTrigger('wake', { env: 'prod' });
      const b = await writeTrigger('wake', { env: 'prod' });
      expect(a.file).not.toBe(b.file);
      expect(readdirSync(dir).sort()).toEqual([a.file, b.file].sort());
    } finally {
      spy.mockRestore();
    }
  });

  it('omits session_id for wake and defaults env to unknown', async () => {
    const { file } = await writeTrigger('wake');
    const body = JSON.parse(readFileSync(join(dir, file), 'utf8'));
    expect(body.env).toBe('unknown');
    expect(body).not.toHaveProperty('session_id');
  });

  it('throws and leaves nothing when the folder is missing', async () => {
    process.env.AI_LAB_QUEUE_DIR = join(dir, 'nope');
    await expect(writeTrigger('wake')).rejects.toThrow();
  });
});

describe('readResult', () => {
  it('returns null for a bad id, a missing file or broken JSON', async () => {
    expect(await readResult('../etc/passwd')).toBeNull();
    expect(await readResult('abcdefgh-1234')).toBeNull();
    const { mkdirSync } = await import('fs');
    mkdirSync(join(dir, 'results'));
    writeFileSync(join(dir, 'results', 'abcdefgh-1234.json'), '{half');
    expect(await readResult('abcdefgh-1234')).toBeNull();
  });
});
