/**
 * Sample notes for the dev seed (#550): what's added, skipping what's there,
 * and the read-back check. The API is an in-memory stand-in for /workspace/notes.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { NOTES, seedNotes } from '../../scripts/seed-workspace-notes.js';
import { CreateNoteSchema } from '../../middleware/validate.js';

// A small /workspace/notes: POST, PATCH pinned, GET list. fail(method, path) makes a call throw.
function fakeApi() {
  const api = { notes: [], calls: [], fail: () => false };
  api.call = async (method, path, body) => {
    api.calls.push(`${method} ${path}`);
    if (api.fail(method, path)) throw new Error(`${method} ${path}: HTTP 500`);
    if (method === 'GET' && path === '/notes') return api.notes.map(n => ({ ...n }));
    if (method === 'POST' && path === '/notes') {
      const note = {
        id: `id-${api.notes.length + 1}`, title: body.title, body_md: body.body_md,
        pinned: Boolean(body.pinned), tags: (body.tags || []).map(name => ({ id: name, name })),
      };
      api.notes.push(note);
      return note;
    }
    const pin = path.match(/^\/notes\/(.+)$/);
    if (method === 'PATCH' && pin) {
      const note = api.notes.find(n => n.id === pin[1]);
      Object.assign(note, body);
      return note;
    }
    throw new Error(`unexpected ${method} ${path}`);
  };
  return api;
}

let api, lines;
const log = line => lines.push(line);
const pinnedTitles = NOTES.filter(n => n.pinned).map(n => n.title);

beforeEach(() => { api = fakeApi(); lines = []; });

describe('sample notes', () => {
  it('are each valid for the notes API, with unique titles', () => {
    for (const note of NOTES) expect(CreateNoteSchema.safeParse(note).success, note.title).toBe(true);
    expect(new Set(NOTES.map(n => n.title)).size).toBe(NOTES.length);
  });

  it('exercise the preview: headings, lists, a task list, links, code and a table', () => {
    const all = NOTES.map(n => n.body_md).join('\n');
    expect(all).toMatch(/^# /m);
    expect(all).toMatch(/^## /m);
    expect(all).toMatch(/^- \[[ x]\] /m);
    expect(all).toMatch(/^1\. /m);
    expect(all).toMatch(/\[[^\]]+\]\(https:\/\/[^)]+\)/);
    expect(all).toMatch(/```bash\n/);
    expect(all).toMatch(/`[^`\n]+`/);
    expect(all).toMatch(/^\|---\|/m);
  });

  it('hold no HTML or script links', () => {
    for (const { body_md } of NOTES) {
      expect(body_md).not.toMatch(/<[a-z!/]/i);
      expect(body_md).not.toMatch(/javascript:/i);
    }
  });

  it('use the sample task tags, plus one for notes', () => {
    const tags = new Set(NOTES.flatMap(n => n.tags));
    expect([...tags].sort()).toEqual(['home', 'reference', 'server', 'site']);
    expect(pinnedTitles).toHaveLength(2);
  });
});

describe('seedNotes', () => {
  it('adds every note, pins the pinned ones, and the check passes', async () => {
    const result = await seedNotes(api.call, log);

    expect(result).toEqual({ added: NOTES.length, skipped: 0, failed: 0, wrong: 0 });
    expect(api.notes.map(n => n.title)).toEqual(NOTES.map(n => n.title));
    expect(api.notes.filter(n => n.pinned).map(n => n.title)).toEqual(pinnedTitles);
    expect(api.calls.filter(c => c.startsWith('PATCH'))).toHaveLength(2);
    expect(lines.at(-1)).toBe(`[seed:workspace] notes added=${NOTES.length} skipped=0 failed=0 check=ok`);
  });

  it('adds nothing on a second run, and the check still passes', async () => {
    await seedNotes(api.call, log);
    api.calls = []; lines = [];

    const result = await seedNotes(api.call, log);

    expect(result).toEqual({ added: 0, skipped: NOTES.length, failed: 0, wrong: 0 });
    expect(api.calls).toEqual(['GET /notes', 'GET /notes']);
    expect(api.notes).toHaveLength(NOTES.length);
    expect(lines.at(-1)).toBe(`[seed:workspace] notes added=0 skipped=${NOTES.length} failed=0 check=ok`);
  });

  it('adds only the missing ones', async () => {
    await seedNotes(api.call, log);
    api.notes = api.notes.filter(n => n.title !== 'Reading list');

    const result = await seedNotes(api.call, log);

    expect(result).toMatchObject({ added: 1, skipped: NOTES.length - 1, wrong: 0 });
    expect(api.notes.filter(n => n.title === 'Reading list')).toHaveLength(1);
  });

  it("doesn't fail a re-run because the owner unpinned or retagged a sample", async () => {
    await seedNotes(api.call, log);
    Object.assign(api.notes[0], { pinned: false, tags: [] });

    expect((await seedNotes(api.call, log)).wrong).toBe(0);
  });

  it('fails the check when a sample note is there twice', async () => {
    await seedNotes(api.call, log);
    api.notes.push({ ...api.notes[2], id: 'copy' });
    lines = [];

    const result = await seedNotes(api.call, log);

    expect(result.wrong).toBe(1);
    expect(lines).toContain(`  [FAIL] Note "${NOTES[2].title}" is there 2 times, expected once`);
    expect(lines.at(-1)).toMatch(/check=failed$/);
  });

  it("fails when a note can't be added or pinned", async () => {
    api.fail = (method, path) => method === 'PATCH' && path.startsWith('/notes/');

    const result = await seedNotes(api.call, log);

    expect(result.failed).toBe(2);
    expect(result.wrong).toBe(2);   // added, but not pinned
    expect(lines).toContain(`  [FAIL] Note "${pinnedTitles[0]}" is not pinned, expected pinned`);
    expect(lines.at(-1)).toBe(`[seed:workspace] notes added=${NOTES.length - 2} skipped=0 failed=2 check=failed`);
  });

  it('fails when a new note comes back with the wrong tags', async () => {
    const post = api.call;
    api.call = async (method, path, body) => post(method, path, method === 'POST' ? { ...body, tags: [] } : body);

    const result = await seedNotes(api.call, log);

    expect(result.wrong).toBe(NOTES.length);
    expect(lines).toContain(`  [FAIL] Note "${NOTES[0].title}" has tags [], expected [server, reference]`);
  });

  it("adds nothing and fails if the existing notes can't be listed", async () => {
    api.fail = method => method === 'GET';

    const result = await seedNotes(api.call, log);

    expect(result).toEqual({ added: 0, skipped: 0, failed: 1, wrong: 0 });
    expect(api.calls).toEqual(['GET /notes']);
    expect(lines.at(-1)).toBe('[seed:workspace] notes added=0 skipped=0 failed=1 check=failed');
  });
});
