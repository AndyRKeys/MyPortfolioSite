#!/usr/bin/env node
// Refresh the vendored airport table, backend/data/airports.json (#731, #766).
//
//   node scripts/data/update-airports.mjs
//       download mwgg/Airports at its latest commit into a new temp folder
//   node scripts/data/update-airports.mjs --input <airports.json> --license <LICENSE> --sha <commit>
//       use files already downloaded (for a container without network); the
//       commit is the upstream commit they came from
//   --downloaded <YYYY-MM-DD>   with --input: when those files were downloaded
//       (default today), recorded in airports.source.json
//   --zone-tab <zone.tab>   the tzdata country → zones list (default: the copy
//       vendored beside this script, scripts/data/zone.tab, public domain)
//   --overrides <file>   reviewed corrections (default: scripts/data/airport-overrides.json)
//
// Writes backend/data/airports.json (IATA code → name, city, country, lat,
// lon, tz), airports.LICENSE and airports.source.json. The download is
// untrusted data: it is only parsed with JSON.parse, every field is checked
// for type and length, and a record that fails any check is left out. Only
// records with a three-letter IATA code and an IANA zone the runtime knows are
// kept, each zone by its current IANA name (canonicalZone: 'Asia/Saigon' is
// stored as 'Asia/Ho_Chi_Minh'). Then the reviewed corrections in
// scripts/data/airport-overrides.json replace the fields they give (a stale
// code, a wrong zone, point or country; each has its reason and source in
// `why`); every code there must be in the input, and each zone and point is
// checked. Upstream also files some airports under a neighbour's zone (Hanoi
// under Asia/Bangkok): an airport whose zone isn't one of its country's zones
// in zone.tab gets the country's zone on the same clock all year (the one most
// of its airports use, when several). A zone on another clock than every one
// of its country's stops the refresh, unless an override set that zone: add
// one, after checking the airport. Prints counts and any IATA codes two
// records share (the one that looks like the real airport is kept). No npm
// dependency.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isValidZone, canonicalZone, zoneOffsetMs } from '../../backend/utils/tripTime.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const OUT_DIR = path.resolve(HERE, '../../backend/data');
const REPO = 'mwgg/Airports';
const MAX_INPUT_BYTES = 50 * 1024 * 1024;
const MAX_LICENSE_BYTES = 8 * 1024;
const LOG = '[data/airports]';
const ZONE_TAB = path.resolve(HERE, 'zone.tab');
const MAX_ZONE_TAB_BYTES = 64 * 1024;
const OVERRIDES = path.resolve(HERE, 'airport-overrides.json');
const MAX_OVERRIDES_BYTES = 256 * 1024;

// ── Arguments

function args(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 1) {
    const key = { '--input': 'input', '--license': 'license', '--sha': 'sha', '--out': 'out', '--zone-tab': 'zoneTab', '--downloaded': 'downloaded', '--overrides': 'overrides' }[argv[i]];
    if (!key || argv[i + 1] === undefined) throw new Error(`${LOG} unknown or incomplete argument — got ${JSON.stringify(argv[i])}`);
    out[key] = argv[i += 1];
  }
  return out;
}

// ── Download

async function fetchOk(url, accept) {
  const res = await fetch(url, { headers: { accept, 'user-agent': 'airport-table-update' }, signal: AbortSignal.timeout(60_000) });
  if (!res.ok) throw new Error(`${LOG} download failed — HTTP ${res.status} for ${url}`);
  return res;
}

// A response body, refused as soon as it passes max bytes (by its
// Content-Length first, then while reading), so a huge download never fills memory
export async function cappedBody(res, max, url) {
  const declared = Number(res.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > max) throw new Error(`${LOG} ${url} is ${declared} bytes, over the ${max}-byte cap`);
  const chunks = [];
  let total = 0;
  const reader = res.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) {
      await reader.cancel();
      throw new Error(`${LOG} ${url} passed the ${max}-byte cap while downloading`);
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks);
}

