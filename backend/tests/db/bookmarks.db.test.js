/**
 * Workspace bookmarks API on real PostgreSQL (#551).
 */
import { describe, it, expect, beforeEach, afterAll } from 'vitest';
import { api, pool, resetWorkspace, createBookmark, auditRows } from './helpers.js';

const titles = (res) => res.body.map((b) => b.title);
const search = async (q) => titles(await api('get', `/workspace/bookmarks?q=${encodeURIComponent(q)}`));
const patch = async (id, body) => (await api('patch', `/workspace/bookmarks/${id}`).send(body).expect(200)).body;

beforeEach(resetWorkspace);
afterAll(() => pool.end());

describe('creating', () => {
  it('creates a bookmark with tags and returns it', async () => {
    const res = await api('post', '/workspace/bookmarks')
      .send({ title: ' Glances ', url: ' http://192.168.1.10:61208/ ', description: 'Server stats', tags: ['server'] });
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ title: 'Glances', url: 'http://192.168.1.10:61208/', description: 'Server stats' });
    expect(Object.keys(res.body).sort()).toEqual(['created_at', 'description', 'id', 'tags', 'title', 'updated_at', 'url']);
    const got = await api('get', `/workspace/bookmarks/${res.body.id}`);
    expect(got.headers['cache-control']).toBe('no-store');
    expect(got.body).toEqual(res.body);
  });

  it('rejects a javascript: link with 400 and saves nothing', async () => {
    const res = await api('post', '/workspace/bookmarks').send({ title: 'x', url: 'javascript:alert(1)' });
    expect(res.status).toBe(400);
    expect((await pool.query('SELECT count(*)::int AS n FROM workspace_bookmarks')).rows[0].n).toBe(0);
  });

  it('records the title but never the link or description in the audit log', async () => {
    const bookmark = await createBookmark({ title: 'Router', url: 'https://example.com/?token=private', description: 'private words' });
    const rows = await auditRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ action: 'workspace.bookmark.create', entity_type: 'bookmark', entity_id: bookmark.id, detail: { title: 'Router' } });
    expect(JSON.stringify(rows)).not.toMatch(/private/);
  });
});

describe('listing', () => {
  it('lists by title, ignoring case', async () => {
    await createBookmark({ title: 'router', url: 'http://192.168.1.1/' });
    await createBookmark({ title: 'GitHub', url: 'https://github.com/' });
    await createBookmark({ title: 'dev site', url: 'https://dev.andykeys.me:3001/' });
    expect(titles(await api('get', '/workspace/bookmarks'))).toEqual(['dev site', 'GitHub', 'router']);
  });

  it('searches title, link and description, ignoring case', async () => {
    await createBookmark({ title: 'Issues', url: 'https://GITHUB.com/AndyRKeys/MyPortfolioSite/issues' });
    await createBookmark({ title: 'Code', url: 'https://example.com', description: 'Mirror of the github repo' });
    await createBookmark({ title: 'Other', url: 'https://example.org' });
    expect(await search('github')).toEqual(['Code', 'Issues']);
    expect(await search('_')).toEqual([]);
  });

  it('filters by tag', async () => {
    const tagged = await createBookmark({ title: 'tagged', url: 'https://a.example', tags: ['server'] });
    await createBookmark({ title: 'other', url: 'https://b.example' });
    expect(titles(await api('get', `/workspace/bookmarks?tag=${tagged.tags[0].id}`))).toEqual(['tagged']);
  });
});

describe('changing', () => {
  it('changes only the fields sent and moves updated_at', async () => {
    const bookmark = await createBookmark({ title: 'a', url: 'https://a.example', tags: ['server'] });
    const changed = await patch(bookmark.id, { url: 'https://b.example' });
    expect(changed).toEqual({ ...bookmark, url: 'https://b.example', updated_at: changed.updated_at });
    expect(Date.parse(changed.updated_at)).toBeGreaterThan(Date.parse(bookmark.updated_at));
  });

  it('refuses to change the link to a non-http one, and keeps the old one', async () => {
    const bookmark = await createBookmark({ title: 'a', url: 'https://a.example' });
    expect((await api('patch', `/workspace/bookmarks/${bookmark.id}`).send({ url: 'data:text/html,hi' })).status).toBe(400);
    expect((await api('get', `/workspace/bookmarks/${bookmark.id}`)).body.url).toBe('https://a.example');
  });

  it('records an update with the title only', async () => {
    const bookmark = await createBookmark({ title: 'a', url: 'https://a.example' });
    await pool.query('TRUNCATE audit_log');
    await patch(bookmark.id, { url: 'https://secret.example' });
    const rows = await auditRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ action: 'workspace.bookmark.update', detail: { title: 'a' } });
    expect(JSON.stringify(rows)).not.toContain('secret');
  });
});

describe('deleting', () => {
  it('removes the bookmark and its tag links, keeps the tags', async () => {
    const bookmark = await createBookmark({ title: 'gone', url: 'https://a.example', tags: ['server'] });
    expect((await api('delete', `/workspace/bookmarks/${bookmark.id}`)).body).toEqual({ deleted: true });
    const { rows } = await pool.query(`SELECT (SELECT count(*)::int FROM workspace_item_tags) AS links,
                                              (SELECT count(*)::int FROM workspace_tags) AS tags`);
    expect(rows[0]).toEqual({ links: 0, tags: 1 });
    expect((await auditRows()).at(-1)).toMatchObject({ action: 'workspace.bookmark.delete', entity_id: bookmark.id, detail: { title: 'gone' } });
  });

  it.each(['get', 'patch', 'delete'])('%s returns 404 for an unknown id', async (method) => {
    const bookmark = await createBookmark({ title: 'gone', url: 'https://a.example' });
    await api('delete', `/workspace/bookmarks/${bookmark.id}`).expect(200);
    const res = await api(method, `/workspace/bookmarks/${bookmark.id}`).send({ title: 'x' });
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ error: 'Bookmark not found' });
  });
});

describe('summary', () => {
  it('counts every bookmark, and every app is in the summary', async () => {
    await createBookmark({ title: 'a', url: 'https://a.example' });
    expect((await api('get', '/workspace/summary')).body).toEqual({
      tasks: { open: 0, overdue: 0, due_today: 0 }, notes: { total: 0 }, snippets: { total: 0 }, bookmarks: { total: 1 },
      routines: { active: 0, paused: 0 },
    });
  });
});
