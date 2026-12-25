/**
 * Workspace notes API on real PostgreSQL (#550).
 */
import { describe, it, expect, beforeEach, afterAll } from 'vitest';
import { api, pool, resetWorkspace, createNote, auditRows } from './helpers.js';

const titles = (res) => res.body.map((n) => n.title);
const search = async (q) => titles(await api('get', `/workspace/notes?q=${encodeURIComponent(q)}`));
const patch = async (id, body) => (await api('patch', `/workspace/notes/${id}`).send(body).expect(200)).body;

beforeEach(resetWorkspace);
afterAll(() => pool.end());

describe('creating', () => {
  it('creates a note with tags and returns it', async () => {
    const res = await api('post', '/workspace/notes')
      .send({ title: '  Server setup ', body_md: '# Steps\n\n- one', pinned: true, tags: ['site', 'Server'] });
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ title: 'Server setup', body_md: '# Steps\n\n- one', pinned: true });
    expect(Object.keys(res.body).sort()).toEqual(['body_md', 'created_at', 'id', 'pinned', 'tags', 'title', 'updated_at']);
    expect(res.body.tags.map((t) => t.name)).toEqual(['Server', 'site']);
    const got = await api('get', `/workspace/notes/${res.body.id}`);
    expect(got.headers['cache-control']).toBe('no-store');
    expect(got.body).toEqual(res.body);
  });

  it('needs only a title', async () => {
    expect(await createNote({ title: 'x' })).toMatchObject({ body_md: '', pinned: false, tags: [] });
  });

  it('records the title but never the body in the audit log', async () => {
    const note = await createNote({ title: 'Setup', body_md: 'private words' });
    const rows = await auditRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ action: 'workspace.note.create', entity_type: 'note', entity_id: note.id, detail: { title: 'Setup' } });
    expect(JSON.stringify(rows)).not.toContain('private words');
  });
});

describe('listing', () => {
  it('lists pinned first, then the most recently edited', async () => {
    await createNote({ title: 'old' });
    await createNote({ title: 'pinned old', pinned: true });
    await createNote({ title: 'new' });
    await createNote({ title: 'pinned new', pinned: true });
    expect(titles(await api('get', '/workspace/notes'))).toEqual(['pinned new', 'pinned old', 'new', 'old']);
  });

  it('moves an edited note to the top of its group', async () => {
    const old = await createNote({ title: 'old' });
    await createNote({ title: 'new' });
    const pinnedOld = await createNote({ title: 'pinned old', pinned: true });
    await createNote({ title: 'pinned new', pinned: true });
    await patch(old.id, { body_md: 'edited' });
    await patch(pinnedOld.id, { tags: ['x'] });
    expect(titles(await api('get', '/workspace/notes'))).toEqual(['pinned old', 'pinned new', 'old', 'new']);
  });

  it('searches title and body, ignoring case', async () => {
    await createNote({ title: 'Nginx config', body_md: 'server block' });
    await createNote({ title: 'Backups', body_md: 'Uses NGINX logs' });
    await createNote({ title: 'Other' });
    expect(await search('nginx')).toEqual(['Backups', 'Nginx config']);
    expect(await search('  SERVER ')).toEqual(['Nginx config']);
    expect(await search('')).toHaveLength(3);
  });

  it('matches %, _ and \\ literally, not as wildcards', async () => {
    await createNote({ title: '50% off' });
    await createNote({ title: '500 errors' });
    await createNote({ title: 'a_b' });
    await createNote({ title: 'axb' });
    await createNote({ title: 'C:\\temp' });
    await createNote({ title: 'C:temp' });
    expect(await search('50%')).toEqual(['50% off']);
    expect(await search('a_b')).toEqual(['a_b']);
    expect(await search('%')).toEqual(['50% off']);
    expect(await search('_')).toEqual(['a_b']);
    expect(await search('\\')).toEqual(['C:\\temp']);
    expect(await search(':\\t')).toEqual(['C:\\temp']);
  });

  it('filters by tag and still returns all of each note\'s tags', async () => {
    const both = await createNote({ title: 'both', tags: ['site', 'server'] });
    await createNote({ title: 'other', tags: ['site'] });
    const server = both.tags.find((t) => t.name === 'server');
    const res = await api('get', `/workspace/notes?tag=${server.id}`);
    expect(titles(res)).toEqual(['both']);
    expect(res.body[0].tags.map((t) => t.name)).toEqual(['server', 'site']);
    expect(titles(await api('get', `/workspace/notes?tag=${server.id}&q=other`))).toEqual([]);
  });
});