// The latest commit and its two files, saved in a new temp folder
async function download() {
  const commit = await (await fetchOk(`https://api.github.com/repos/${REPO}/commits/master`, 'application/vnd.github+json')).json();
  const sha = commit?.sha;
  if (typeof sha !== 'string' || !/^[0-9a-f]{40}$/.test(sha)) throw new Error(`${LOG} the GitHub API gave no commit SHA`);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'airports-'));
  const save = async (name, max) => {
    const file = path.join(dir, name);
    const url = `https://raw.githubusercontent.com/${REPO}/${sha}/${name}`;
    fs.writeFileSync(file, await cappedBody(await fetchOk(url, '*/*'), max, url));
    return file;
  };
  return { input: await save('airports.json', MAX_INPUT_BYTES), license: await save('LICENSE', MAX_LICENSE_BYTES), sha };
}

// ── Checking one record

const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;
const cleanText = (v, max, { required = false } = {}) => {
  if (typeof v !== 'string') return undefined;
  const s = v.trim().replace(/\s+/g, ' ');
  if (s.length > max || CONTROL.test(s) || (required && !s)) return undefined;
  return s;
};
const coordinate = (v, limit) => (typeof v === 'number' && Number.isFinite(v) && Math.abs(v) <= limit
  ? Math.round(v * 1e4) / 1e4 : undefined);

// A record as [iata, entry], or null when any field fails
export function checkRecord(r) {
  if (r === null || typeof r !== 'object' || Array.isArray(r)) return null;
  const iata = typeof r.iata === 'string' && /^[A-Z]{3}$/.test(r.iata) ? r.iata : null;
  const name = cleanText(r.name, 150, { required: true });
  const city = cleanText(r.city, 100);
  const country = typeof r.country === 'string' && /^[A-Z]{2}$/.test(r.country) ? r.country : undefined;
  const lat = coordinate(r.lat, 90);
  const lon = coordinate(r.lon, 180);
  const tz = typeof r.tz === 'string' && r.tz.length <= 64 && isValidZone(r.tz) ? canonicalZone(r.tz) : undefined;
  if (!iata || [name, city, country, lat, lon, tz].includes(undefined)) return null;
  return [iata, { name, city, country, lat, lon, tz }];
}

// Prefer the record that looks like the real airport
const looksReal = (entry) => /\b(airport|international)\b/i.test(entry.name);

// ── Country zones (tzdata zone.tab)

// zone.tab as country code → Set of zones, in their current IANA spelling;
// zones the runtime doesn't know are left out
export function parseZoneTab(text) {
  const zones = new Map();
  for (const line of String(text).split('\n')) {
    if (!line || line.startsWith('#')) continue;
    const [country, , tz] = line.split('\t');
    if (!/^[A-Z]{2}$/.test(country ?? '') || !isValidZone(tz)) continue;
    if (!zones.has(country)) zones.set(country, new Set());
    zones.get(country).add(canonicalZone(tz));
  }
  return zones;
}

// A zone's offsets in mid-January and mid-July this year: the same pair is the same clock all year
const clockOf = (tz) => [0, 6].map((m) => zoneOffsetMs(Date.UTC(new Date().getUTCFullYear(), m, 15), tz)).join('/');

