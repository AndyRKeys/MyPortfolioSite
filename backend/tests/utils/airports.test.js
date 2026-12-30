/**
 * The vendored airport table (#731, #766): IATA code → name, place, map point
 * and IANA zone, from mwgg/Airports (backend/data/airports.json).
 */
import { describe, it, expect, vi } from 'vitest';
import { readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { lookupAirport, zoneForCity, zoneForCountry, countryCode, airportCodeForName, airportCodeForCity, airportNamePrinted } from '../../utils/airports.js';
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
    ['OUI', 'Europe/Paris'],       // upstream's Laos record is stale: OUI is now Ouessant (scripts/data/airport-overrides.json)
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

  // The accuracy audit's corrections (scripts/data/airport-overrides.json, 2026-12-30)
  it.each([
    ['ETM', { tz: 'Asia/Jerusalem', country: 'IL' }],       // upstream: Asia/Amman, a different clock
    ['UDJ', { tz: 'Europe/Kyiv', country: 'UA' }],          // upstream: Europe/Bratislava
    ['HUL', { tz: 'America/New_York', country: 'US' }],     // upstream: America/Moncton
    ['IXN', { tz: 'Asia/Kolkata', country: 'IN' }],         // upstream: Asia/Dhaka
    ['ARI', { tz: 'America/Santiago', country: 'CL' }],     // upstream: America/Lima
    ['PRN', { country: 'XK', tz: 'Europe/Belgrade' }],      // upstream: 'KS', not a code
    ['MLH', { country: 'FR', tz: 'Europe/Paris' }],         // EuroAirport is on French soil (same clock as Zurich)
    ['HEW', { country: 'CN', tz: 'Asia/Shanghai', name: 'Dongyang Hengdian General Airport' }],   // was Athens Hellinikon
    ['NAG', { city: 'Nagpur' }],                            // upstream: 'Naqpur'
  ])('%s is corrected', (code, want) => {
    expect(lookupAirport(code)).toMatchObject(want);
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

// ── Names and cities to codes (PR #764: the airport-code part of #770)

describe('airportCodeForName', () => {
  it.each([
    ['Abu Dhabi International Airport', 'AUH'],
    ['abu dhabi international', 'AUH'],
    ['Abu Dhabi Intl', 'AUH'],
    ['ABU DHABI INTERNATIONAL AIRPORT (AUH)', 'AUH'],
    ['London Heathrow Airport', 'LHR'],
    ['London Heathrow', 'LHR'],
  ])('%s → %s', (name, code) => {
    expect(airportCodeForName(name)).toBe(code);
  });

  it('a short name is tried with the city in front: Heathrow in London', () => {
    expect(airportCodeForName('Heathrow', 'London')).toBe('LHR');
    expect(airportCodeForName('Heathrow Airport', 'London, UK')).toBe('LHR');
  });

  it('two airports of one name: only within the country given', () => {
    expect(airportCodeForName('Faro Airport')).toBeNull();            // Portugal and Yukon
    expect(airportCodeForName('Faro Airport', null, 'PT')).toBe('FAO');
    expect(airportCodeForName('Faro Airport', null, 'Portugal')).toBe('FAO');
  });

  it('a name that is only a city\'s needs the airport\'s whole name, never a guess', () => {
    expect(airportCodeForName('London Airport')).toBeNull();          // the table's name for London, Ontario
    expect(airportCodeForName('London Airport', null, 'GB')).toBeNull();
    expect(airportCodeForName('London Airport', null, 'CA')).toBe('YXU');
    expect(airportCodeForName('Abu Dhabi')).toBeNull();
  });

  it.each([
    ['a city alone', 'London'], ['a word only', 'Airport'], ['a made-up airport', 'Sampleville Airport'],
    ['empty', ''], ['null', null], ['a number', 7],
  ])('%s → null', (_, name) => {
    expect(airportCodeForName(name)).toBeNull();
  });
});

describe('airportCodeForCity', () => {
  it('a city with one airport in its country gives it', () => {
    expect(airportCodeForCity('Hanoi', 'VN')).toBe('HAN');
    expect(airportCodeForCity('Funchal', 'Portugal')).toBe('FNC');
    expect(airportCodeForCity('Faro', 'PT')).toBe('FAO');   // Faro, Yukon is in Canada
  });

  it('never guesses between several airports', () => {
    expect(airportCodeForCity('London', 'GB')).toBeNull();
    expect(airportCodeForCity('Abu Dhabi', 'AE')).toBeNull();
    expect(airportCodeForCity('Bangkok', 'TH')).toBeNull();
  });

  it('with no country, only a city with one airport anywhere', () => {
    expect(airportCodeForCity('Hanoi')).toBe('HAN');
    expect(airportCodeForCity('Faro')).toBeNull();          // Portugal and Canada
  });

  it.each([
    ['an unknown city', 'Sampleville', 'GB'], ['an unknown country', 'Hanoi', 'Narnia'], ['no city', null, 'VN'], ['empty', '', 'VN'],
  ])('%s → null', (_, city, country) => {
    expect(airportCodeForCity(city, country)).toBeNull();
  });
});

describe('airportNamePrinted', () => {
  it('whether the table name of a code is printed in the text, without case or accents', () => {
    expect(airportNamePrinted('AUH', 'Arriving at ABU DHABI INTERNATIONAL AIRPORT, Terminal A')).toBe(true);
    expect(airportNamePrinted('AUH', 'Arriving in Abu Dhabi')).toBe(false);
    expect(airportNamePrinted('QQQ', 'QQQ')).toBe(false);
    expect(airportNamePrinted('LHR', null)).toBe(false);
  });
});

describe('countryCode', () => {
  it.each([
    ['VN', 'VN'], [' vn ', 'VN'], ['Vietnam', 'VN'], ['Viet Nam', 'VN'], ['viet nam', 'VN'],
    ['Laos', 'LA'], ['United Kingdom', 'GB'], ['UK', 'GB'], ['England', 'GB'], ['USA', 'US'],
    ['United States of America', 'US'], ['Thailand', 'TH'], ['Côte d’Ivoire', 'CI'], ['Czech Republic', 'CZ'],
    // everyday names (the audit's list) and the runtime's '&', 'St.' and '(…)' spellings
    ['Hong Kong', 'HK'], ['Macau', 'MO'], ['Macao', 'MO'], ['Myanmar', 'MM'], ['Burma', 'MM'], ['Myanmar (Burma)', 'MM'],
    ['DR Congo', 'CD'], ['DRC', 'CD'], ['Democratic Republic of the Congo', 'CD'], ['Congo', 'CG'], ['Republic of the Congo', 'CG'],
    ['Cabo Verde', 'CV'], ['East Timor', 'TL'], ['Kosovo', 'XK'], ['Korea', 'KR'], ['US Virgin Islands', 'VI'], ['St Barts', 'BL'],
    ['Bosnia and Herzegovina', 'BA'], ['Bosnia & Herzegovina', 'BA'], ['Trinidad and Tobago', 'TT'], ['Antigua & Barbuda', 'AG'],
    ['Saint Lucia', 'LC'], ['St. Lucia', 'LC'], ['St Kitts and Nevis', 'KN'], ['Saint Vincent and the Grenadines', 'VC'],
    ['Sao Tome and Principe', 'ST'], ['Turks and Caicos Islands', 'TC'],
    ['The Bahamas', 'BS'], ['the Gambia', 'GM'], ['The Netherlands', 'NL'], ['Republic of Ireland', 'IE'],
    ['Brunei Darussalam', 'BN'], ['Russian Federation', 'RU'], ['Syrian Arab Republic', 'SY'],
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

  it('reads St. and St as Saint; New York City and Ho Chi Minh by alias', () => {
    expect(zoneForCity('St. Petersburg', 'RU')).toBe('Europe/Moscow');
    expect(zoneForCity('Saint Petersburg', 'RU')).toBe('Europe/Moscow');
    expect(zoneForCity('St Petersburg', 'Russia')).toBe('Europe/Moscow');
    expect(zoneForCity('New York City', 'US')).toBe('America/New_York');
    expect(zoneForCity('Ho Chi Minh', 'VN')).toBe('Asia/Ho_Chi_Minh');
  });

  it('never drops a trailing City: Boulder City is not Boulder, Haines City is not Haines', () => {
    expect(zoneForCity('Boulder', 'US')).toBe('America/Denver');
    expect(zoneForCity('Boulder City', 'US')).toBe('America/Los_Angeles');
    expect(zoneForCity('Atlantic City', 'US')).toBe('America/New_York');   // not Atlantic, Iowa
    // Haines City, Florida and Temple City, California have no airport of their own:
    // never Haines, Alaska or Temple, Texas
    expect(['America/Juneau', 'America/Anchorage', 'America/Chicago']).not.toContain(zoneForCity('Haines City', 'US'));
    expect(['America/Juneau', 'America/Anchorage', 'America/Chicago']).not.toContain(zoneForCity('Temple City', 'US'));
    expect(zoneForCity('Haines City', 'US')).toBeNull();
    expect(zoneForCity('Temple City', 'US')).toBeNull();
  });

  it('knows common old names and exonyms, both ways', () => {
    expect(zoneForCity('Kiev', 'UA')).toBe('Europe/Kyiv');
    expect(zoneForCity('Kyiv', 'UA')).toBe('Europe/Kyiv');
    expect(zoneForCity('Bangalore', 'IN')).toBe('Asia/Kolkata');
    expect(zoneForCity('Bengaluru', 'IN')).toBe('Asia/Kolkata');
    expect(zoneForCity('Bombay', 'IN')).toBe('Asia/Kolkata');
    expect(zoneForCity('Delhi', 'IN')).toBe('Asia/Kolkata');
    expect(zoneForCity('Saigon', 'VN')).toBe('Asia/Ho_Chi_Minh');
    expect(zoneForCity('Peking', 'CN')).toBe('Asia/Shanghai');
    expect(zoneForCity('Chattogram', 'BD')).toBe('Asia/Dhaka');
    expect(zoneForCity('Nagpur', 'IN')).toBe('Asia/Kolkata');   // the table's label was 'Naqpur'
  });

  it('matches a label written "Town-Some Island", never by dropping a plain " Island"', () => {
    expect(zoneForCity('Bandung', 'ID')).toBe('Asia/Jakarta');             // the table: 'Bandung-Java Island'
    expect(zoneForCity('Bandung-Java Island', 'ID')).toBe('Asia/Jakarta');
    expect(zoneForCity('Palembang', 'Indonesia')).toBe('Asia/Jakarta');    // 'Palembang-Sumatra Island'
    expect(zoneForCity('Semarang-Java Island', 'ID')).toBe('Asia/Jakarta');
    // Bainbridge Island, Washington is not Bainbridge, Georgia
    expect(zoneForCity('Bainbridge Island', 'US')).not.toBe('America/New_York');
  });

  it('Kochi is Cochin only in India: Kōchi, Japan exists', () => {
    expect(zoneForCity('Kochi', 'IN')).toBe('Asia/Kolkata');
    expect(zoneForCity('Kochi')).not.toBe('Asia/Kolkata');
    expect(zoneForCity('Kochi', 'JP')).not.toBe('Asia/Kolkata');
  });

  it('splits a label on " / "', () => {
    expect(zoneForCity('La Paz', 'BO')).toBe('America/La_Paz');             // the table: 'La Paz / El Alto'
    expect(zoneForCity('El Alto', 'BO')).toBe('America/La_Paz');
    expect(zoneForCity('La Paz / El Alto', 'BO')).toBe('America/La_Paz');   // the whole label still works
    expect(zoneForCity('La Paz')).toBeNull();                               // two clocks: Bolivia and Mexico
    expect(zoneForCity('La Paz', 'MX')).toBe('America/Mazatlan');           // La Paz, Baja California Sur
  });

  it.each([['Nowhere Town', 'GB'], ['', 'GB'], [null, 'GB'], [42, 'GB'], ['London', 'Narnia'], ['Island', 'ID'], ['St.', 'GB']])('%j, %j → null', (city, country) => {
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

  it('Antarctica → null: the table only has airports on Chilean bases, but its stations keep many clocks', () => {
    expect(zoneForCountry('AQ')).toBeNull();
    expect(zoneForCountry('Antarctica')).toBeNull();
  });

  it('China → Asia/Shanghai: Xinjiang\'s airports, tickets and timetables keep Beijing time', () => {
    expect(zoneForCountry('CN')).toBe('Asia/Shanghai');
  });

  it.each([
    ['IN', 'Asia/Kolkata'], ['BO', 'America/La_Paz'], ['IL', 'Asia/Jerusalem'], ['AF', 'Asia/Kabul'],
    ['MR', 'Africa/Nouakchott'], ['SR', 'America/Paramaribo'], ['VE', 'America/Caracas'],
  ])('%s keeps one clock once its misfiled airports are corrected → %s', (country, tz) => {
    expect(zoneForCountry(country)).toBe(tz);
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

  // scripts/ is outside backend/: the deploy runs this suite in the backend
  // container, where it is absent, so these two skip there (they run in CI
  // and in a full checkout)
  it.skipIf(!scriptFile('zone.tab'))('every zone is one of its country\'s (tzdata zone.tab), except the airports the refresh listed as kept', () => {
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

  it.skipIf(!scriptFile('airport-overrides.json'))('every correction in scripts/data/airport-overrides.json is applied, each with a valid zone and a reason', () => {
    const overrides = JSON.parse(readFileSync(scriptFile('airport-overrides.json'), 'utf8'));
    const table = JSON.parse(readFileSync(dataFile('airports.json'), 'utf8'));
    const source = JSON.parse(readFileSync(dataFile('airports.source.json'), 'utf8'));
    const entries = Object.entries(overrides);
    expect(entries.length).toBeGreaterThan(90);
    expect(source.overrides).toMatchObject({ file: 'scripts/data/airport-overrides.json', count: entries.length });
    const notApplied = [];
    for (const [code, { why, ...fields }] of entries) {
      expect(typeof why === 'string' && why.length > 10, `${code} has a reason`).toBe(true);
      if (fields.tz !== undefined) expect(isValidZone(fields.tz) && canonicalZone(fields.tz) === fields.tz, `${code} ${fields.tz}`).toBe(true);
      // a country change may move a same-clock zone to the new country's (MLH: Zurich → Paris)
      const { tz, ...rest } = fields;
      if (!table[code] || !Object.entries(rest).every(([k, v]) => table[code][k] === v) || (tz && table[code].tz !== tz)) notApplied.push(code);
    }
    expect(notApplied).toEqual([]);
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
  const ZONES = '# sample\nVN\t+1045+10640\tAsia/Ho_Chi_Minh\nIL\t+314650+0351326\tAsia/Jerusalem\nUS\t+404251-0740023\tAmerica/New_York\nUS\t+421953-0830245\tAmerica/Detroit\n'
    + 'AQ\t-6448-06406\tAntarctica/Palmer\nAQ\t-673405-0680800\tAntarctica/Rothera\nCU\t+2308-08222\tAmerica/Havana\n';
  const entry = (country, tz) => ({ name: 'Sample Airport', city: 'Sampletown', country, lat: 1, lon: 1, tz });

  it.skipIf(!script)('moves a same-clock neighbour zone to the country\'s, keeps one when several fit', async () => {
    const { parseZoneTab, fileUnderCountryZones } = await import(script);
    const table = new Map([
      ['QQA', entry('VN', 'Asia/Bangkok')], ['QQC', entry('US', 'America/Toronto')], ['QQD', entry('US', 'America/New_York')],
      ['QQE', entry('VN', 'Asia/Ho_Chi_Minh')], ['QQF', entry('ZZ', 'Asia/Tokyo')], ['QQG', entry('AQ', 'America/Punta_Arenas')],
    ]);
    const { moved, kept, unchecked } = fileUnderCountryZones(table, parseZoneTab(ZONES));
    expect(table.get('QQA').tz).toBe('Asia/Ho_Chi_Minh');
    expect(table.get('QQC').tz).toBe('America/New_York');   // Detroit is on the same clock too, but has no airports here
    expect(table.get('QQF').tz).toBe('Asia/Tokyo');         // a country zone.tab doesn't list: left alone, and listed
    expect(unchecked).toEqual([{ country: 'ZZ', airports: ['QQF'] }]);
    expect(moved.map((m) => m.iata).sort()).toEqual(['QQA', 'QQC']);
    // Punta Arenas keeps the clock of two Antarctic zones, neither used: same clock, so kept and listed
    expect(kept).toEqual([{ iata: 'QQG', country: 'AQ', tz: 'America/Punta_Arenas', reason: 'several-zones-fit' }]);
  });

  it.skipIf(!script)('fails on a zone on another clock than its country\'s, unless an override set it', async () => {
    const { parseZoneTab, fileUnderCountryZones } = await import(script);
    const zones = parseZoneTab(ZONES);
    const table = () => new Map([['QQB', entry('IL', 'Asia/Amman')], ['QQH', entry('US', 'America/Chicago')], ['QQE', entry('VN', 'Asia/Ho_Chi_Minh')]]);
    expect(() => fileUnderCountryZones(table(), zones)).toThrow(/QQB \(IL\): Asia\/Amman.*QQH \(US\): America\/Chicago/s);
    expect(() => fileUnderCountryZones(table(), zones, new Set(['QQB']))).toThrow(/QQH/);
    // an override's zone is never moved, even on the same clock in January and July (Guantánamo Bay)
    const covered = new Map([['QQB', entry('IL', 'Asia/Amman')], ['QQI', entry('CU', 'America/New_York')]]);
    const { moved, kept } = fileUnderCountryZones(covered, zones, new Set(['QQB', 'QQI']));
    expect(moved).toEqual([]);
    expect(covered.get('QQI').tz).toBe('America/New_York');
    expect(kept).toEqual([
      { iata: 'QQB', country: 'IL', tz: 'Asia/Amman', reason: 'override' },
      { iata: 'QQI', country: 'CU', tz: 'America/New_York', reason: 'override' },
    ]);
  });
});

describe('the refresh script\'s overrides', () => {
  const script = scriptFile('update-airports.mjs');
  const base = () => new Map([
    ['QQA', { name: 'Old Airport', city: 'Oldtown', country: 'IL', lat: 1, lon: 1, tz: 'Asia/Amman' }],
    ['QQB', { name: 'Other Airport', city: 'Othertown', country: 'VN', lat: 2, lon: 2, tz: 'Asia/Ho_Chi_Minh' }],
  ]);

  it.skipIf(!script)('replaces only the fields given, and lists what changed', async () => {
    const { parseOverrides, applyOverrides } = await import(script);
    const table = base();
    const overrides = parseOverrides(JSON.stringify({
      QQA: { tz: 'Asia/Jerusalem', why: 'Sample: Israel keeps Jerusalem time' },
      QQB: { name: 'New  Airport', city: 'Newtown', country: 'LA', lat: -3.5, lon: 102.25, tz: 'Asia/Vientiane', why: 'Sample: code reassigned' },
    }));
    const applied = applyOverrides(table, overrides);
    expect(table.get('QQA')).toEqual({ name: 'Old Airport', city: 'Oldtown', country: 'IL', lat: 1, lon: 1, tz: 'Asia/Jerusalem' });
    expect(table.get('QQB')).toEqual({ name: 'New Airport', city: 'Newtown', country: 'LA', lat: -3.5, lon: 102.25, tz: 'Asia/Vientiane' });
    expect(applied).toEqual([{ iata: 'QQA', fields: ['tz'] }, { iata: 'QQB', fields: ['name', 'city', 'country', 'lat', 'lon', 'tz'] }]);
  });

  it.skipIf(!script)('fails when a code is not in the input', async () => {
    const { parseOverrides, applyOverrides } = await import(script);
    const overrides = parseOverrides(JSON.stringify({ QQZ: { tz: 'Asia/Tokyo', why: 'Sample: not there' } }));
    expect(() => applyOverrides(base(), overrides)).toThrow(/QQZ.*not in the input/);
  });

  it.skipIf(!script)('fails on a bad override, naming each problem', async () => {
    const { parseOverrides } = await import(script);
    const bad = (o) => () => parseOverrides(JSON.stringify(o));
    expect(bad({ QQA: { tz: 'Mars/Olympus', why: 'x' } })).toThrow(/QQA.*tz/);
    expect(bad({ QQA: { tz: 'Asia/Saigon', why: 'Sample: old name' } })).toThrow(/QQA.*tz.*Asia\/Ho_Chi_Minh/);
    expect(bad({ QQA: { lat: 91, why: 'Sample' } })).toThrow(/QQA.*lat/);
    expect(bad({ QQA: { lon: -180.5, why: 'Sample' } })).toThrow(/QQA.*lon/);
    expect(bad({ QQA: { lat: '10', why: 'Sample' } })).toThrow(/QQA.*lat/);
    expect(bad({ QQA: { country: 'Israel', why: 'Sample' } })).toThrow(/QQA.*country/);
    expect(bad({ QQA: { tz: 'Asia/Tokyo' } })).toThrow(/QQA.*why/);
    expect(bad({ QQA: { why: 'Sample: nothing to change' } })).toThrow(/QQA.*no field/);
    expect(bad({ QQA: { colour: 'red', why: 'Sample' } })).toThrow(/QQA.*colour/);
    expect(bad({ qqa: { tz: 'Asia/Tokyo', why: 'Sample' } })).toThrow(/qqa/);
    expect(bad([])).toThrow(/object/);
    expect(bad({ QQA: { lat: 10, why: 'Sample: half a point' } })).toThrow(/QQA.*lat and lon together/);
    expect(bad({ QQA: { lon: 10, why: 'Sample: half a point' } })).toThrow(/QQA.*lat and lon together/);
    expect(() => parseOverrides('not json')).toThrow();
    // JSON.parse keeps the last of two equal keys silently: a duplicate code fails instead
    expect(() => parseOverrides('{"QQA": {"tz": "Asia/Tokyo", "why": "a"},\n "QQB": {"tz": "Asia/Tokyo", "why": "b"},\n "QQA": {"tz": "Asia/Seoul", "why": "c"}}'))
      .toThrow(/duplicate.*QQA/);
    // equal keys inside different entries, and a code inside a string, are not duplicates
    expect(Object.keys(parseOverrides('{"QQA": {"tz": "Asia/Tokyo", "why": "see \\"QQB\\": {"}, "QQB": {"tz": "Asia/Tokyo", "why": "b"}}'))).toEqual(['QQA', 'QQB']);
  });

  it.skipIf(!script)('the overrides file in the repo parses', async () => {
    const { parseOverrides } = await import(script);
    const overrides = parseOverrides(readFileSync(scriptFile('airport-overrides.json'), 'utf8'));
    expect(Object.keys(overrides).length).toBeGreaterThan(90);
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
