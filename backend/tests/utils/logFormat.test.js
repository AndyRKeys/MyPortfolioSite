/**
 * Log format and secret redaction, pinned (#707 batch 2).
 *
 * Written before the pino 10 / pino-http 11 upgrade as a characterisation
 * test: it records what operators and scripts rely on in the backend's log
 * lines, so a logging library upgrade that changes any of it fails here.
 *
 * - The JSON line shape: level, time, msg, and on the pino-http request line
 *   req.id / req.method / req.url / res.statusCode / responseTime.
 *   (`scripts/infra/debug-network.sh` greps `"level":NN` and `"msg":"…"`.)
 * - Secret redaction (SECURITY.md, "Logging & Secret Redaction"): every path
 *   `utils/logger.js` redacts shows `[redacted]`, and the raw value appears
 *   nowhere, in both the app logger and the request line.
 * - `[area] message — context` prefixes survive untouched.
 * - The level comes from LOG_LEVEL (default info), and /health is logged
 *   at trace so the 10 s health poll doesn't flood info logs.
 *
 * In tests the logger writes each JSON line through console.log (#610), so
 * the lines are read from a console spy. Production writes the same JSON to
 * stdout; only the destination differs.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';

vi.mock('../../db/pool.js', () => ({
  pool: {
    query:   vi.fn().mockResolvedValue({ rows: [{ now: new Date() }], rowCount: 1 }),
    connect: vi.fn().mockResolvedValue({ query: vi.fn().mockResolvedValue({ rows: [], rowCount: 0 }), release: vi.fn() }),
  },
}));
vi.mock('../../utils/audit.js', () => ({ logAudit: vi.fn().mockResolvedValue(undefined) }));

import { logger } from '../../utils/logger.js';
import { createApp } from '../../app.js';

const SECRET = 'S3CRET-value-that-must-never-appear';
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

/** Spy on console.log; returns a function giving every raw line and the parsed JSON lines. */
function captureLogs() {
  const spy = vi.spyOn(console, 'log').mockImplementation(() => {});
  return () => {
    const raw = spy.mock.calls.map((c) => c.join(' '));
    const json = raw.flatMap((line) => {
      // The test stream turns escaped \n in stacks into real newlines (#610);
      // JSON never holds a raw newline, so turning them back is exact.
      try { return [JSON.parse(line.replaceAll('\n', '\\n'))]; } catch { return []; }
    });
    return { raw: raw.join('\n'), json };
  };
}

describe('app logger line', () => {
  it('is one JSON object with level, time and the [area] message intact', () => {
    const read = captureLogs();
    logger.info({ count: 3 }, '[area] something happened — id=42');
    const { json } = read();
    expect(json).toHaveLength(1);
    const line = json[0];
    expect(line.level).toBe(30);
    expect(typeof line.time).toBe('number');
    expect(line.msg).toBe('[area] something happened — id=42');
    expect(line.count).toBe(3);
    expect(typeof line.pid).toBe('number');
    expect(typeof line.hostname).toBe('string');
  });

  it('uses pino numeric levels for warn and error', () => {
    const read = captureLogs();
    logger.warn('[area] warn line');
    logger.error('[area] error line');
    expect(read().json.map((l) => l.level)).toEqual([40, 50]);
  });

  it('serialises err with type, message and stack', () => {
    const read = captureLogs();
    logger.error({ err: new Error('boom') }, '[area] failed');
    const [line] = read().json;
    expect(line.err.type).toBe('Error');
    expect(line.err.message).toBe('boom');
    expect(line.err.stack).toContain('Error: boom');
  });
});

