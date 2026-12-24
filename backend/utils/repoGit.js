import fs from 'fs/promises';
import path from 'path';
import { spawnPromise } from './shell.js';
import { logger } from './logger.js';

// ── Git as the repo owner (#627)
// The backend container runs as root and has the host repo bind-mounted at
// /repo. A `git fetch` run as root writes refs, reflogs and objects into .git
// owned by root, and the host's deploy scripts (running as the host user) then
// fail with "Permission denied" on their next fetch. Every git command the
// backend runs therefore runs as whoever owns the repo folder — the host user —
// so nothing it writes can end up owned by anyone else.

// Branch names that may reach git and the deploy scripts. Same rule as the
// daemon's re-check in deploy-daemon.sh: letters, digits, . _ / - only, no
// "..", and no leading "-" (would be read as an option).
const BRANCH_RE = /^[A-Za-z0-9._/-]+$/;

export function isSafeBranchName(name) {
  return typeof name === 'string'
    && name.length > 0
    && name.length <= 200
    && BRANCH_RE.test(name)
    && !name.includes('..')
    && !name.startsWith('-');
}

// { uid, gid } of the repo folder, or null if it can't be read.
export async function repoOwner(repoDir) {
  try {
    const st = await fs.stat(repoDir);
    if (!Number.isInteger(st.uid) || !Number.isInteger(st.gid)) return null;
    return { uid: st.uid, gid: st.gid };
  } catch {
    return null;
  }
}

// spawn options for running git in repoDir as the repo owner. Only switches
// identity when it can and needs to: the process is root and the repo belongs
// to someone else. On Docker Desktop (repo appears root-owned) or a non-root
// process the options are just { cwd }.
// The environment is minimal on purpose: the owner can't read root's HOME
// (git treats an unreadable ~/.gitconfig as fatal), and git has no need for
// the backend's secrets.
export async function gitSpawnOptions(repoDir) {
  const base = { cwd: repoDir };
  if (typeof process.getuid !== 'function' || process.getuid() !== 0) return base;
  const owner = await repoOwner(repoDir);
  if (!owner || owner.uid === 0) return base;
  return {
    ...base,
    uid: owner.uid,
    gid: owner.gid,
    env: {
      PATH:                process.env.PATH || '/usr/local/bin:/usr/bin:/bin',
      HOME:                '/tmp',
      GIT_TERMINAL_PROMPT: '0',
    },
  };
}

// Run git in repoDir as the repo owner; resolves with its output.
export async function runRepoGit(repoDir, args) {
  return spawnPromise('git', args, await gitSpawnOptions(repoDir));
}

// Paths under <repo>/.git NOT owned by uid (e.g. left by an old root fetch).
// Runs as the current user (root in the container) so it can see everything.
export async function findForeignGitFiles(repoDir, uid) {
  const out = await spawnPromise('find', [path.join(repoDir, '.git'), '!', '-uid', String(uid)]);
  return out.split('\n').map(l => l.trim()).filter(Boolean);
}

// Host path of the repo, for fix-it messages: inside the container it is /repo.
export function hostRepoHint(deployEnv) {
  return deployEnv === 'prod' ? '~/MyPortfolioSite' : '~/MyPortfolioSite-dev';
}

// Message naming the exact fix when .git holds files owned by someone else.
export function foreignFilesMessage({ count, sample, uid, gid, deployEnv }) {
  return `[deploy-git] ${count} file(s) in .git are not owned by the repo owner (uid ${uid}) — ` +
    `git would fail with "Permission denied". First: ${sample.join(', ')}. ` +
    `Fix on the server: sudo chown -R ${uid}:${gid} ${hostRepoHint(deployEnv)}/.git`;
}

// Returns null when .git is clean (or the check doesn't apply), else the
// fix-it message. Logs either way so a failed Fetch is diagnosable from logs.
export async function checkGitOwnership(repoDir, deployEnv) {
  const opts = await gitSpawnOptions(repoDir);
  if (opts.uid === undefined) return null;
  let foreign;
  try {
    foreign = await findForeignGitFiles(repoDir, opts.uid);
  } catch (err) {
    logger.warn({ err: err.message }, '[deploy-git] ownership check could not run — continuing');
    return null;
  }
  if (!foreign.length) {
    logger.info({ uid: opts.uid }, '[deploy-git] ownership check ok — all of .git owned by repo owner');
    return null;
  }
  const message = foreignFilesMessage({
    count: foreign.length, sample: foreign.slice(0, 3), uid: opts.uid, gid: opts.gid, deployEnv,
  });
  logger.warn({ count: foreign.length, uid: opts.uid }, message);
  return message;
}