describe('changing', () => {
  it('changes only the fields sent and moves updated_at', async () => {
    const note = await createNote({ title: 'a', body_md: 'body', tags: ['server'] });
    const changed = await patch(note.id, { title: 'b' });
    expect(changed).toEqual({ ...note, title: 'b', updated_at: changed.updated_at });
    expect(Date.parse(changed.updated_at)).toBeGreaterThan(Date.parse(note.updated_at));
  });

  it('pinning alone leaves updated_at alone', async () => {
    const note = await createNote({ title: 'a' });
    const pinned = await patch(note.id, { pinned: true });
    expect(pinned).toEqual({ ...note, pinned: true });
  });

  it('replaces the tags, removes them all, or leaves them alone', async () => {
    const note = await createNote({ title: 'a', tags: ['server'] });
    expect((await patch(note.id, { tags: ['site', 'home'] })).tags.map((t) => t.name)).toEqual(['home', 'site']);
    expect((await patch(note.id, { title: 'b' })).tags).toHaveLength(2);
    expect((await patch(note.id, { tags: [] })).tags).toEqual([]);
  });

  it('records what happened in the audit log, without the body', async () => {
    const note = await createNote({ title: 'a', body_md: 'secret words' });
    const actionsFor = async (body) => {
      await pool.query('TRUNCATE audit_log');
      await patch(note.id, body);
      const rows = await auditRows();
      expect(JSON.stringify(rows)).not.toContain('secret words');
      rows.forEach((r) => expect(r).toMatchObject({ entity_type: 'note', entity_id: note.id }));
      return rows.map((r) => r.action.replace('workspace.note.', '')).sort();
    };
    expect(await actionsFor({ pinned: true })).toEqual(['pin']);
    expect(await actionsFor({ pinned: true })).toEqual([]);
    expect(await actionsFor({ pinned: false })).toEqual(['unpin']);
    expect(await actionsFor({ body_md: 'secret words, more' })).toEqual(['update']);
    expect(await actionsFor({ pinned: true, title: 'c' })).toEqual(['pin', 'update']);
  });

  it('keeps the last of two saves and never fails', async () => {
    const note = await createNote({ title: 'a', tags: ['x'] });
    const results = await Promise.all([
      api('patch', `/workspace/notes/${note.id}`).send({ body_md: 'first', tags: ['one', 'two'] }),
      api('patch', `/workspace/notes/${note.id}`).send({ body_md: 'second', tags: ['two', 'three'] }),
    ]);
    expect(results.map((r) => r.status)).toEqual([200, 200]);
    const saved = (await api('get', `/workspace/notes/${note.id}`)).body;
    expect(results.map((r) => r.body)).toContainEqual(saved);
  });

  it('a save racing a delete gets 200 or 404, never 500, and leaves no tag links', async () => {
    const note = await createNote({ title: 'a' });
    const [saved, deleted] = await Promise.all([
      api('patch', `/workspace/notes/${note.id}`).send({ body_md: 'late', tags: ['x'] }),
      api('delete', `/workspace/notes/${note.id}`),
    ]);
    expect([200, 404]).toContain(saved.status);
    expect(deleted.status).toBe(200);
    expect((await api('patch', `/workspace/notes/${note.id}`).send({ body_md: 'again' })).status).toBe(404);
    expect((await pool.query('SELECT count(*)::int AS n FROM workspace_item_tags')).rows[0].n).toBe(0);
  });
});

describe('deleting', () => {
  it('removes the note and its tag links, keeps the tags, and records the title', async () => {
    const note = await createNote({ title: 'gone', body_md: 'secret words', tags: ['server'] });
    const res = await api('delete', `/workspace/notes/${note.id}`);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ deleted: true });
    const { rows } = await pool.query(`SELECT (SELECT count(*)::int FROM workspace_item_tags) AS links,
                                              (SELECT count(*)::int FROM workspace_tags) AS tags`);
    expect(rows[0]).toEqual({ links: 0, tags: 1 });
    const audit = await auditRows();
    expect(audit.at(-1)).toMatchObject({ action: 'workspace.note.delete', entity_type: 'note', entity_id: note.id, detail: { title: 'gone' } });
    expect(JSON.stringify(audit)).not.toContain('secret words');
  });

  it.each(['get', 'patch', 'delete'])('%s returns 404 for an unknown id', async (method) => {
    const note = await createNote({ title: 'gone' });
    await api('delete', `/workspace/notes/${note.id}`).expect(200);
    const res = await api(method, `/workspace/notes/${note.id}`).send({ title: 'x' });
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ error: 'Note not found' });
  });
});

describe('summary', () => {
  it('counts every note', async () => {
    expect((await api('get', '/workspace/summary')).body.notes).toEqual({ total: 0 });
    await createNote({ title: 'a' });
    await createNote({ title: 'b', pinned: true });
    expect((await api('get', '/workspace/summary')).body).toEqual({
      tasks: { open: 0, overdue: 0, due_today: 0 }, notes: { total: 2 }, snippets: { total: 0 }, bookmarks: { total: 0 },
      routines: { active: 0, paused: 0 },
    });
  });
});