describe('app logger redaction', () => {
  it('redacts every top-level secret key', () => {
    const read = captureLogs();
    logger.info({ token: SECRET, password: SECRET, refresh_token: SECRET, authorization: SECRET }, '[area] x');
    const { raw, json } = read();
    expect(json[0]).toMatchObject({
      token: '[redacted]', password: '[redacted]', refresh_token: '[redacted]', authorization: '[redacted]',
    });
    expect(raw).not.toContain(SECRET);
  });

  it('redacts secret keys one level down (*.token, *.password, *.jwt, …)', () => {
    const read = captureLogs();
    logger.info({
      body: { token: SECRET, password: SECRET, jwt: SECRET, refresh_token: SECRET, refreshToken: SECRET, keep: 'visible' },
    }, '[area] x');
    const { raw, json } = read();
    expect(json[0].body).toEqual({
      token: '[redacted]', password: '[redacted]', jwt: '[redacted]',
      refresh_token: '[redacted]', refreshToken: '[redacted]', keep: 'visible',
    });
    expect(raw).not.toContain(SECRET);
  });

  it('redacts request auth headers and response set-cookie in a logged object', () => {
    const read = captureLogs();
    logger.info({
      req: { headers: { authorization: `Bearer ${SECRET}`, cookie: `sid=${SECRET}`, host: 'example.test' } },
      res: { headers: { 'set-cookie': `sid=${SECRET}`, 'content-type': 'text/plain' } },
    }, '[area] x');
    const { raw, json } = read();
    expect(json[0].req.headers).toEqual({ authorization: '[redacted]', cookie: '[redacted]', host: 'example.test' });
    expect(json[0].res.headers).toEqual({ 'set-cookie': '[redacted]', 'content-type': 'text/plain' });
    expect(raw).not.toContain(SECRET);
  });

  it('redacts in child loggers too (req.log)', () => {
    const read = captureLogs();
    logger.child({ reqId: 'r1' }).info({ token: SECRET }, '[area] child');
    const { raw, json } = read();
    expect(json[0]).toMatchObject({ reqId: 'r1', token: '[redacted]', msg: '[area] child' });
    expect(raw).not.toContain(SECRET);
  });
});

describe('LOG_LEVEL', () => {
  async function freshLogger() {
    vi.resetModules();
    return (await import('../../utils/logger.js')).logger;
  }

  it('defaults to info', async () => {
    vi.stubEnv('LOG_LEVEL', '');
    expect((await freshLogger()).level).toBe('info');
  });

  it('follows LOG_LEVEL, dropping lines below it', async () => {
    vi.stubEnv('LOG_LEVEL', 'warn');
    const fresh = await freshLogger();
    expect(fresh.level).toBe('warn');
    const read = captureLogs();
    fresh.info('[area] hidden');
    fresh.warn('[area] shown');
    expect(read().json.map((l) => l.msg)).toEqual(['[area] shown']);
  });
});

describe('pino-http request line (createApp)', () => {
  it('logs a 404 with req.id, method, url, status and responseTime, secrets redacted', async () => {
    const app = createApp();
    const read = captureLogs();
    const res = await request(app)
      .get('/no-such-route?x=1')
      .set('Authorization', `Bearer ${SECRET}`)
      .set('Cookie', `sid=${SECRET}`);
    expect(res.status).toBe(404);

    const { raw, json } = read();
    const lines = json.filter((l) => l.msg === 'request completed');
    expect(lines).toHaveLength(1);
    const line = lines[0];
    expect(line.level).toBe(30);
    expect(typeof line.time).toBe('number');
    expect(line.req.id).toMatch(UUID_RE);
    expect(line.req.id).toBe(res.headers['x-request-id']);
    expect(line.req.method).toBe('GET');
    expect(line.req.url).toBe('/no-such-route?x=1');
    expect(line.res.statusCode).toBe(404);
    expect(typeof line.responseTime).toBe('number');
    expect(line.req.headers.authorization).toBe('[redacted]');
    expect(line.req.headers.cookie).toBe('[redacted]');
    expect(raw).not.toContain(SECRET);
  });

  it('never writes a request body to the request line', async () => {
    const app = createApp();
    const read = captureLogs();
    await request(app).post('/no-such-route').send({ email: 'body@example.com', password: SECRET });
    const { raw, json } = read();
    expect(json.filter((l) => l.msg === 'request completed')).toHaveLength(1);
    expect(raw).not.toContain(SECRET);
    expect(raw).not.toContain('body@example.com');
  });

  it('logs /health at trace, so it is absent at the default info level', async () => {
    const app = createApp();
    const read = captureLogs();
    const res = await request(app).get('/health');
    expect(res.status).toBe(200);
    expect(read().json.filter((l) => l.msg === 'request completed')).toHaveLength(0);
  });
});
