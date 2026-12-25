/**
 * Workspace snippets API on real PostgreSQL (#551).
 */
import { describe, it, expect, beforeEach, afterAll } from 'vitest';
import { api, pool, resetWorkspace, createSnippet, auditRows } from './helpers.js';

const titles = (res) => res.body.map((s) => s.title);
const search = async (q) => titles(await api('get', `/workspace/snippets?q=${encodeURIComponent(q)}`));
const patch = async (id, body) => (await api('patch', `/workspace/snippets/${id}`).send(body).expect(200)).body;

beforeEach(resetWorkspace);
afterAll(() => pool.end());

describe('creating', () => {
  it('creates a snippet with tags and returns it, body exactly as typed', async () => {
    const body = '  docker compose logs -f backend\n<b>not bold</b>\n';
    const res = await api('post', '/workspace/snippets')
      .send({ title: ' Backend logs ', body, language: 'Bash', description: 'Follow the logs', tags: ['site', 'Server'] });
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ title: 'Backend logs', body, language: 'bash', description: 'Follow the logs' });
    expect(Object.keys(res.body).sort()).toEqual(['body', 'created_at', 'description', 'id', 'language', 'tags', 'title', 'updated_at']);
    expect(res.body.tags.map((t) => t.name)).toEqual(['Server', 'site']);
    const got = await api('get', `/workspace/snippets/${res.body.id}`);
    expect(got.headers['cache-control']).toBe('no-store');
    expect(got.body).toEqual(res.body);
  });

  it('needs only a title and a body', async () => {
    expect(await createSnippet({ title: 'x', body: 'ls' })).toMatchObject({ language: null, description: null, tags: [] });
  });

  it('records the title but never the body in the audit log', async () => {
    const snippet = await createSnippet({ title: 'Setup', body: 'private command', description: 'private words' });
    const rows = await auditRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ action: 'workspace.snippet.create', entity_type: 'snippet', entity_id: snippet.id, detail: { title: 'Setup' } });
    expect(JSON.stringify(rows)).not.toMatch(/private/);
  });
});

describe('listing', () => {
  it('lists by title, ignoring case', async () => {
    await createSnippet({ title: 'psql shell', body: 'x' });
    await createSnippet({ title: 'Docker ps', body: 'x' });
    await createSnippet({ title: 'backup', body: 'x' });
    expect(titles(await api('get', '/workspace/snippets'))).toEqual(['backup', 'Docker ps', 'psql shell']);
  });

  it('searches title, body, description and language, ignoring case', async () => {
    await createSnippet({ title: 'Logs', body: 'docker compose logs' });
    await createSnippet({ title: 'Shell', body: 'psql', description: 'Open a DOCKER shell' });
    await createSnippet({ title: 'Query', body: 'Get-Date', language: 'powershell' });
    await createSnippet({ title: 'Other', body: 'ls' });
    expect(await search('docker')).toEqual(['Logs', 'Shell']);
    expect(await search(' POWERSHELL ')).toEqual(['Query']);
    expect(await search('')).toHaveLength(4);
  });

  it('matches %, _ and \\ literally, not as wildcards', async () => {
    await createSnippet({ title: 'a', body: 'df -h | grep 50%' });
    await createSnippet({ title: 'b', body: 'echo 500' });
    await createSnippet({ title: 'c', body: 'C:\\temp' });
    await createSnippet({ title: 'd', body: 'C:temp' });
    expect(await search('50%')).toEqual(['a']);
    expect(await search('\\')).toEqual(['c']);
  });

  it('filters by tag and still returns all of each snippet\'s tags', async () => {
    const both = await createSnippet({ title: 'both', body: 'x', tags: ['site', 'server'] });
    await createSnippet({ title: 'other', body: 'x', tags: ['site'] });
    const server = both.tags.find((t) => t.name === 'server');
    const res = await api('get', `/workspace/snippets?tag=${server.id}`);
    expect(titles(res)).toEqual(['both']);
    expect(res.body[0].tags.map((t) => t.name)).toEqual(['server', 'site']);
  });
});

describe('changing', () => {
  it('changes only the fields sent and moves updated_at', async () => {
    const snippet = await createSnippet({ title: 'a', body: 'ls', language: 'bash', tags: ['server'] });
    const changed = await patch(snippet.id, { body: 'ls -la' });
    expect(changed).toEqual({ ...snippet, body: 'ls -la', updated_at: changed.updated_at });
    expect(Date.parse(changed.updated_at)).toBeGreaterThan(Date.parse(snippet.updated_at));
  });

  it('clears the language and description with null or blank', async () => {
    const snippet = await createSnippet({ title: 'a', body: 'ls', language: 'bash', description: 'd' });
    expect(await patch(snippet.id, { language: ' ', description: null })).toMatchObject({ language: null, description: null });
  });

  it('replaces the tags and records an update without the body', async () => {
    const snippet = await createSnippet({ title: 'a', body: 'secret command', tags: ['server'] });
    await pool.query('TRUNCATE audit_log');
    expect((await patch(snippet.id, { tags: ['site', 'home'] })).tags.map((t) => t.name)).toEqual(['home', 'site']);
    const rows = await auditRows();
    expect(rows.map((r) => r.action)).toEqual(['workspace.snippet.update']);
    expect(JSON.stringify(rows)).not.toContain('secret command');
  });

  it('a save racing a delete gets 200 or 404, never 500, and leaves no tag links', async () => {
    const snippet = await createSnippet({ title: 'a', body: 'x' });
    const [saved, deleted] = await Promise.all([
      api('patch', `/workspace/snippets/${snippet.id}`).send({ body: 'late', tags: ['x'] }),
      api('delete', `/workspace/snippets/${snippet.id}`),
    ]);
    expect([200, 404]).toContain(saved.status);
    expect(deleted.status).toBe(200);
    expect((await pool.query('SELECT count(*)::int AS n FROM workspace_item_tags')).rows[0].n).toBe(0);
  });
});

describe('deleting', () => {
  it('removes the snippet and its tag links, keeps the tags, and records the title', async () => {
    const snippet = await createSnippet({ title: 'gone', body: 'secret command', tags: ['server'] });
    const res = await api('delete', `/workspace/snippets/${snippet.id}`);
    expect(res.body).toEqual({ deleted: true });
    const { rows } = await pool.query(`SELECT (SELECT count(*)::int FROM workspace_item_tags) AS links,
                                              (SELECT count(*)::int FROM workspace_tags) AS tags`);
    expect(rows[0]).toEqual({ links: 0, tags: 1 });
    const audit = await auditRows();
    expect(audit.at(-1)).toMatchObject({ action: 'workspace.snippet.delete', entity_type: 'snippet', entity_id: snippet.id, detail: { title: 'gone' } });
    expect(JSON.stringify(audit)).not.toContain('secret command');
  });

  it.each(['get', 'patch', 'delete'])('%s returns 404 for an unknown id', async (method) => {
    const snippet = await createSnippet({ title: 'gone', body: 'x' });
    await api('delete', `/workspace/snippets/${snippet.id}`).expect(200);
    const res = await api(method, `/workspace/snippets/${snippet.id}`).send({ title: 'x' });
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ error: 'Snippet not found' });
  });
});

describe('summary', () => {
  it('counts every snippet', async () => {
    expect((await api('get', '/workspace/summary')).body.snippets).toEqual({ total: 0 });
    await createSnippet({ title: 'a', body: 'x' });
    await createSnippet({ title: 'b', body: 'y' });
    expect((await api('get', '/workspace/summary')).body.snippets).toEqual({ total: 2 });
  });
});