// Moves each airport filed under a zone that isn't one of its country's to
// the country's zone on the same clock (the most used by its airports when
// several fit). Changes table in place; returns { moved, kept } where kept
// lists the airports left alone: several zones fit (same clock), or an
// override set the zone (fixed, a Set of codes; never moved), and unchecked
// lists by country the airports whose country zone.tab doesn't list (XK), so
// their zones go unchecked. Throws when any other airport's zone is on a
// clock none of its country's zones keeps.
export function fileUnderCountryZones(table, countryZones, fixed = new Set()) {
  const used = new Map();
  for (const entry of table.values()) {
    if (!countryZones.get(entry.country)?.has(entry.tz)) continue;
    const key = `${entry.country} ${entry.tz}`;
    used.set(key, (used.get(key) ?? 0) + 1);
  }
  const moved = [];
  const kept = [];
  const wrong = [];
  const unchecked = new Map();
  for (const [iata, entry] of table) {
    const own = countryZones.get(entry.country);
    if (!own) {
      if (!unchecked.has(entry.country)) unchecked.set(entry.country, []);
      unchecked.get(entry.country).push(iata);
      continue;
    }
    if (own.has(entry.tz)) continue;
    if (fixed.has(iata)) { kept.push({ iata, country: entry.country, tz: entry.tz, reason: 'override' }); continue; }
    const clock = clockOf(entry.tz);
    const fits = [...own].filter((tz) => clockOf(tz) === clock)
      .map((tz) => [tz, used.get(`${entry.country} ${tz}`) ?? 0]).sort((a, b) => b[1] - a[1]);
    const pick = fits.length === 1 || (fits.length > 1 && fits[0][1] > fits[1][1]) ? fits[0][0] : null;
    if (pick) {
      moved.push({ iata, from: entry.tz, to: pick });
      table.set(iata, { ...entry, tz: pick });
    } else if (fits.length) {
      kept.push({ iata, country: entry.country, tz: entry.tz, reason: 'several-zones-fit' });
    } else {
      wrong.push(`${iata} (${entry.country}): ${entry.tz}`);
    }
  }
  if (wrong.length) {
    throw new Error(`${LOG} ${wrong.length} airport(s) filed under a zone on another clock than any of their country's (zone.tab) — `
      + `${wrong.join(', ')}; check each and add its zone to scripts/data/airport-overrides.json`);
  }
  return { moved, kept, unchecked: [...unchecked].map(([country, airports]) => ({ country, airports })) };
}

// ── Overrides (scripts/data/airport-overrides.json)

const OVERRIDE_FIELDS = ['name', 'city', 'country', 'lat', 'lon', 'tz'];

// The overrides file as IATA code → { fields, why }. Throws, naming every
// problem, unless each entry has a reason and only valid fields: name and city
// as text, a two-letter country, lat and lon in range, a zone the runtime
// knows by its current IANA name.
export function parseOverrides(text) {
  const data = JSON.parse(text);
  if (data === null || typeof data !== 'object' || Array.isArray(data)) throw new Error(`${LOG} the overrides file is not a JSON object`);
  const dupes = duplicateTopLevelKeys(String(text));
  if (dupes.length) throw new Error(`${LOG} duplicate codes in the overrides file — ${dupes.join(', ')}; keep one entry each`);
  const problems = [];
  const out = {};
  for (const [code, o] of Object.entries(data)) {
    const bad = (what) => problems.push(`${code}: ${what}`);
    if (!/^[A-Z]{3}$/.test(code)) { bad('not a three-letter IATA code'); continue; }
    if (o === null || typeof o !== 'object' || Array.isArray(o)) { bad('not an object'); continue; }
    const fields = {};
    for (const [key, v] of Object.entries(o)) {
      if (key === 'why') continue;
      if (!OVERRIDE_FIELDS.includes(key)) { bad(`unknown field ${key}`); continue; }
      let value;
      if (key === 'name') value = cleanText(v, 150, { required: true });
      else if (key === 'city') value = cleanText(v, 100);
      else if (key === 'country') value = typeof v === 'string' && /^[A-Z]{2}$/.test(v) ? v : undefined;
      else if (key === 'lat') value = coordinate(v, 90);
      else if (key === 'lon') value = coordinate(v, 180);
      else if (typeof v === 'string' && v.length <= 64 && isValidZone(v)) {
        if (canonicalZone(v) === v) value = v;
        else { bad(`tz ${v} is an old name: write ${canonicalZone(v)}`); continue; }
      }
      if (value === undefined) { bad(`${key} ${JSON.stringify(v)} is not valid`); continue; }
      fields[key] = value;
    }
    if (('lat' in o) !== ('lon' in o)) bad('give lat and lon together');
    if (typeof o.why !== 'string' || !o.why.trim()) bad('no why (the reason and its source)');
    if (!Object.keys(o).some((k) => OVERRIDE_FIELDS.includes(k))) bad('no field to change');
    out[code] = fields;
  }
  if (problems.length) throw new Error(`${LOG} bad overrides — ${problems.join('; ')}`);
  return out;
}

