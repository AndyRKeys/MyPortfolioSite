import { describe, it, expect } from 'vitest';
import { isValidZone, canonicalZone, formatLocal } from '../../utils/tripTime.js';

describe('canonicalZone', () => {
  it.each([
    ['europe/london', 'Europe/London'],
    ['Europe/London', 'Europe/London'],
    ['AMERICA/NEW_YORK', 'America/New_York'],
    ['UTC', 'UTC'],
  ])('%s → %s', (zone, want) => {
    expect(canonicalZone(zone)).toBe(want);
  });
});

describe('isValidZone', () => {
  it.each(['Europe/London', 'Asia/Tokyo', 'UTC'])('accepts %s', zone => {
    expect(isValidZone(zone)).toBe(true);
  });

  it.each(['GMT+1', 'Mars/Base', '', 'EST'])('rejects %j', zone => {
    expect(isValidZone(zone)).toBe(false);
  });

  it('rejects non-strings', () => {
    expect(isValidZone(undefined)).toBe(false);
    expect(isValidZone(null)).toBe(false);
    expect(isValidZone(1)).toBe(false);
  });
});

describe('formatLocal', () => {
  it('shows the bare time when the zone is the current zone', () => {
    expect(formatLocal('2027-03-12T14:05', 'Europe/Lisbon', { currentZone: 'Europe/Lisbon' })).toBe('14:05');
  });

  it('adds the zone abbreviation when the zone is not the current zone', () => {
    expect(formatLocal('2027-03-12T14:05', 'Europe/Lisbon', { currentZone: 'Asia/Tokyo' })).toMatch(/^14:05 \S+$/);
  });

  it('adds the abbreviation when no current zone is given', () => {
    expect(formatLocal('2027-03-12T14:05', 'Asia/Tokyo')).toMatch(/^14:05 \S+$/);
  });

  it('picks the abbreviation in force on that date (summer time)', () => {
    expect(formatLocal('2027-01-12T09:30', 'Europe/London', { currentZone: 'UTC' })).toBe('09:30 GMT');
    expect(formatLocal('2027-07-12T09:30', 'Europe/London', { currentZone: 'UTC' })).toBe('09:30 BST');
  });

  it('accepts seconds on the local time (as PostgreSQL returns it)', () => {
    expect(formatLocal('2027-03-12T14:05:00', 'UTC', { currentZone: 'UTC' })).toBe('14:05');
  });
});
