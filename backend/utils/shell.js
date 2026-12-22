import { spawn } from 'child_process';

// Only the options callers may set: working dir, and the identity/environment
// used by repoGit.js to run git as the repo's owner (#627). Undefined keys are
// dropped so spawn keeps its defaults (inherit uid/gid/env).
function spawnOptions({ cwd, uid, gid, env } = {}) {
  const opts = { cwd, shell: false };
  if (uid !== undefined) opts.uid = uid;
  if (gid !== undefined) opts.gid = gid;
  if (env !== undefined) opts.env = env;
  return opts;
}

// Spawns cmd with array args (shell: false always — no user input ever interpolated).
// Yields stdout+stderr lines as an async iterable so callers can stream to SSE.
export async function* spawnStream(cmd, args, options = {}) {
  const proc = spawn(cmd, args, spawnOptions(options));

  const pending = [];
  let notify = null;
  let closed = false;
  let error = null;

  const push = (line) => {
    if (notify) { const r = notify; notify = null; r(line); }
    else pending.push(line);
  };

  const onData  = (chunk) => chunk.toString().split('\n').filter(Boolean).forEach(push);
  const onClose = ()      => { closed = true; if (notify) { const r = notify; notify = null; r(null); } };
  const onError = (err)   => { error = err; closed = true; if (notify) { const r = notify; notify = null; r(null); } };

  proc.stdout.on('data', onData);
  proc.stderr.on('data', onData);
  proc.on('close', onClose);
  proc.on('error', onError);

  while (true) {
    if (error) throw error;
    if (pending.length) { yield pending.shift(); continue; }
    if (closed) break;
    const line = await new Promise(r => { notify = r; });
    if (line === null) break;
    yield line;
  }
}

// Resolves with combined stdout+stderr, rejects on non-zero exit.
export function spawnPromise(cmd, args, options = {}) {
  return new Promise((resolve, reject) => {
    const proc = spawn(cmd, args, spawnOptions(options));
    const out  = [];
    proc.stdout.on('data', d => out.push(d.toString()));
    proc.stderr.on('data', d => out.push(d.toString()));
    proc.on('close', code => {
      const text = out.join('');
      if (code === 0) resolve(text);
      else reject(new Error(text || `exit code ${code}`));
    });
    proc.on('error', (err) => {
      reject(Object.assign(new Error(`Failed to spawn ${cmd}: ${err.message}`), { code: err.code }));
    });
  });
}
