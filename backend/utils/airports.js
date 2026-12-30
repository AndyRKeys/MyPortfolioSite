/**
 * The airport table (#731, #766): IATA code → name, city, country, map point
 * and IANA zone. Vendored from mwgg/Airports (MIT) in backend/data/airports.json
 * and refreshed with scripts/data/update-airports.mjs, which applies the
 * audited corrections in scripts/data/airport-overrides.json; the source
 * commit is in backend/data/airports.source.json. Read from disk once, on
 * first use.
 *
 * It also places a city or a country in a zone (zoneForCity, zoneForCountry),
 * for an email that names the town but no airport. Every zone handed out is
 * in its current IANA spelling (canonicalZone), even if the file has an old one.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { logger } from './logger.js';
import { isValidZone, canonicalZone, zoneOffsetMs } from './tripTime.js';

const DATA_FILE = fileURLToPath(new URL('../data/airports.json', import.meta.url));

let table = null;
let places = null;

// ── Lookup

// A missing or broken file is never fatal: the table is empty (every lookup
// null, so flights keep the email's or the model's zones), with one warning,
// and the file isn't read again until a restart
function load() {
  if (table) return table;
  try {
    const data = JSON.parse(readFileSync(DATA_FILE, 'utf8'));
    if (data === null || typeof data !== 'object' || Array.isArray(data)) throw new TypeError('not an object');
    table = new Map(Object.entries(data));
  } catch (err) {
    table = new Map();
    logger.warn(`[airports] table not loaded — err=${err?.name ?? 'Error'}; flights keep the email/model zones`);
  }
  return table;
}

// A code as three upper-case letters, or null
export function airportCode(code) {
  if (typeof code !== 'string') return null;
  const c = code.trim().toUpperCase();
  return /^[A-Z]{3}$/.test(c) ? c : null;
}

// A table zone in its current IANA spelling (the file should already be;
// this keeps an old name from a stale file out of bookings). Cached: there
// are only a few hundred zones.
const zoneNames = new Map();
function tableZone(tz) {
  if (!zoneNames.has(tz)) zoneNames.set(tz, isValidZone(tz) ? canonicalZone(tz) : tz);
  return zoneNames.get(tz);
}

// { iata, name, city, country, lat, lon, tz } for a known IATA code (trimmed,
// any case), else null. A copy: the table itself is never handed out.
export function lookupAirport(code) {
  const iata = airportCode(code);
  const airport = iata && load().get(iata);
  return airport ? { iata, ...airport, tz: tableZone(airport.tz) } : null;
}

// ── Places to zones

// Text compared without case, accents or punctuation: 'Vân Đồn' and 'van don' match
const LETTER_FOLDS = { 'đ': 'd', 'ł': 'l', 'ø': 'o', 'æ': 'ae', 'œ': 'oe', 'ß': 'ss', 'ı': 'i', 'þ': 'th', 'ð': 'd' };
function fold(text) {
  return text.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase()
    .replace(/[đłøæœßıþð]/g, (c) => LETTER_FOLDS[c])
    .replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}

// A country name folded, with '&' read as 'and' and 'St.' as 'Saint', and
// without a leading 'the' or any '(…)': ICU writes 'Bosnia & Herzegovina',
// 'St. Lucia' and 'Myanmar (Burma)', a person 'The Gambia'
function countryFold(text) {
  return fold(text.replace(/\([^)]*\)/g, ' ').replace(/&/g, ' and '))
    .replace(/\bst\b/g, 'saint').replace(/^the /, '');
}

// Country names a model may write that the runtime's English names don't
// cover (keys as countryFold gives them)
const COUNTRY_ALIASES = {
  uk: 'GB', 'great britain': 'GB', britain: 'GB', england: 'GB', scotland: 'GB', wales: 'GB', 'northern ireland': 'GB',
  usa: 'US', 'united states of america': 'US', america: 'US', uae: 'AE', 'us virgin islands': 'VI',
  'viet nam': 'VN', 'lao pdr': 'LA', 'lao people s democratic republic': 'LA',
  'czech republic': 'CZ', burma: 'MM', myanmar: 'MM', 'ivory coast': 'CI', 'cote d ivoire': 'CI',
  'cape verde': 'CV', 'cabo verde': 'CV', swaziland: 'SZ',
  macedonia: 'MK', holland: 'NL', turkey: 'TR', russia: 'RU', 'russian federation': 'RU',
  'south korea': 'KR', korea: 'KR', 'north korea': 'KP',
  'hong kong': 'HK', macau: 'MO', macao: 'MO', 'east timor': 'TL', kosovo: 'XK', 'saint barts': 'BL',
  'dr congo': 'CD', drc: 'CD', 'democratic republic of the congo': 'CD', congo: 'CG', 'republic of the congo': 'CG',
  'saint vincent and the grenadines': 'VC', 'republic of ireland': 'IE', 'brunei darussalam': 'BN', 'syrian arab republic': 'SY',
};

let countryNames = null;

// folded English country name → ISO code, from the runtime's own names, for
// countries the table has airports in (ICU also names old codes: VD is 'Vietnam')
function countryNameMap() {
  if (countryNames) return countryNames;
  const known = placeIndex().countries;
  countryNames = new Map(Object.entries(COUNTRY_ALIASES).map(([name, code]) => [countryFold(name), code]));
  let names = null;
  try { names = new Intl.DisplayNames(['en'], { type: 'region', fallback: 'none' }); } catch { /* no Intl names: aliases only */ }
  for (let a = 65; names && a <= 90; a += 1) {
    for (let b = 65; b <= 90; b += 1) {
      const code = String.fromCharCode(a, b);
      let name;
      try { name = names.of(code); } catch { name = undefined; }
      if (name && name !== code && known.has(code) && !countryNames.has(countryFold(name))) countryNames.set(countryFold(name), code);
    }
  }
  return countryNames;
}

