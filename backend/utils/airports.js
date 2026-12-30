/**
 * The airport table (#731, #766): IATA code → name, city, country, map point
 * and IANA zone. Vendored from mwgg/Airports (MIT) in backend/data/airports.json
 * and refreshed with scripts/data/update-airports.mjs; the source commit is in
 * backend/data/airports.source.json. Read from disk once, on first use.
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

// Country names a model may write that the runtime's English names don't cover
const COUNTRY_ALIASES = {
  uk: 'GB', 'great britain': 'GB', britain: 'GB', england: 'GB', scotland: 'GB', wales: 'GB', 'northern ireland': 'GB',
  usa: 'US', 'united states of america': 'US', america: 'US', uae: 'AE',
  'viet nam': 'VN', 'lao pdr': 'LA', 'lao people s democratic republic': 'LA',
  'czech republic': 'CZ', burma: 'MM', 'ivory coast': 'CI', 'cote d ivoire': 'CI', 'cape verde': 'CV', swaziland: 'SZ',
  macedonia: 'MK', holland: 'NL', turkey: 'TR', russia: 'RU', 'south korea': 'KR', 'north korea': 'KP',
};

let countryNames = null;

// folded English country name → ISO code, from the runtime's own names, for
// countries the table has airports in (ICU also names old codes: VD is 'Vietnam')
function countryNameMap() {
  if (countryNames) return countryNames;
  const known = placeIndex().countries;
  countryNames = new Map(Object.entries(COUNTRY_ALIASES));
  let names = null;
  try { names = new Intl.DisplayNames(['en'], { type: 'region', fallback: 'none' }); } catch { /* no Intl names: aliases only */ }
  for (let a = 65; names && a <= 90; a += 1) {
    for (let b = 65; b <= 90; b += 1) {
      const code = String.fromCharCode(a, b);
      let name;
      try { name = names.of(code); } catch { name = undefined; }
      if (name && name !== code && known.has(code) && !countryNames.has(fold(name))) countryNames.set(fold(name), code);
    }
  }
  return countryNames;
}

// A two-letter ISO country code for a code ('vn') or an English name
// ('Viet Nam', 'UK'), if it is a country the table has airports in; else null
export function countryCode(country) {
  if (typeof country !== 'string') return null;
  const text = country.trim();
  const folded = fold(text);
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

// Built once, on first use: folded 'city' → country → zone → airports, and
// country → zone → airports, every zone in its current spelling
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
    const city = typeof airport.city === 'string' ? fold(airport.city) : '';
    if (!city) continue;
    if (!cities.has(city)) cities.set(city, new Map());
    add(cities.get(city), airport.country, tz);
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
// Text with a comma is tried whole, then before the comma ('Vientiane, Laos').
// With no country, only when every airport of that name, anywhere, agrees.
// null when the city isn't found or its airports disagree.
export function zoneForCity(city, country) {
  if (typeof city !== 'string') return null;
  const code = country == null ? null : countryCode(country);
  if (country != null && !code) return null;
  const { cities } = placeIndex();
  for (const name of new Set([fold(city), fold(city.split(',')[0])])) {
    const byCountry = name && cities.get(name);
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
export function zoneForCountry(country) {
  const code = countryCode(country);
  const counts = code && placeIndex().countries.get(code);
  if (!counts) return null;
  const zones = [...counts].sort((x, y) => y[1] - x[1]);
  return new Set(zones.map(([tz]) => clockOf(tz))).size === 1 ? zones[0][0] : null;
}
