/**
 * The vendored airport table (#731, #766): IATA code → name, place, map point
 * and IANA zone, from mwgg/Airports (backend/data/airports.json).
 */
import { describe, it, expect, vi } from 'vitest';
import { readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { lookupAirport, zoneForCity, zoneForCountry, countryCode } from '../../utils/airports.js';
import { isValidZone, canonicalZone } from '../../utils/tripTime.js';

const dataFile = (name) => fileURLToPath(new URL(`../../data/${name}`, import.meta.url));
// scripts/ sits beside backend/ in a clone, and is mounted at /app/scripts in the container
const scriptFile = (name) => [`../../../scripts/data/${name}`, `../../scripts/data/${name}`]
  .map((rel) => fileURLToPath(new URL(rel, import.meta.url))).find((f) => existsSync(f));

describe('lookupAirport', () => {
  it.each([
    ['AUH', 'Asia/Dubai'],
    ['LHR', 'Europe/London'],
    ['JFK', 'America/New_York'],
    ['NRT', 'Asia/Tokyo'],
    ['DXB', 'Asia/Dubai'],
    ['SIN', 'Asia/Singapore'],
    ['SGN', 'Asia/Ho_Chi_Minh'],   // upstream says Asia/Saigon: stored by its current IANA name
    ['VTE', 'Asia/Vientiane'],
    ['HAN', 'Asia/Ho_Chi_Minh'],   // upstream files it under Asia/Bangkok (same clock): stored under its country's zone
    ['HPH', 'Asia/Ho_Chi_Minh'],
    ['OUI', 'Asia/Vientiane'],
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

// ── Places to zones

describe('countryCode', () => {
  it.each([
    ['VN', 'VN'], [' vn ', 'VN'], ['Vietnam', 'VN'], ['Viet Nam', 'VN'], ['viet nam', 'VN'],
    ['Laos', 'LA'], ['United Kingdom', 'GB'], ['UK', 'GB'], ['England', 'GB'], ['USA', 'US'],
    ['United States of America', 'US'], ['Thailand', 'TH'], ['Côte d’Ivoire', 'CI'], ['Czech Republic', 'CZ'],
  ])('%j → %s', (input, want) => {
    expect(countryCode(input)).toBe(want);
  });

  it.each([['nowhere land'], [''], ['  '], ['ZZ'], [null], [42], [{ code: 'GB' }]])('%j → null', (input) => {
    expect(countryCode(input)).toBeNull();
  });
});

describe('zoneForCity', () => {
  it('a city with one airport in that country → its zone, by the current IANA name', () => {
    expect(zoneForCity('Ho Chi Minh City', 'VN')).toBe('Asia/Ho_Chi_Minh');
  });

  it('ignores case, accents and spacing, and takes a country name', () => {
    expect(zoneForCity('  ho chi minh   CITY ', 'Vietnam')).toBe('Asia/Ho_Chi_Minh');
    expect(zoneForCity('Castellon', 'ES')).toBe('Europe/Madrid');           // the table spells it Castellón
    expect(zoneForCity('Van Don', 'VN')).toBe(zoneForCity('Vân Đồn', 'VN'));
    expect(zoneForCity('Van Don', 'VN')).not.toBeNull();
  });

  it('a city and its airport code give the same zone', () => {
    expect(zoneForCity('Hanoi', 'VN')).toBe(lookupAirport('HAN').tz);
    expect(zoneForCity('Hanoi', 'VN')).toBe('Asia/Ho_Chi_Minh');
  });

  it('several airports that agree → their zone', () => {
    expect(zoneForCity('London', 'GB')).toBe('Europe/London');
    expect(zoneForCity('Bangkok', 'TH')).toBe('Asia/Bangkok');
  });

  it('takes the part before a comma when the whole text is not a city', () => {
    expect(zoneForCity('Vientiane, Laos', 'LA')).toBe('Asia/Vientiane');
  });

  it('several airports in different zones with no clear majority → null', () => {
    // Columbus, US: airports in New York, Chicago and Indianapolis time
    expect(zoneForCity('Columbus', 'US')).toBeNull();
  });

  it('a clear majority wins', () => {
    // Marshall, US: three airports in Chicago time, one in Anchorage time
    expect(zoneForCity('Marshall', 'US')).toBe('America/Chicago');
  });

  it('only within the country given', () => {
    expect(zoneForCity('London', 'CA')).toBe('America/Toronto');   // London, Ontario
    expect(zoneForCity('Hanoi', 'TH')).toBeNull();
    expect(zoneForCity('Bangkok', 'VN')).toBeNull();
  });

  it('no country: only when every airport of that name, in any country, agrees', () => {
    expect(zoneForCity('Vientiane')).toBe('Asia/Vientiane');
    expect(zoneForCity('London')).toBeNull();                // London in GB, CA and the US
  });

  it.each([['Nowhere Town', 'GB'], ['', 'GB'], [null, 'GB'], [42, 'GB'], ['London', 'Narnia']])('%j, %j → null', (city, country) => {
    expect(zoneForCity(city, country)).toBeNull();
  });
});

describe('zoneForCountry', () => {
  it('a country whose airports all share one zone → that zone', () => {
    expect(zoneForCountry('GB')).toBe('Europe/London');
    expect(zoneForCountry('Thailand')).toBe('Asia/Bangkok');
    expect(zoneForCountry('KH')).toBe('Asia/Phnom_Penh');
  });

  it('zones that keep the same clock all year count as one: the most common, by its current name', () => {
    expect(zoneForCountry('VN')).toBe('Asia/Ho_Chi_Minh');
    expect(zoneForCountry('Laos')).toBe('Asia/Vientiane');
  });

  it('a country with several clocks → null', () => {
    expect(zoneForCountry('US')).toBeNull();
    expect(zoneForCountry('AU')).toBeNull();
  });

  it.each([['Narnia'], [''], [null], ['QQ']])('%j → null', (country) => {
    expect(zoneForCountry(country)).toBeNull();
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

  it('every zone is one of its country\'s (tzdata zone.tab), except the airports the refresh listed as kept', () => {
    const zoneTab = scriptFile('zone.tab');
    expect(zoneTab).toBeTruthy();
    const own = new Map();
    for (const line of readFileSync(zoneTab, 'utf8').split('\n')) {
      const [country, , tz] = line.split('\t');
      if (line.startsWith('#') || !tz || !isValidZone(tz)) continue;
      if (!own.has(country)) own.set(country, new Set());
      own.get(country).add(canonicalZone(tz));
    }
    const table = JSON.parse(readFileSync(dataFile('airports.json'), 'utf8'));
    const source = JSON.parse(readFileSync(dataFile('airports.source.json'), 'utf8'));
    const odd = Object.entries(table).filter(([, a]) => own.has(a.country) && !own.get(a.country).has(a.tz)).map(([code]) => code);
    expect(odd.sort()).toEqual([...source.zones.kept].sort());
    expect(source.zones).toMatchObject({ zone_tab: 'scripts/data/zone.tab', tzdata: expect.stringMatching(/^\d{4}[a-z]$/), moved: expect.any(Number) });
  });

  it('records its source, commit and count', () => {
    const source = JSON.parse(readFileSync(dataFile('airports.source.json'), 'utf8'));
    const table = JSON.parse(readFileSync(dataFile('airports.json'), 'utf8'));
    expect(source).toMatchObject({ source: 'https://github.com/mwgg/Airports', commit: expect.stringMatching(/^[0-9a-f]{40}$/) });
    expect(source.records).toBe(Object.keys(table).length);
    expect(readFileSync(dataFile('airports.LICENSE'), 'utf8')).toMatch(/MIT License[\s\S]*Copyright \(c\) 2014 mwgg/);
  });
});

describe('an old zone name in the file', () => {
  it('is given by its current IANA name, by lookup, city and country', async () => {
    vi.resetModules();
    const body = JSON.stringify({
      QQA: { name: 'Sample Airport', city: 'Sampletown', country: 'VN', lat: 10, lon: 106, tz: 'Asia/Saigon' },
    });
    const read = vi.fn(() => body);
    vi.doMock('node:fs', () => ({ readFileSync: read, default: { readFileSync: read } }));
    const mod = await import('../../utils/airports.js');
    expect(mod.lookupAirport('QQA').tz).toBe('Asia/Ho_Chi_Minh');
    expect(mod.zoneForCity('Sampletown', 'VN')).toBe('Asia/Ho_Chi_Minh');
    expect(mod.zoneForCountry('VN')).toBe('Asia/Ho_Chi_Minh');
    vi.doUnmock('node:fs');
    vi.resetModules();
  });
});

describe('a city whose airports are on one clock under several names', () => {
  it('counts clocks, not names, then takes the most used name', async () => {
    vi.resetModules();
    const at = (tz) => ({ name: 'Sample Airport', city: 'Sampletown', country: 'VN', lat: 10, lon: 106, tz });
    // two in Ho Chi Minh time, one in Bangkok time (the same clock), one in Tokyo time
    const body = JSON.stringify({ QQA: at('Asia/Ho_Chi_Minh'), QQB: at('Asia/Ho_Chi_Minh'), QQC: at('Asia/Bangkok'), QQD: at('Asia/Tokyo') });
    const read = vi.fn(() => body);
    vi.doMock('node:fs', () => ({ readFileSync: read, default: { readFileSync: read } }));
    const mod = await import('../../utils/airports.js');
    expect(mod.zoneForCity('Sampletown', 'VN')).toBe('Asia/Ho_Chi_Minh');
    vi.doUnmock('node:fs');
    vi.resetModules();
  });
});

describe('the refresh script files airports under their country\'s zones', () => {
  const script = scriptFile('update-airports.mjs');
  it.skipIf(!script)('moves a same-clock neighbour zone to the country\'s, keeps a different clock', async () => {
    const { parseZoneTab, fileUnderCountryZones } = await import(script);
    const zones = parseZoneTab('# sample\nVN\t+1045+10640\tAsia/Ho_Chi_Minh\nIL\t+314650+0351326\tAsia/Jerusalem\nUS\t+404251-0740023\tAmerica/New_York\nUS\t+421953-0830245\tAmerica/Detroit\n');
    const entry = (country, tz) => ({ name: 'Sample Airport', city: 'Sampletown', country, lat: 1, lon: 1, tz });
    const table = new Map([
      ['QQA', entry('VN', 'Asia/Bangkok')], ['QQB', entry('IL', 'Asia/Amman')],
      ['QQC', entry('US', 'America/Toronto')], ['QQD', entry('US', 'America/New_York')],
      ['QQE', entry('VN', 'Asia/Ho_Chi_Minh')], ['QQF', entry('ZZ', 'Asia/Tokyo')],
    ]);
    const { moved, kept } = fileUnderCountryZones(table, zones);
    expect(table.get('QQA').tz).toBe('Asia/Ho_Chi_Minh');
    expect(table.get('QQC').tz).toBe('America/New_York');   // Detroit is on the same clock too, but has no airports here
    expect(table.get('QQB').tz).toBe('Asia/Amman');         // Jordan's clock isn't Israel's: kept, listed
    expect(table.get('QQF').tz).toBe('Asia/Tokyo');         // a country zone.tab doesn't list: left alone
    expect(moved.map((m) => m.iata).sort()).toEqual(['QQA', 'QQC']);
    expect(kept).toEqual([{ iata: 'QQB', country: 'IL', tz: 'Asia/Amman', reason: 'no-zone-on-that-clock' }]);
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
    const { zoneForCity: city, zoneForCountry: country } = await import('../../utils/airports.js');
    expect(city('London', 'GB')).toBeNull();
    expect(country('GB')).toBeNull();
    expect(read).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toMatch(/^\[airports\] table not loaded — err=\w+; flights keep the email\/model zones$/);
    vi.doUnmock('node:fs');
    vi.doUnmock('../../utils/logger.js');
    vi.resetModules();
  });
});
