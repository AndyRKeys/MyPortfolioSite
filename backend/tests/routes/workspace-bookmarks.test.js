/**
 * Workspace bookmark routes: login, validation (http and https links only),
 * unknown ids and caching (#551). Ordering, search and saving are tested on
 * real PostgreSQL in tests/db.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import request from 'supertest';
import jwt from 'jsonwebtoken';
import { createApp } from '../../app.js';

const { mockQuery, mockConnect } = vi.hoisted(() => ({ mockQuery: vi.fn(), mockConnect: vi.fn() }));
vi.mock('../../db/pool.js', () => ({ pool: { query: mockQuery, connect: mockConnect } }));

const app = createApp();
const ID = '11111111-2222-4333-8444-555555555555';
const BOOKMARK = { id: ID, title: 'x', url: 'https://example.com', description: null, created_at: 'now', updated_at: 'now', tags: [] };
const token = jwt.sign({ userId: 'test-user' }, process.env.JWT_SECRET, { expiresIn: '1h' });
const call = (method, path) => request(app)[method](path).set('Authorization', `Bearer ${token}`);
const savingClient = () => {
  const client = { query: vi.fn().mockResolvedValue({ rows: [BOOKMARK] }), release: vi.fn() };
  mockConnect.mockResolvedValue(client);
  return client;
};
const VALID = { title: 'x', url: 'https://example.com' };

beforeEach(() => {
  mockQuery.mockReset().mockResolvedValue({ rows: [] });
  mockConnect.mockReset().mockResolvedValue({ query: vi.fn().mockResolvedValue({ rows: [] }), release: vi.fn() });
});

describe('login required', () => {
  it.each([
    ['get', '/workspace/bookmarks'],
    ['post', '/workspace/bookmarks'],
    ['get', `/workspace/bookmarks/${ID}`],
    ['patch', `/workspace/bookmarks/${ID}`],
    ['delete', `/workspace/bookmarks/${ID}`],
  ])('%s %s returns 401 without a token, never cached', async (method, path) => {
    const res = await request(app)[method](path).send(method === 'get' ? undefined : VALID);
    expect(res.status).toBe(401);
    expect(res.headers['cache-control']).toBe('no-store');
  });
});

describe('POST /workspace/bookmarks validation', () => {
  it.each([
    ['missing title', { url: 'https://example.com' }],
    ['title of spaces', { title: '   ', url: 'https://example.com' }],
    ['title over 200', { title: 'a'.repeat(201), url: 'https://example.com' }],
    ['missing url', { title: 'x' }],
    ['empty url', { title: 'x', url: '' }],
    ['url over 2,000', { title: 'x', url: `https://example.com/${'a'.repeat(2000)}` }],
    ['description over 2,000', { ...VALID, description: 'a'.repeat(2001) }],
    ['11 tags', { ...VALID, tags: Array.from({ length: 11 }, (_, i) => `t${i}`) }],
    ['NUL in the url', { title: 'x', url: 'https://exa\u0000mple.com' }],
  ])('rejects %s with 400 and saves nothing', async (_name, body) => {
    const res = await call('post', '/workspace/bookmarks').send(body);
    expect(res.status).toBe(400);
    expect(res.body.error).toBeTruthy();
    expect(res.headers['cache-control']).toBe('no-store');
    expect(mockConnect).not.toHaveBeenCalled();
    expect(mockQuery).not.toHaveBeenCalled();
  });

  it.each([
    'javascript:alert(1)',
    'JavaScript:alert(1)',
    ' javascript:alert(1)',
    'java\tscript:alert(1)',
    'data:text/html,<script>alert(1)</script>',
    'vbscript:msgbox(1)',
    'file:///etc/passwd',
    'ftp://example.com/file',
    'mailto:me@example.com',
    'ssh://ak-home-server',
    '//example.com',
    '/admin/',
    'example.com',
    'not a url',
    'https://',
  ])('rejects %j with 400: http and https links only', async (url) => {
    const res = await call('post', '/workspace/bookmarks').send({ title: 'x', url });
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/^url: /);
    expect(mockConnect).not.toHaveBeenCalled();
  });

  it.each([
    'https://example.com',
    'http://192.168.1.1:8080/admin',
    'HTTPS://GitHub.com/AndyRKeys/MyPortfolioSite/issues?q=is%3Aopen#top',
    'https://dev.andykeys.me:3001/',
  ])('accepts %j and saves it as typed', async (url) => {
    const client = savingClient();
    expect((await call('post', '/workspace/bookmarks').send({ title: 'x', url: ` ${url} ` })).status).toBe(201);
    const insert = client.query.mock.calls.find(([sql]) => /INSERT INTO workspace_bookmarks/.test(sql));
    expect(insert[1][1]).toBe(url);
  });

  it('accepts a url of exactly 2,000 characters', async () => {
    savingClient();
    const url = `https://example.com/${'a'.repeat(2000 - 'https://example.com/'.length)}`;
    expect(url).toHaveLength(2000);
    expect((await call('post', '/workspace/bookmarks').send({ title: 'x', url })).status).toBe(201);
  });
});

describe('reading bookmarks', () => {
  it.each([
    ['q over 200', `?q=${'a'.repeat(201)}`],
    ['q given twice', '?q=a&q=b'],
    ['a non-UUID tag', '?tag=abc'],
  ])('rejects %s with 400', async (_name, qs) => {
    const res = await call('get', `/workspace/bookmarks${qs}`);
    expect(res.status).toBe(400);
    expect(mockQuery).not.toHaveBeenCalled();
  });

  it('returns 400 for a malformed id', async () => {
    const res = await call('get', '/workspace/bookmarks/not-an-id');
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ error: 'Invalid id' });
  });

  it('returns 404 for an unknown id', async () => {
    const res = await call('get', `/workspace/bookmarks/${ID}`);
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ error: 'Bookmark not found' });
    expect(res.headers['cache-control']).toBe('no-store');
  });

  it('never caches the list', async () => {
    const res = await call('get', '/workspace/bookmarks');
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
  });

  it('never fetches a bookmarked page: the list is read from the database only', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    mockQuery.mockResolvedValue({ rows: [BOOKMARK] });
    await call('get', '/workspace/bookmarks').expect(200);
    await call('get', `/workspace/bookmarks/${ID}`).expect(200);
    expect(fetchSpy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
  });
});

describe('changing and deleting', () => {
  it('never caches a create', async () => {
    savingClient();
    const res = await call('post', '/workspace/bookmarks').send(VALID);
    expect(res.status).toBe(201);
    expect(res.headers['cache-control']).toBe('no-store');
  });

  it.each(['patch', 'delete'])('%s returns 400 for a malformed id', async (method) => {
    const res = await call(method, '/workspace/bookmarks/not-an-id').send({ title: 'x' });
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ error: 'Invalid id' });
  });

  it.each(['patch', 'delete'])('%s returns 404 for an unknown id', async (method) => {
    const res = await call(method, `/workspace/bookmarks/${ID}`).send({ title: 'x' });
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ error: 'Bookmark not found' });
    expect(res.headers['cache-control']).toBe('no-store');
  });

  it.each([[{}], [{ colour: 'red' }]])('PATCH %j returns 400: nothing to change', async (body) => {
    const res = await call('patch', `/workspace/bookmarks/${ID}`).send(body);
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('Nothing to change');
  });

  it.each([[{ title: null }], [{ url: null }], [{ url: 'javascript:alert(1)' }], [{ url: 'data:,x' }]])('PATCH %j returns 400', async (body) => {
    expect((await call('patch', `/workspace/bookmarks/${ID}`).send(body)).status).toBe(400);
    expect(mockConnect).not.toHaveBeenCalled();
  });
});
