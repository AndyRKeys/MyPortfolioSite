#!/usr/bin/env node
// Refresh the vendored airport table, backend/data/airports.json (#731, #766).
//
//   node scripts/data/update-airports.mjs
//       download mwgg/Airports at its latest commit into a new temp folder
//   node scripts/data/update-airports.mjs --input <airports.json> --license <LICENSE> --sha <commit>
//       use files already downloaded (for a container without network); the
//       commit is the upstream commit they came from
//
// Writes backend/data/airports.json (IATA code → name, city, country, lat,
// lon, tz), airports.LICENSE and airports.source.json. The download is
// untrusted data: it is only parsed with JSON.parse, every field is checked
// for type and length, and a record that fails any check is left out. Only
// records with a three-letter IATA code and an IANA zone the runtime knows are
// kept, each zone by its current IANA name (canonicalZone: 'Asia/Saigon' is
// stored as 'Asia/Ho_Chi_Minh'). Prints counts and any IATA codes two records share (the one that looks
// like the real airport is kept). No npm dependency.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isValidZone, canonicalZone } from '../../backend/utils/tripTime.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const OUT_DIR = path.resolve(HERE, '../../backend/data');
const REPO = 'mwgg/Airports';
const MAX_INPUT_BYTES = 50 * 1024 * 1024;
const MAX_LICENSE_BYTES = 8 * 1024;
const LOG = '[data/airports]';

// ── Arguments

function args(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 1) {
    const key = { '--input': 'input', '--license': 'license', '--sha': 'sha', '--out': 'out' }[argv[i]];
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

// ── Filtering the whole file

export function filterAirports(raw) {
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
  const sorted = [...table.keys()].sort();
  return { table: Object.fromEntries(sorted.map((k) => [k, table.get(k)])), upstream, noIata, rejected, collisions };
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

  const { table, upstream, noIata, rejected, collisions } = filterAirports(fs.readFileSync(src.input, 'utf8'));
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
    downloaded: new Date().toISOString().slice(0, 10),
    records: count,
    filter: 'three-letter IATA code and an IANA zone the runtime knows, stored by its current IANA name; iata, name, city, country, lat, lon (4 decimals), tz',
    update: 'node scripts/data/update-airports.mjs',
  }, null, 2)}\n`);

  console.log(`${LOG} upstream=${upstream} no_iata=${noIata} rejected=${rejected} kept=${count} bytes=${Buffer.byteLength(body)} commit=${src.sha}`);
  console.log(`${LOG} collisions=${collisions.length}`);
  for (const c of collisions) console.log(`${LOG}   ${c.iata}: kept ${JSON.stringify(c.kept)}, dropped ${JSON.stringify(c.dropped)}`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => { console.error(err.message); process.exit(1); });
}
