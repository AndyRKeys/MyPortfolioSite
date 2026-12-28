/**
 * The airport table (#731, #766): IATA code → name, city, country, map point
 * and IANA zone. Vendored from mwgg/Airports (MIT) in backend/data/airports.json
 * and refreshed with scripts/data/update-airports.mjs; the source commit is in
 * backend/data/airports.source.json. Read from disk once, on first use.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { logger } from './logger.js';

const DATA_FILE = fileURLToPath(new URL('../data/airports.json', import.meta.url));

let table = null;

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

// { iata, name, city, country, lat, lon, tz } for a known IATA code (trimmed,
// any case), else null. A copy: the table itself is never handed out.
export function lookupAirport(code) {
  const iata = airportCode(code);
  const airport = iata && load().get(iata);
  return airport ? { iata, ...airport } : null;
}