// The keys of a JSON text's top-level object that appear more than once
// (JSON.parse keeps the last silently). Call only on text JSON.parse took.
export function duplicateTopLevelKeys(text) {
  const seen = new Set();
  const dupes = new Set();
  let depth = 0;
  for (let i = 0; i < text.length; i += 1) {
    const c = text[i];
    if (c === '{' || c === '[') depth += 1;
    else if (c === '}' || c === ']') depth -= 1;
    else if (c === '"') {
      let j = i + 1;
      while (text[j] !== '"') j += text[j] === '\\' ? 2 : 1;
      if (depth === 1 && /^\s*:/.test(text.slice(j + 1, j + 20))) {
        const key = JSON.parse(text.slice(i, j + 1));
        if (seen.has(key)) dupes.add(key); else seen.add(key);
      }
      i = j;
    }
  }
  return [...dupes];
}

// Replaces the fields each override gives, in place. Throws when a code isn't
// in the input (a stale override would otherwise go unnoticed). Returns
// [{ iata, fields }] in file order.
export function applyOverrides(table, overrides) {
  const missing = Object.keys(overrides).filter((code) => !table.has(code));
  if (missing.length) throw new Error(`${LOG} overrides for ${missing.join(', ')}: not in the input — remove them or check the upstream file`);
  return Object.entries(overrides).map(([iata, fields]) => {
    table.set(iata, { ...table.get(iata), ...fields });
    return { iata, fields: OVERRIDE_FIELDS.filter((k) => k in fields) };
  });
}

// ── Filtering the whole file

export function filterAirports(raw, countryZones = new Map(), overrides = {}) {
  const data = JSON.parse(raw);
  if (data === null || typeof data !== 'object' || Array.isArray(data)) throw new Error(`${LOG} the file is not a JSON object`);
  const table = new Map();
  const collisions = [];
  let upstream = 0;
  let noIata = 0;
  let rejected = 0;
  for (const record of Object.values(data)) {
    upstream += 1;
    if (typeof record?.iata !== 'string' || !/^[A-Z]{3}$/.test(record.iata)) { noIata += 1; continue; }
    const checked = checkRecord(record);
    if (!checked) { rejected += 1; continue; }
    const [iata, entry] = checked;
    const kept = table.get(iata);
    if (!kept) { table.set(iata, entry); continue; }
    const replace = !looksReal(kept) && looksReal(entry);
    collisions.push({ iata, kept: replace ? entry.name : kept.name, dropped: replace ? kept.name : entry.name });
    if (replace) table.set(iata, entry);
  }
  const overridden = applyOverrides(table, overrides);
  const fixed = new Set(overridden.filter((o) => o.fields.includes('tz')).map((o) => o.iata));
  const { moved, kept, unchecked } = fileUnderCountryZones(table, countryZones, fixed);
  const sorted = [...table.keys()].sort();
  return { table: Object.fromEntries(sorted.map((k) => [k, table.get(k)])), upstream, noIata, rejected, collisions, overridden, moved, kept, unchecked };
}

// One entry per line, so a refresh shows as a readable diff
export function serialise(table) {
  const lines = Object.entries(table).map(([k, v]) => `${JSON.stringify(k)}:${JSON.stringify(v)}`);
  return `{\n${lines.join(',\n')}\n}\n`;
}

// ── Main

