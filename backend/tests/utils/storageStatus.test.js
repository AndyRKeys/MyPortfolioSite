/**
 * Server storage (#534): disk, database, uploads folder and backups, each
 * read on its own so one failure doesn't hide the rest. Real temp folders;
 * the database query and statfs are injected.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, chmodSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

import { readStorage } from '../../utils/storageStatus.js';

const NOW = Date.parse('2026-12-25T12:00:00Z');
let root;
let uploadsDir;
let logsDir;
const dbOk = async () => ({ rows: [{ name: 'portfolio_dev', bytes: '123456789' }] });
const statfsOk = async () => ({ bsize: 4096, blocks: 1000, bavail: 250, bfree: 300 });
const read = (over = {}) => readStorage({ uploadsDir, logsDir, query: dbOk, statfs: statfsOk, now: NOW, env: { DEPLOY_ENV: 'dev' }, ...over });

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'storage-'));
  uploadsDir = join(root, 'uploads');
  logsDir = join(root, 'logs');
  mkdirSync(join(uploadsDir, 'original', '2026'), { recursive: true });
  mkdirSync(logsDir);
  writeFileSync(join(uploadsDir, 'a.jpg'), Buffer.alloc(100));
  writeFileSync(join(uploadsDir, 'original', 'b.jpg'), Buffer.alloc(200));
  writeFileSync(join(uploadsDir, 'original', '2026', 'c.mp4'), Buffer.alloc(300));
});
afterEach(() => {
  try { chmodSync(join(uploadsDir, 'locked'), 0o755); } catch { /* not made */ }
  rmSync(root, { recursive: true, force: true });
});

describe('uploads', () => {
  it('counts files and bytes in nested folders', async () => {
    expect((await read()).uploads).toEqual({ bytes: 600, files: 3, skipped: 0 });
  });

  it('does not follow a symlink to a big file outside the tree', async () => {
    writeFileSync(join(root, 'big.bin'), Buffer.alloc(50_000));
    symlinkSync(join(root, 'big.bin'), join(uploadsDir, 'link.bin'));
    symlinkSync(root, join(uploadsDir, 'loop'));
    expect((await read()).uploads).toEqual({ bytes: 600, files: 3, skipped: 0 });
  });

  it.skipIf(process.getuid?.() === 0)('an unreadable folder is skipped and counted, the walk still returns', async () => {
    mkdirSync(join(uploadsDir, 'locked'));
    writeFileSync(join(uploadsDir, 'locked', 'x.jpg'), Buffer.alloc(999));
    chmodSync(join(uploadsDir, 'locked'), 0o000);
    const res = await read();
    expect(res.uploads).toEqual({ bytes: 600, files: 3, skipped: 1 });
    expect(res.errors).toEqual([]);
  });

  it('missing uploads folder → null and listed in errors', async () => {
    rmSync(uploadsDir, { recursive: true });
    const res = await read({ statfs: statfsOk });
    expect(res.uploads).toBeNull();
    expect(res.errors).toContain('uploads');
  });
});

describe('disk', () => {
  it('total, used, free and df-style used percent (used / (used + available), rounded up)', async () => {
    expect((await read()).disk).toEqual({ totalBytes: 4_096_000, usedBytes: 2_867_200, freeBytes: 1_024_000, usedPercent: 74 });
  });

  it('statfs failure → null, errors ["disk"], other parts still there', async () => {
    const res = await read({ statfs: async () => { throw new Error('ENOSYS'); } });
    expect(res.disk).toBeNull();
    expect(res.errors).toEqual(['disk']);
    expect(res.uploads.files).toBe(3);
    expect(res.database.bytes).toBe(123456789);
  });
});

describe('database', () => {
  it('name and size, size parsed from the bigint string', async () => {
    expect((await read()).database).toEqual({ name: 'portfolio_dev', bytes: 123456789 });
  });

  it('query rejects → null and listed in errors', async () => {
    const res = await read({ query: async () => { throw new Error('ECONNREFUSED'); } });
    expect(res.database).toBeNull();
    expect(res.errors).toContain('database');
  });

  it('runs the size query for the current database', async () => {
    const seen = [];
    await read({ query: async (sql) => { seen.push(sql); return dbOk(); } });
    expect(seen[0]).toMatch(/pg_database_size\(current_database\(\)\)/);
  });
});

describe('backups (from the prod backup status file)', () => {
  it('sizes, count, latest time and age', async () => {
    writeFileSync(join(logsDir, 'backup-status.json'), JSON.stringify({
      version: 1, job: 'backup', finished_at: '2026-12-25T02:00:00Z', result: 'ok', failed_parts: '', exit_code: 0,
      db_bytes: 1, uploads_bytes: 2, uploads_files: 3, backup_dir_bytes: 9000, backup_files: 6, disk_free_bytes: 555,
    }));
    expect((await read()).backups).toEqual({ bytes: 9000, files: 6, latestAt: '2026-12-25T02:00:00Z', lastRunAt: '2026-12-25T02:00:00Z', lastRunFailed: false, diskFreeBytes: 555, ageSeconds: 36000 });
  });

  it('a failed last run is not called the latest backup', async () => {
    writeFileSync(join(logsDir, 'backup-status.json'), JSON.stringify({
      version: 1, job: 'backup', finished_at: '2026-12-25T02:00:00Z', result: 'failed', failed_parts: 'db', exit_code: 1,
      db_bytes: null, uploads_bytes: 2, uploads_files: 3, backup_dir_bytes: 9000, backup_files: 6, disk_free_bytes: 555,
    }));
    expect((await read()).backups).toMatchObject({ latestAt: null, lastRunAt: '2026-12-25T02:00:00Z', lastRunFailed: true, bytes: 9000 });
  });

  it('missing file → null, not an error (prod-only data)', async () => {
    const res = await read();
    expect(res.backups).toBeNull();
    expect(res.errors).toEqual([]);
  });
});

describe('envelope', () => {
  it('env and generatedAt', async () => {
    const res = await read();
    expect(res.env).toBe('dev');
    expect(res.generatedAt).toBe(new Date(NOW).toISOString());
  });
});
