/**
 * Real day numbers in AI draft titles (#696): the backend sets "Day N", the
 * model only writes the short description. Fetch is stubbed at the AI
 * provider boundary so no real Ollama/Anthropic call is made.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  buildUserMessage, stripDayPrefix, composeDraftTitle, seriesSlug, generateAiBlogPost,
} from '../../utils/aiGenerate.js';

afterEach(() => vi.unstubAllGlobals());

describe('stripDayPrefix', () => {
  it('drops any "Day N" the model invented, whatever the separator', () => {
    expect(stripDayPrefix('Day 15 — Fixing the deploy page')).toBe('Fixing the deploy page');
    expect(stripDayPrefix('Day 24: Holiday release')).toBe('Holiday release');
    expect(stripDayPrefix('day 3 - small fix')).toBe('small fix');
    expect(stripDayPrefix('Day 7 – en dash')).toBe('en dash');
  });
  it('leaves other titles alone', () => {
    expect(stripDayPrefix('Daylight saving fix')).toBe('Daylight saving fix');
    expect(stripDayPrefix('Pairing with Claude')).toBe('Pairing with Claude');
    expect(stripDayPrefix('')).toBe('');
  });
});

describe('composeDraftTitle / seriesSlug', () => {
  it('"Day N — <description>" with the real number, replacing the model\'s', () => {
    expect(composeDraftTitle('Day 15 — Fixing the deploy page', 41)).toBe('Day 41 — Fixing the deploy page');
    expect(composeDraftTitle('Fixing the deploy page', 41)).toBe('Day 41 — Fixing the deploy page');
  });
  it('no number known: the description alone, never a guessed Day N', () => {
    expect(composeDraftTitle('Day 15 — Fixing the deploy page', null)).toBe('Fixing the deploy page');
  });
  it('a number but no description still gives a title', () => {
    expect(composeDraftTitle('', 40)).toBe('Day 40 — A small day');
  });
  it('slug ai-dev-day-N-<YYYY-MM-DD>', () => {
    expect(seriesSlug(41, '2026-12-26')).toBe('ai-dev-day-41-2026-12-26');
  });
});

describe('buildUserMessage', () => {
  it('with a day number: tells the model the number and asks only for the description', () => {
    const msg = buildUserMessage('Commits: x', { dayNumber: 41 });
    expect(msg).toContain('This post is Day 41 of the project');
    expect(msg).toContain('TITLE: [short description]');
    expect(msg).not.toContain('TITLE: Day N');
    expect(msg).toContain('## What we built');
  });
  it('without a number: still never asks for "Day N"', () => {
    const msg = buildUserMessage(null);
    expect(msg).not.toMatch(/Day N/);
    expect(msg).toContain('Do not put a day number in the title');
  });
  it('small day: asks for a short post and drops the long sections', () => {
    const msg = buildUserMessage('Commits: x', { dayNumber: 17, smallDay: true });
    expect(msg).toContain('small day');
    expect(msg).toContain('Do not pad');
    expect(msg).not.toContain('## What we built');
    expect(msg).toContain('## Next up');
  });
});

describe('generateAiBlogPost with a day number', () => {
  it('passes the number in the prompt and strips a number the model adds anyway', async () => {
    let sent = null;
    vi.stubGlobal('fetch', vi.fn(async (url, opts) => {
      sent = JSON.parse(opts.body);
      return { ok: true, json: async () => ({ message: { content: 'TITLE: Day 15 — Wrapping up\n---\n_Body._' } }) };
    }));
    const r = await generateAiBlogPost('Commits: x', 'test', { dayNumber: 41, smallDay: true });
    expect(sent.messages[1].content).toContain('This post is Day 41');
    expect(sent.messages[1].content).toContain('small day');
    expect(r.title).toBe('Wrapping up');
    expect(composeDraftTitle(r.title, 41)).toBe('Day 41 — Wrapping up');
  });

  it('the Anthropic fallback has a timeout too (a hung call must not hold a run forever)', async () => {
    process.env.ANTHROPIC_API_KEY = 'test-key';
    let anthropicSignal;
    vi.stubGlobal('fetch', vi.fn(async (url, opts) => {
      if (String(url).includes('11434')) return { ok: false, status: 503, text: async () => '' };
      anthropicSignal = opts.signal;
      return { ok: true, json: async () => ({ content: [{ text: 'TITLE: x\n---\nbody' }] }) };
    }));
    try {
      await generateAiBlogPost(null, 'test');
      expect(anthropicSignal).toBeInstanceOf(AbortSignal);
    } finally {
      delete process.env.ANTHROPIC_API_KEY;
    }
  });
});