async function main() {
  const opts = args(process.argv.slice(2));
  const outDir = opts.out ? path.resolve(opts.out) : OUT_DIR;
  const src = opts.input ? opts : await download();
  if (!src.input || !src.license || !/^[0-9a-f]{40}$/.test(src.sha ?? '')) {
    throw new Error(`${LOG} give --input, --license and a 40-character --sha together, or none of them`);
  }
  if (fs.statSync(src.input).size > MAX_INPUT_BYTES) throw new Error(`${LOG} airports.json is larger than ${MAX_INPUT_BYTES} bytes`);
  if (fs.statSync(src.license).size > MAX_LICENSE_BYTES) throw new Error(`${LOG} LICENSE is larger than ${MAX_LICENSE_BYTES} bytes`);
  const license = fs.readFileSync(src.license, 'utf8');
  if (!/MIT License/.test(license) || !/Copyright \(c\) \d{4} mwgg/.test(license) || CONTROL.test(license.replace(/[\n\r\t]/g, ''))) {
    throw new Error(`${LOG} LICENSE is not the expected MIT notice from mwgg — check the upstream licence by hand`);
  }

  const downloaded = opts.downloaded ?? new Date().toISOString().slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(downloaded)) throw new Error(`${LOG} --downloaded must be YYYY-MM-DD`);
  const zoneTabFile = opts.zoneTab ? path.resolve(opts.zoneTab) : ZONE_TAB;
  if (fs.statSync(zoneTabFile).size > MAX_ZONE_TAB_BYTES) throw new Error(`${LOG} zone.tab is larger than ${MAX_ZONE_TAB_BYTES} bytes`);
  const zoneTabText = fs.readFileSync(zoneTabFile, 'utf8');
  const countryZones = parseZoneTab(zoneTabText);
  if (countryZones.size < 200) throw new Error(`${LOG} zone.tab lists only ${countryZones.size} countries — is it the tzdata file?`);
  const tzdataVersion = /^# version (\S+)/m.exec(zoneTabText)?.[1] ?? null;
  const overridesFile = opts.overrides ? path.resolve(opts.overrides) : OVERRIDES;
  if (fs.statSync(overridesFile).size > MAX_OVERRIDES_BYTES) throw new Error(`${LOG} the overrides file is larger than ${MAX_OVERRIDES_BYTES} bytes`);
  const overrides = parseOverrides(fs.readFileSync(overridesFile, 'utf8'));
  const { table, upstream, noIata, rejected, collisions, overridden, moved, kept, unchecked } = filterAirports(fs.readFileSync(src.input, 'utf8'), countryZones, overrides);
  const count = Object.keys(table).length;
  const body = serialise(table);
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(path.join(outDir, 'airports.json'), body);
  fs.writeFileSync(path.join(outDir, 'airports.LICENSE'), license.endsWith('\n') ? license : `${license}\n`);
  fs.writeFileSync(path.join(outDir, 'airports.source.json'), `${JSON.stringify({
    source: `https://github.com/${REPO}`,
    file: 'airports.json',
    license: 'MIT, Copyright (c) 2014 mwgg',
    commit: src.sha,
    downloaded: downloaded,
    records: count,
    filter: 'three-letter IATA code and an IANA zone the runtime knows, stored by its current IANA name; iata, name, city, country, lat, lon (4 decimals), tz',
    overrides: {
      file: overridesFile === OVERRIDES ? 'scripts/data/airport-overrides.json' : path.basename(overridesFile),
      count: overridden.length,
      sources: 'OurAirports (public domain) for codes, names, places and countries; zones from tzdata zone.tab and timezone-boundary-builder findings (only zone names are stored)',
      audited: '2026-12-30',
    },
    zones: {
      rule: "after the overrides, an airport filed under a zone that isn't one of its country's (tzdata zone.tab) gets the country's zone on the same clock all year; kept and listed when several fit or an override set it; any other zone on a different clock stops the refresh",
      zone_tab: zoneTabFile === ZONE_TAB ? 'scripts/data/zone.tab' : path.basename(zoneTabFile),
      tzdata: tzdataVersion,
      moved: moved.length,
      kept: kept.map((k) => k.iata),
    },
    update: 'node scripts/data/update-airports.mjs',
  }, null, 2)}\n`);

  console.log(`${LOG} upstream=${upstream} no_iata=${noIata} rejected=${rejected} kept=${count} bytes=${Buffer.byteLength(body)} commit=${src.sha}`);
  console.log(`${LOG} collisions=${collisions.length}`);
  console.log(`${LOG} overrides applied=${overridden.length} file=${path.basename(overridesFile)}`);
  console.log(`${LOG} zones moved=${moved.length} kept=${kept.length} tzdata=${tzdataVersion}`);
  for (const m of moved) console.log(`${LOG}   ${m.iata}: ${m.from} -> ${m.to}`);
  for (const u of unchecked) console.log(`${LOG}   WARNING ${u.country} is not in zone.tab: zones unchecked for ${u.airports.join(' ')}`);
  for (const k of kept) console.log(`${LOG}   ${k.reason === 'override' ? 'kept' : 'WARNING'} ${k.iata} (${k.country}): kept ${k.tz} — ${k.reason}`);
  for (const c of collisions) console.log(`${LOG}   ${c.iata}: kept ${JSON.stringify(c.kept)}, dropped ${JSON.stringify(c.dropped)}`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => { console.error(err.message); process.exit(1); });
}