// A two-letter ISO country code for a code ('vn') or an English name
// ('Viet Nam', 'UK'), if it is a country the table has airports in; else null
export function countryCode(country) {
  if (typeof country !== 'string') return null;
  const text = country.trim();
  const folded = countryFold(text);
  if (!folded) return null;
  const code = /^[A-Za-z]{2}$/.test(text) && folded !== 'uk' ? text.toUpperCase() : countryNameMap().get(folded);
  return code && placeIndex().countries.has(code) ? code : null;
}

// A zone's offsets in mid-January and mid-July this year: two zones with the
// same pair keep the same clock all year (as far as a booking can tell)
function clockOf(tz) {
  const year = new Date().getUTCFullYear();
  return [0, 6].map((month) => zoneOffsetMs(Date.UTC(year, month, 15), tz)).join('/');
}

// A city name folded, with 'St.' or 'St' read as 'Saint': 'St. Petersburg'
// is 'saint petersburg'. It can also match a same-name town in the same
// country ('St Louis' and 'Saint Louis'), which is what a booking means.
function cityFold(text) {
  return fold(text).replace(/\bst\b/g, 'saint');
}

// Old names, exonyms and long forms people still write, each group one city
// (keys as cityFold gives them); the table may use any of them. A group with
// a country applies only when that country is given: Kochi is Cochin in
// India, but Kōchi is also a city in Japan. A trailing 'City' is never just
// dropped (Haines City, Florida is not Haines, Alaska): only these groups
// pair a name with and without it.
const CITY_ALIAS_GROUPS = [
  [['kyiv', 'kiev']], [['odesa', 'odessa']], [['lviv', 'lvov']], [['kharkiv', 'kharkov']],
  [['bengaluru', 'bangalore']], [['mumbai', 'bombay']], [['kolkata', 'calcutta']], [['chennai', 'madras']],
  [['delhi', 'new delhi']], [['kochi', 'cochin'], 'IN'], [['thiruvananthapuram', 'trivandrum']],
  [['ho chi minh city', 'ho chi minh', 'saigon']], [['beijing', 'peking']], [['yangon', 'rangoon']],
  [['chattogram', 'chittagong']], [['astana', 'nur sultan']], [['new york city', 'new york']],
];
const CITY_ALIASES = new Map();
for (const [group, country] of CITY_ALIAS_GROUPS) {
  for (const name of group) CITY_ALIASES.set(name, { others: group.filter((n) => n !== name), country });
}

// The keys a table label is filed under: the whole label, each part of
// 'La Paz / El Alto', and 'Bandung' as well as 'Bandung-Java Island'
const ISLAND_SUFFIX = /\s*-\s*[^-]*\bislands?\s*$/i;
function labelKeys(label) {
  const names = new Set([cityFold(label)]);
  for (const part of label.split(/\s+\/\s+/)) {
    names.add(cityFold(part));
    names.add(cityFold(part.replace(ISLAND_SUFFIX, '')));
  }
  names.delete('');
  return names;
}

