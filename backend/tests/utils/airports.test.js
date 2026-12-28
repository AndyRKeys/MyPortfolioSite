/**
 * The vendored airport table (#731, #766): IATA code → name, place, map point
 * and IANA zone, from mwgg/Airports (backend/data/airports.json).
 */
import { describe, it, expect, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { lookupAirport } from '../../utils/airports.js';
import { isValidZone, canonicalZone } from '../../utils/tripTime.js';

const dataFile = (name) => fileURLToPath(new URL(`../../data/${name}`, import.meta.url));

describe('lookupAirport', () => {
  it.each([
    ['AUH', 'Asia/Dubai'],
    ['LHR', 'Europe/London'],
    ['JFK', 'America/New_York'],
    ['NRT', 'Asia/Tokyo'],
    ['DXB', 'Asia/Dubai'],
    ['SIN', 'Asia/Singapore'],
  ])('%s is in %s', (code, tz) => {
    expect(lookupAirport(code)).toMatchObject({ iata: code, tz });
  });

  it('gives the name, city, country and map point', () => {
    const auh = lookupAirport('AUH');
    expect(auh).toEqual({
      iata: 'AUH', name: expect.stringContaining('Abu Dhabi'), city: 'Abu Dhabi', country: 'AE',
      lat: expect.any(Number), lon: expect.any(Number), tz: 'Asia/Dubai',
    });
    expect(auh.lat).toBeCloseTo(24.43, 1);
    expect(auh.lon).toBeCloseTo(54.65, 1);
  });

  it('trims and upper-cases the code', () => {
    expect(lookupAirport(' auh ')).toMatchObject({ iata: 'AUH' });
    expect(lookupAirport('Lhr')).toMatchObject({ iata: 'LHR' });
  });

  it.each([
    ['empty', ''], ['two letters', 'LH'], ['four letters', 'EGLL'], ['digits', 'A1H'], ['a name', 'Abu Dhabi'],
    ['null', null], ['undefined', undefined], ['a number', 123], ['an object', { iata: 'LHR' }],
    ['a prototype key', 'constructor'], ['__proto__', '__proto__'],
  ])('%s → null', (_, code) => {
    expect(lookupAirport(code)).toBeNull();
  });

  it('a well-formed code that is not in the table → null', () => {
    expect(lookupAirport('QQQ')).toBeNull();
  });

  it('returns a copy, so a caller cannot change the table', () => {
    lookupAirport('LHR').tz = 'Asia/Tokyo';
    expect(lookupAirport('LHR').tz).toBe('Europe/London');
  });
});

describe('the data file', () => {
  it('every entry has a three-letter code, text fields, a map point and a valid zone in canonical form', () => {
    const table = JSON.parse(readFileSync(dataFile('airports.json'), 'utf8'));
    const entries = Object.entries(table);
    expect(entries.length).toBeGreaterThan(5000);
    const bad = entries.filter(([code, a]) => !(
      /^[A-Z]{3}$/.test(code)
      && typeof a.name === 'string' && a.name.length > 0 && a.name.length <= 150
      && typeof a.city === 'string' && a.city.length <= 100
      && /^[A-Z]{2}$/.test(a.country)
      && Number.isFinite(a.lat) && Math.abs(a.lat) <= 90
      && Number.isFinite(a.lon) && Math.abs(a.lon) <= 180
      && isValidZone(a.tz) && canonicalZone(a.tz) === a.tz
    )).map(([code]) => code);
    expect(bad).toEqual([]);
  });

  it('records its source, commit and count', () => {
    const source = JSON.parse(readFileSync(dataFile('airports.source.json'), 'utf8'));
    const table = JSON.parse(readFileSync(dataFile('airports.json'), 'utf8'));
    expect(source).toMatchObject({ source: 'https://github.com/mwgg/Airports', commit: expect.stringMatching(/^[0-9a-f]{40}$/) });
    expect(source.records).toBe(Object.keys(table).length);
    expect(readFileSync(dataFile('airports.LICENSE'), 'utf8')).toMatch(/MIT License[\s\S]*Copyright \(c\) 2014 mwgg/);
  });
});

describe('a missing or broken table', () => {
  it.each([
    ['missing', null],
    ['not JSON', 'not json {'],
    ['not an object', '[1,2,3]'],
  ])('%s: every lookup is null, with one warning and no second read', async (_, body) => {
    vi.resetModules();
    const read = vi.fn(() => {
      if (body === null) throw Object.assign(new Error('ENOENT: no such file'), { code: 'ENOENT' });
      return body;
    });
    vi.doMock('node:fs', () => ({ readFileSync: read, default: { readFileSync: read } }));
    const warn = vi.fn();
    vi.doMock('../../utils/logger.js', () => ({ logger: { info: vi.fn(), warn, error: vi.fn(), debug: vi.fn() } }));
    const { lookupAirport: lookup } = await import('../../utils/airports.js');
    expect(lookup('LHR')).toBeNull();
    expect(lookup('AUH')).toBeNull();
    expect(read).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toMatch(/^\[airports\] table not loaded — err=\w+; flights keep the email\/model zones$/);
    vi.doUnmock('node:fs');
    vi.doUnmock('../../utils/logger.js');
    vi.resetModules();
  });
});
