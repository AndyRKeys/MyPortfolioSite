/**
 * Workspace tag and summary routes: login, validation and unknown ids (#548).
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import request from 'supertest';
import jwt from 'jsonwebtoken';
import { createApp } from '../../app.js';

const mockQuery = vi.hoisted(() => vi.fn());
vi.mock('../../db/pool.js', () => ({
  pool: { query: mockQuery, connect: vi.fn(async () => ({ query: mockQuery, release: vi.fn() })) },
}));

const app = createApp();
const ID = '11111111-2222-4333-8444-555555555555';
const token = jwt.sign({ userId: 'test-user' }, process.env.JWT_SECRET, { expiresIn: '1h' });
const call = (method, path) => request(app)[method](path).set('Authorization', `Bearer ${token}`);

beforeEach(() => { mockQuery.mockReset().mockResolvedValue({ rows: [] }); });

it.each([
  ['get', '/workspace/summary'],
  ['get', '/workspace/tags'],
  ['patch', `/workspace/tags/${ID}`],
  ['delete', `/workspace/tags/${ID}`],
])('%s %s returns 401 without a token', async (method, path) => {
  expect((await request(app)[method](path)).status).toBe(401);
});

describe.each(['patch', 'delete'])('%s /workspace/tags/:id', (method) => {
  it('returns 400 for a malformed id', async () => {
    const res = await call(method, '/workspace/tags/nope').send({ name: 'x' });
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ error: 'Invalid id' });
  });

  it('returns 404 for an unknown id', async () => {
    const res = await call(method, `/workspace/tags/${ID}`).send({ name: 'x' });
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ error: 'Tag not found' });
  });
});

it.each([[{}], [{ name: ' ' }], [{ name: 'a'.repeat(41) }], [{ name: 'a,b' }], [{ name: 'a\u0000' }]])(
  'renaming to %j returns 400', async (body) => {
    expect((await call('patch', `/workspace/tags/${ID}`).send(body)).status).toBe(400);
    expect(mockQuery).not.toHaveBeenCalled();
  });