// The keys a city given by a booking is tried under, in order: the whole
// text, the part before a comma ('Vientiane, Laos'), each without a
// '-… Island' suffix (never a plain ' Island': Bainbridge Island is not
// Bainbridge), then their other names (a country-bound group only with that
// country code)
function queryKeys(city, code) {
  const keys = [];
  for (const text of [city, city.split(',')[0]]) keys.push(cityFold(text), cityFold(text.replace(ISLAND_SUFFIX, '')));
  const own = keys.filter(Boolean);
  const others = own.flatMap((k) => {
    const alias = CITY_ALIASES.get(k);
    return alias && (!alias.country || alias.country === code) ? alias.others : [];
  });
  return [...new Set([...own, ...others])];
}

// Built once, on first use: city key (labelKeys) → country → zone →
// airports, and country → zone → airports, every zone in its current spelling
function placeIndex() {
  if (places) return places;
  const cities = new Map();
  const countries = new Map();
  const add = (map, key, tz) => {
    if (!map.has(key)) map.set(key, new Map());
    map.get(key).set(tz, (map.get(key).get(tz) ?? 0) + 1);
  };
  for (const airport of load().values()) {
    const tz = tableZone(airport.tz);
    add(countries, airport.country, tz);
    if (typeof airport.city !== 'string') continue;
    for (const city of labelKeys(airport.city)) {
      if (!cities.has(city)) cities.set(city, new Map());
      add(cities.get(city), airport.country, tz);
    }
  }
  places = { cities, countries };
  return places;
}

// The zone of a clear majority of a city's airports, counting clocks rather
// than names (the table may file one clock under two names): every airport on
// one clock, or more than half and at least twice the next clock. Of that
// clock, the name most airports use. Else null.
function majorityZone(counts) {
  const clocks = new Map();
  for (const [tz, n] of counts) {
    const clock = clockOf(tz);
    const group = clocks.get(clock) ?? { total: 0, zones: [] };
    group.total += n;
    group.zones.push([tz, n]);
    clocks.set(clock, group);
  }
  const ranked = [...clocks.values()].sort((x, y) => y.total - x.total);
  if (!ranked.length) return null;
  const all = ranked.reduce((n, g) => n + g.total, 0);
  const [top, second] = ranked;
  if (second && !(top.total * 2 > all && top.total >= 2 * second.total)) return null;
  return top.zones.sort((x, y) => y[1] - x[1])[0][0];
}

// The zone of a city, by the airports the table places in it: matched without
// case or accents, within the country given (an ISO code or an English name).
// 'St.' reads as 'Saint', a '-… Island' suffix is dropped, and a few old
// names work ('Kiev', 'Bombay': CITY_ALIAS_GROUPS). Text with a
// comma is tried whole, then before the comma ('Vientiane, Laos'). With no
// country, only when every airport of that name, anywhere, agrees. null when
// the city isn't found or its airports disagree.
export function zoneForCity(city, country) {
  if (typeof city !== 'string') return null;
  const code = country == null ? null : countryCode(country);
  if (country != null && !code) return null;
  const { cities } = placeIndex();
  for (const name of queryKeys(city, code)) {
    const byCountry = cities.get(name);
    if (!byCountry) continue;
    if (code) {
      const counts = byCountry.get(code);
      if (counts) return majorityZone(counts);
      continue;
    }
    const zones = new Set([...byCountry.values()].flatMap((counts) => [...counts.keys()]));
    return zones.size === 1 ? [...zones][0] : null;
  }
  return null;
}

// The zone of a country (an ISO code or an English name) whose airports keep
// one clock all year: one zone, or several with the same offsets (the table
// files a few airports under a neighbour's zone). The most used of them; null
// for a country with more than one clock, or one the table doesn't know.
// Never for Antarctica: the table has airports only on Chilean bases, but its
// stations keep many clocks. China gives Asia/Shanghai by design: Xinjiang's
// airports, tickets and timetables keep Beijing time, not Asia/Urumqi.
export function zoneForCountry(country) {
  const code = countryCode(country);
  if (code === 'AQ') return null;
  const counts = code && placeIndex().countries.get(code);
  if (!counts) return null;
  const zones = [...counts].sort((x, y) => y[1] - x[1]);
  return new Set(zones.map(([tz]) => clockOf(tz))).size === 1 ? zones[0][0] : null;
}

