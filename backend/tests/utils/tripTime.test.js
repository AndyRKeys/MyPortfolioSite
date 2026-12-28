import { describe, it, expect } from 'vitest';
import { isValidZone, canonicalZone, formatLocal, localInstant } from '../../utils/tripTime.js';

describe('canonicalZone', () => {
  it.each([
    ['europe/london', 'Europe/London'],
    ['Europe/London', 'Europe/London'],
    ['AMERICA/NEW_YORK', 'America/New_York'],
    ['UTC', 'UTC'],
  ])('%s → %s', (zone, want) => {
    expect(canonicalZone(zone)).toBe(want);
  });

  // The runtime's ICU names some zones by their old spelling; the stored name is IANA's
  it.each([
    ['Asia/Saigon', 'Asia/Ho_Chi_Minh'],
    ['Asia/Ho_Chi_Minh', 'Asia/Ho_Chi_Minh'],
    ['asia/ho_chi_minh', 'Asia/Ho_Chi_Minh'],
    ['Asia/Calcutta', 'Asia/Kolkata'],
    ['Asia/Rangoon', 'Asia/Yangon'],
    ['Asia/Katmandu', 'Asia/Kathmandu'],
    ['Europe/Kiev', 'Europe/Kyiv'],
    ['Europe/Kyiv', 'Europe/Kyiv'],
    ['America/Buenos_Aires', 'America/Argentina/Buenos_Aires'],
    ['America/Godthab', 'America/Nuuk'],
    ['Pacific/Enderbury', 'Pacific/Kanton'],
    ['Asia/Vientiane', 'Asia/Vientiane'],   // a zone of its own, not renamed
    ['Europe/Bratislava', 'Europe/Bratislava'],
  ])('old spelling %s → %s', (zone, want) => {
    expect(canonicalZone(zone)).toBe(want);
  });

  it('every zone the runtime knows has one stable, valid stored name', () => {
    const unstable = Intl.supportedValuesOf('timeZone').filter((z) => {
      const c = canonicalZone(z);
      return !isValidZone(c) || canonicalZone(c) !== c;
    });
    expect(unstable).toEqual([]);
  });
});

describe('localInstant', () => {
  it('the UTC instant a local time in a zone means, in ms', () => {
    expect(localInstant('2027-01-12T09:30', 'Europe/London')).toBe(Date.UTC(2027, 0, 12, 9, 30));
    expect(localInstant('2027-07-12T09:30', 'Europe/London')).toBe(Date.UTC(2027, 6, 12, 8, 30));
    expect(localInstant('2027-07-12T09:30', 'Asia/Tokyo')).toBe(Date.UTC(2027, 6, 12, 0, 30));
  });

  it.each([
    ['not a time', 'x', 'UTC'], ['an impossible date', '2027-02-30T10:00', 'UTC'],
    ['a bad zone', '2027-01-12T09:30', 'Mars/Base'], ['no zone', '2027-01-12T09:30', undefined],
  ])('%s → null', (_, local, zone) => {
    expect(localInstant(local, zone)).toBeNull();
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
