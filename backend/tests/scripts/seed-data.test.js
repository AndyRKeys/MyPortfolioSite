/**
 * The one sample-data list (#616): every item passes the admin API's create
 * schema (what devSeed.js checks before saving), and titles — how "already
 * there" is decided — are unique within each type.
 */
import { describe, it, expect } from 'vitest';
import {
  BLOG_POSTS, TRAVEL_MEMORIES, WORKSPACE_TASKS, WORKSPACE_NOTES, WORKSPACE_SNIPPETS, WORKSPACE_BOOKMARKS,
  WORKSPACE_ROUTINES,
} from '../../scripts/seed-data.js';
import { SAMPLE_KINDS, SAMPLE_TYPES } from '../../utils/devSeed.js';

describe('sample data list', () => {
  it('has the documented counts', () => {
    expect([BLOG_POSTS.length, TRAVEL_MEMORIES.length, WORKSPACE_TASKS.length, WORKSPACE_NOTES.length]).toEqual([18, 8, 14, 6]);
    expect(BLOG_POSTS.filter((p) => !p.publish)).toHaveLength(3);
    expect(TRAVEL_MEMORIES.filter((p) => !p.publish)).toHaveLength(2);
    expect(WORKSPACE_NOTES.filter((n) => n.pinned)).toHaveLength(2);
    expect([WORKSPACE_SNIPPETS.length, WORKSPACE_BOOKMARKS.length]).toEqual([6, 6]);
    expect(WORKSPACE_ROUTINES).toHaveLength(4);
    expect(WORKSPACE_ROUTINES.filter((r) => r.active === false)).toHaveLength(1);
  });

  it('no routine shares a title with a sample task: its task takes the routine\'s title (#552)', () => {
    const taskTitles = new Set(WORKSPACE_TASKS.map((t) => t.title));
    for (const r of WORKSPACE_ROUTINES) expect(taskTitles.has(r.title), r.title).toBe(false);
  });

  it('snippets are saved exactly as listed, and one holds HTML to show it stays text (#551)', () => {
    for (const sample of WORKSPACE_SNIPPETS) {
      expect(SAMPLE_KINDS.snippet.schema.parse(SAMPLE_KINDS.snippet.toBody(sample)).body).toBe(sample.body);
    }
    expect(WORKSPACE_SNIPPETS.some((x) => x.body.includes('<script>'))).toBe(true);
  });

  it('devSeed covers every type, in order', () => {
    expect(SAMPLE_TYPES).toEqual(['blog', 'travel', 'task', 'note', 'snippet', 'bookmark', 'routine']);
  });

  it.each(SAMPLE_TYPES)('every %s passes the create schema, as given', (type) => {
    const kind = SAMPLE_KINDS[type];
    for (const sample of kind.items) {
      const parsed = kind.schema.safeParse(kind.toBody(sample));
      expect(parsed.success, `${type} "${sample.title}": ${parsed.error?.message}`).toBe(true);
      expect(parsed.data.title).toBe(sample.title);            // no trimming changes the skip key
    }
  });

  it.each(SAMPLE_TYPES)('%s titles are unique', (type) => {
    const titles = SAMPLE_KINDS[type].items.map((i) => i.title);
    expect(new Set(titles).size).toBe(titles.length);
  });

  it('tasks say which group they land in, and done ones are in done', () => {
    for (const t of WORKSPACE_TASKS) {
      expect(['overdue', 'today', 'later', 'none', 'done']).toContain(t.group);
      expect(t.group === 'done').toBe(Boolean(t.done));
    }
    expect(WORKSPACE_TASKS.filter((t) => !t.done && t.due !== undefined && t.due <= 0)).toHaveLength(6);   // "Due now"
  });

  it('no sample carries is_sample: only the seeding code sets it', () => {
    for (const type of SAMPLE_TYPES) {
      for (const sample of SAMPLE_KINDS[type].items) expect(sample).not.toHaveProperty('is_sample');
    }
  });
});