// ── Names and cities to codes
//
// For a flight email the model read with an airport's name but no code we can
// trust (PR #764, the airport-code part of #770). Only an exact match is used,
// never a guess between airports: the code then gives the zone and the point
// through lookupAirport, like any other.

let names = null;

// An airport name compared without case, accents, '(…)', 'the' or 'Airport',
// with 'Intl' read as 'International': 'Abu Dhabi Intl' is 'abu dhabi international'
function fullKey(text) {
  return fold(text.replace(/\([^)]*\)/g, ' ')).replace(/\bintl\b/g, 'international')
    .replace(/\b(?:the|airport)\b/g, ' ').replace(/\s+/g, ' ').trim();
}

// The same without 'International': 'Abu Dhabi Intl' is 'abu dhabi'
const nameKey = (text) => fullKey(text).replace(/\binternational\b/g, ' ').replace(/\s+/g, ' ').trim();

const addTo = (map, key, code) => {
  if (!map.has(key)) map.set(key, new Set());
  map.get(key).add(code);
};

// Built once, on first use: name keys → codes, 'CC|city key' → codes and city key → codes
function nameIndex() {
  if (names) return names;
  const byName = new Map();
  const byFullName = new Map();
  const byCity = new Map();
  const byCityAnywhere = new Map();
  for (const [code, airport] of load()) {
    if (typeof airport.name === 'string') {
      if (nameKey(airport.name)) addTo(byName, nameKey(airport.name), code);
      if (fullKey(airport.name)) addTo(byFullName, fullKey(airport.name), code);
    }
    if (typeof airport.city !== 'string') continue;
    for (const city of labelKeys(airport.city)) {
      addTo(byCity, `${airport.country}|${city}`, code);
      addTo(byCityAnywhere, city, code);
    }
  }
  names = { byName, byFullName, byCity, byCityAnywhere };
  return names;
}

// The one code left, of those in the country when one is given
function onlyOne(codes, country) {
  const list = [...(codes ?? [])].filter((c) => !country || load().get(c)?.country === country);
  return list.length === 1 ? list[0] : null;
}

// The code of the one airport the table names so, within the country when
// one is given (an ISO code or an English name): the name as given, then with
// the city in front ('Heathrow' in London is 'London Heathrow'). A name that
// is a city's plus International ('Abu Dhabi Intl') must be the airport's
// whole name; one that is only a city's ('London', 'London Airport', the
// table's name for London, Ontario) needs the country too: the city alone is
// never read as its airport. null when no airport, or more than one, matches.
export function airportCodeForName(name, city, country) {
  if (typeof name !== 'string') return null;
  const code = country == null ? null : countryCode(country);
  if (country != null && !code) return null;
  const { byName, byFullName, byCityAnywhere } = nameIndex();
  const tries = [name];
  if (typeof city === 'string' && city.trim()) tries.push(`${city.split(',')[0]} ${name}`);
  for (const text of tries) {
    const key = nameKey(text);
    if (!key) continue;
    const full = fullKey(text);
    let found;
    if (byCityAnywhere.has(full)) found = code ? onlyOne(byFullName.get(full), code) : null;
    else found = onlyOne((byCityAnywhere.has(key) ? byFullName.get(full) : byName.get(key)), code);
    if (found) return found;
  }
  return null;
}

// The code of a city's only airport in the table, within the country given
// (an ISO code or an English name); with no country, the city's only airport
// anywhere. City names are matched as zoneForCity matches them. null for a
// city with several airports (London), none, or a country not recognised.
export function airportCodeForCity(city, country) {
  if (typeof city !== 'string' || !city.trim()) return null;
  const code = country == null ? null : countryCode(country);
  if (country != null && !code) return null;
  const { byCity, byCityAnywhere } = nameIndex();
  for (const key of queryKeys(city, code)) {
    const codes = code ? byCity.get(`${code}|${key}`) : byCityAnywhere.get(key);
    if (codes) return onlyOne(codes, null);
  }
  return null;
}

// Whether the table's full name for a code ('Abu Dhabi International
// Airport') is printed in the text, as whole words, without case or accents
export function airportNamePrinted(code, text) {
  const airport = lookupAirport(code);
  if (!airport || typeof airport.name !== 'string' || typeof text !== 'string') return false;
  const name = fold(airport.name);
  return Boolean(name) && ` ${fold(text)} `.includes(` ${name} `);
}
