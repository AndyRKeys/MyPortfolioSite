import { describe, it, expect } from 'vitest';
import { ukDate } from '../../utils/ukDate.js';

describe('ukDate', () => {
  it('is an hour ahead of the server during summer time', () => {
    expect(ukDate(new Date('2026-07-01T23:30:00Z'))).toBe('2026-07-02'); // 00:30 BST
  });

  it('matches the server in winter', () => {
    expect(ukDate(new Date('2026-12-21T23:30:00Z'))).toBe('2026-12-21'); // 23:30 GMT
    expect(ukDate(new Date('2026-12-22T00:30:00Z'))).toBe('2026-12-22'); // 00:30 GMT
  });
});
