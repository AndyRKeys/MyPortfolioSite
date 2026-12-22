/**
 * repoGit.js (#627): branch-name safety and running git as the repo owner.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import fs from 'fs/promises';
import { isSafeBranchName, gitSpawnOptions, foreignFilesMessage } from '../../utils/repoGit.js';

afterEach(() => vi.restoreAllMocks());

describe('isSafeBranchName', () => {
  it.each(['dev', 'main', 'feature/issue-627-deploy-dashboard-branch', 'fix/a_b.c', 'release/1.2.3'])(
    'accepts %s', (name) => expect(isSafeBranchName(name)).toBe(true));

  it.each(['', '..', 'a..b', '../x', '-x', '--env', 'a b', 'a;b', '$(id)', '`id`', 'a\nb', 'a|b', 'a&b', "a'b", 'x'.repeat(201), null, undefined, 42, ['dev']])(
    'refuses %j', (name) => expect(isSafeBranchName(name)).toBe(false));
});

describe('gitSpawnOptions', () => {
  it('switches to the owner of the repo folder, with a minimal env, when running as root', async () => {
    vi.spyOn(process, 'getuid').mockReturnValue(0);
    vi.spyOn(fs, 'stat').mockResolvedValue({ uid: 1000, gid: 1001 });
    const opts = await gitSpawnOptions('/repo');
    expect(opts).toMatchObject({ cwd: '/repo', uid: 1000, gid: 1001 });
    expect(opts.env).toEqual(expect.objectContaining({ HOME: '/tmp', GIT_TERMINAL_PROMPT: '0' }));
    expect(Object.keys(opts.env).sort()).toEqual(['GIT_TERMINAL_PROMPT', 'HOME', 'PATH']);
  });

  it('stays root when the repo folder is root-owned (e.g. Docker Desktop mounts)', async () => {
    vi.spyOn(process, 'getuid').mockReturnValue(0);
    vi.spyOn(fs, 'stat').mockResolvedValue({ uid: 0, gid: 0 });
    expect(await gitSpawnOptions('/repo')).toEqual({ cwd: '/repo' });
  });

  it('returns only cwd when not running as root', async () => {
    vi.spyOn(process, 'getuid').mockReturnValue(1000);
    expect(await gitSpawnOptions('/anywhere')).toEqual({ cwd: '/anywhere' });
  });

  it('returns only cwd when the repo folder cannot be read', async () => {
    vi.spyOn(process, 'getuid').mockReturnValue(0);
    expect(await gitSpawnOptions('/definitely/not/here')).toEqual({ cwd: '/definitely/not/here' });
  });
});

describe('foreignFilesMessage', () => {
  it('names the count, a sample and the exact chown fix for each env', () => {
    const dev = foreignFilesMessage({ count: 79, sample: ['/repo/.git/a'], uid: 1000, gid: 1000, deployEnv: 'dev' });
    expect(dev).toContain('79 file(s)');
    expect(dev).toContain('sudo chown -R 1000:1000 ~/MyPortfolioSite-dev/.git');
    const prod = foreignFilesMessage({ count: 1, sample: ['/repo/.git/b'], uid: 1000, gid: 1000, deployEnv: 'prod' });
    expect(prod).toContain('sudo chown -R 1000:1000 ~/MyPortfolioSite/.git');
  });
});
