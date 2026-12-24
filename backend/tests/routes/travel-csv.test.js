/**
 * parseCSV, the travel CSV import's parser (#635): quote-aware over the whole
 * file, so a multi-line note stays one field of one row.
 */
import { describe, it, expect, vi } from 'vitest';

vi.mock('../../db/pool.js', () => ({ pool: { query: vi.fn(), connect: vi.fn() } }));

const { parseCSV } = await import('../../routes/travel.js');

describe('parseCSV', () => {
  it('keeps a line break inside a quoted field in that field (the #635 example)', () => {
    const { headers, rows } = parseCSV('title,location,notes,post_date\n"Paris","France","Day 1\nDay 2",2026-05-01\n');
    expect(headers).toEqual(['title', 'location', 'notes', 'post_date']);
    expect(rows).toEqual([{ title: 'Paris', location: 'France', notes: 'Day 1\nDay 2', post_date: '2026-05-01' }]);
  });

  it('handles CRLF line endings, including inside a quoted field (stored as LF)', () => {
    const { rows } = parseCSV('title,notes\r\n"Rome","Line one\r\nLine two"\r\n"Oslo",cold\r\n');
    expect(rows).toEqual([
      { title: 'Rome', notes: 'Line one\nLine two' },
      { title: 'Oslo', notes: 'cold' },
    ]);
  });

  it('treats a lone CR as a line break (old Mac exports)', () => {
    expect(parseCSV('title\rA\rB').rows).toEqual([{ title: 'A' }, { title: 'B' }]);
  });

  it('unescapes doubled quotes, including next to a line break and a comma', () => {
    const { rows } = parseCSV('title,notes\n"The ""Big"" Apple","She said ""hi"",\nthen left"\n');
    expect(rows).toEqual([{ title: 'The "Big" Apple', notes: 'She said "hi",\nthen left' }]);
  });

  it('keeps empty fields, quoted or not, and fills missing trailing ones with ""', () => {
    const { rows } = parseCSV('title,location,notes,lat\nA,,"",\nB\n');
    expect(rows).toEqual([
      { title: 'A', location: '', notes: '', lat: '' },
      { title: 'B', location: '', notes: '', lat: '' },
    ]);
  });

  it('works with or without a trailing newline, and skips blank lines', () => {
    const expected = [{ title: 'A', notes: 'x' }, { title: 'B', notes: 'y' }];
    expect(parseCSV('title,notes\nA,x\nB,y').rows).toEqual(expected);
    expect(parseCSV('title,notes\nA,x\n\n   \nB,y\n\n').rows).toEqual(expected);
  });

  it('keeps commas inside quotes and trims unquoted whitespace (as before)', () => {
    const { rows } = parseCSV('Title , Location\n  Paris trip ,"Paris, France"\n');
    expect(rows).toEqual([{ title: 'Paris trip', location: 'Paris, France' }]);
  });

  it('ignores a UTF-8 byte-order mark (Excel "CSV UTF-8")', () => {
    expect(parseCSV('\uFEFFtitle,notes\nA,x\n').headers).toEqual(['title', 'notes']);
  });

  it('keeps a row of empty fields, so the import reports the missing title', () => {
    expect(parseCSV('title,location\n,\n').rows).toEqual([{ title: '', location: '' }]);
  });

  it('reports the line where an unclosed quote opened', () => {
    const r = parseCSV('title,notes\nA,ok\nB,"never closed\nC,more\n');
    expect(r.unclosedQuoteLine).toBe(3);
    expect(parseCSV('title\nA\n').unclosedQuoteLine).toBeNull();
  });

  it('returns nothing for empty input or a non-string', () => {
    expect(parseCSV('')).toEqual({ headers: [], rows: [], unclosedQuoteLine: null });
    expect(parseCSV({ length: 1e9 })).toEqual({ headers: [], rows: [], unclosedQuoteLine: null });
  });
});
