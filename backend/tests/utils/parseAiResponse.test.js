/**
 * parseAiResponse (#682): turn a model reply into { title, body_markdown }.
 *
 * The bug: a reply that opens with a `---` line before `TITLE:` gave the
 * title `---` and lost the real one. A title made only of dashes is never
 * accepted; the other reply formats keep working as before.
 */
import { describe, it, expect } from 'vitest';
import { parseAiResponse } from '../../utils/aiGenerate.js';

const BODY = '_Summary._\n\n## What we worked on\n\nStuff';

describe('parseAiResponse', () => {
  it('the usual format: TITLE: line, --- separator, body', () => {
    expect(parseAiResponse(`TITLE: Day 9 — Real title\n---\n${BODY}`))
      .toEqual({ title: 'Day 9 — Real title', body_markdown: BODY });
  });

  it('a --- line before TITLE: (the #682 reply) keeps the real title', () => {
    expect(parseAiResponse(`---\nTITLE: Day 9 — Real title\n---\n${BODY}`))
      .toEqual({ title: 'Day 9 — Real title', body_markdown: BODY });
  });

  it('blank lines and several dash lines before TITLE: are skipped', () => {
    expect(parseAiResponse(`\n\n---\n\n-----\nTITLE: Day 10 — Another\n---\n${BODY}`))
      .toEqual({ title: 'Day 10 — Another', body_markdown: BODY });
  });

  it('--- on both sides of a bare title line (no TITLE: prefix)', () => {
    expect(parseAiResponse(`---\nDay 11 — Bare title\n---\n${BODY}`))
      .toEqual({ title: 'Day 11 — Bare title', body_markdown: BODY });
  });

  it('a # Markdown heading becomes the title', () => {
    expect(parseAiResponse(`# Day 12 — Heading title\n\n${BODY}`))
      .toEqual({ title: 'Day 12 — Heading title', body_markdown: BODY });
  });

  it('inverted format (--- then a title line, no closing ---) still finds the title', () => {
    const r = parseAiResponse(`---\nDay 13 — Inverted\n_Summary._\n\n## What we worked on\n\nStuff`);
    expect(r.title).toBe('Day 13 — Inverted');
    expect(r.body_markdown).toBe('## What we worked on\n\nStuff');
  });

  it('no title anywhere: empty title, the whole reply is the body (caller picks a fallback)', () => {
    expect(parseAiResponse(BODY)).toEqual({ title: '', body_markdown: BODY });
  });

  it('only dash lines before the body: no title (never `---`), the dash lines are dropped', () => {
    expect(parseAiResponse(`---\n---\n---\n${BODY}`)).toEqual({ title: '', body_markdown: BODY });
  });

  it('a dashes-only TITLE: value is not accepted (empty title, caller picks a fallback)', () => {
    expect(parseAiResponse(`TITLE: ---\n---\n${BODY}`).title).toBe('');
  });
});
