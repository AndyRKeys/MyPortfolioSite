#!/usr/bin/env node
// Sync self-hosted frontend libraries from the npm manifest into resources/vendor/ (#564).
//
//   node scripts/vendor/sync-vendor.mjs          copy files, drop old versions, rewrite references
//   node scripts/vendor/sync-vendor.mjs --check  verify only; exit 1 on any drift (CI)
//
// Run `npm ci --ignore-scripts` in scripts/vendor/ first. The manifest
// (scripts/vendor/package.json) is the source of truth; Dependabot bumps it
// weekly and .github/workflows/vendor-sync.yml runs this script on its PRs.
//
// A library's files live in resources/vendor/<slug>@<version>/. The version is
// in the path so long-cached CSS/images (nginx: 1y immutable) bust on upgrade.
// On a bump this script rewrites every `vendor/<slug>@<old>/` reference in
// tracked files (HTML, JS, regression script, docs), except history files.

import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE      = path.dirname(fileURLToPath(import.meta.url));
const REPO      = path.resolve(HERE, '../..');
const VENDOR    = path.join(REPO, 'resources/vendor');
const MODULES   = path.join(HERE, 'node_modules');
const CHECK     = process.argv.includes('--check');

// ── What to copy from each package ([source in package, dest in vendor dir]).
// `esm: true` marks files loaded as ES modules: they must be self-contained
// (no imports of their own), since nothing resolves bare specifiers here.
// ESM files are renamed .mjs → .js so nginx serves a JavaScript MIME type.
const LIBS = {
  leaflet: {
    slug: 'leaflet',
    files: [
      ['dist/leaflet.js', 'leaflet.js'],
      ['dist/leaflet.css', 'leaflet.css'],
      ['dist/images/', 'images/'],
      ['LICENSE', 'LICENSE'],
    ],
  },
  marked: {
    slug: 'marked',
    files: [['lib/marked.esm.js', 'marked.esm.js', { esm: true }], ['LICENSE', 'LICENSE']],
  },
  dompurify: {
    slug: 'dompurify',
    files: [['dist/purify.es.mjs', 'purify.es.js', { esm: true }], ['LICENSE', 'LICENSE']],
  },
  '@simplewebauthn/browser': {
    slug: 'simplewebauthn-browser',
    files: [['dist/bundle/index.js', 'index.js', { esm: true }], ['LICENSE.md', 'LICENSE.md']],
  },
  exifr: {
    slug: 'exifr',
    files: [['dist/full.esm.mjs', 'full.esm.js', { esm: true }], ['LICENSE', 'LICENSE']],
  },
};

// Changelogs record history; never rewrite old version numbers there.
// History is never rewritten: the changelog, release notes and archived plans
// name the versions that were current when they were written
const NO_REWRITE = new Set(['docs/CHANGELOG.md', 'docs/RELEASE_NOTES.md']);
const NO_REWRITE_DIRS = ['docs/archive/'];
const TEXT_EXT   = /\.(html|js|mjs|css|md|sh|ps1|conf|template|json|ya?ml)$/i;

const problems = [];
const log  = (msg) => console.log(`[vendor] ${msg}`);
const fail = (msg) => { problems.push(msg); console.error(`[vendor] ✗ ${msg}`); };

// ── Helpers
// Compare text with line endings normalised: git may check files out with
// CRLF on Windows, and some upstream files (leaflet.css) ship CRLF.
function digest(file) {
  const buf = fs.readFileSync(file);
  const isText = /\.(js|css|md|txt)$|LICENSE/i.test(file);
  const data = isText ? buf.toString('utf8').replace(/\r\n/g, '\n') : buf;
  return createHash('sha256').update(data).digest('hex');
}

function listFiles(src, dest) {
  // Expand a directory entry into its files; plain files map 1:1.
  if (!fs.statSync(src).isDirectory()) return [[src, dest]];
  return fs.readdirSync(src).map(name => [path.join(src, name), path.join(dest, name)]);
}

// Static `import … from '…'`, side-effect `import '…'` and `export … from '…'`.
const STATIC_IMPORT = /(?:^|[;}\s])(?:import\s*(?:[\w$*{][^;'"]*?\bfrom\s*)?|export\s*[*{][^;'"]*?\bfrom\s*)["'][^"']+["']/m;

function trackedTextFiles() {
  const out = execFileSync('git', ['ls-files'], { cwd: REPO, encoding: 'utf8' });
  return out.split('\n').filter(f =>
    f && TEXT_EXT.test(f) && !f.startsWith('resources/vendor/') && !f.startsWith('scripts/vendor/') && !NO_REWRITE.has(f)
    && !NO_REWRITE_DIRS.some(d => f.startsWith(d)));
}

// ── Main
const manifest = JSON.parse(fs.readFileSync(path.join(HERE, 'package.json'), 'utf8'));
const deps = Object.keys(manifest.dependencies);

for (const name of deps) if (!LIBS[name]) fail(`${name} is in package.json but has no LIBS entry in sync-vendor.mjs`);
for (const name of Object.keys(LIBS)) if (!deps.includes(name)) fail(`${name} has a LIBS entry but is not in package.json`);

const sourceFiles = trackedTextFiles();
const wanted = new Map(); // slug → version

for (const [name, lib] of Object.entries(LIBS)) {
  const pkgDir = path.join(MODULES, name);
  const pkgJson = path.join(pkgDir, 'package.json');
  if (!fs.existsSync(pkgJson)) { fail(`${name} not installed — run \`npm ci --ignore-scripts\` in scripts/vendor/`); continue; }

  const version = JSON.parse(fs.readFileSync(pkgJson, 'utf8')).version;
  if (version !== manifest.dependencies[name]) {
    fail(`${name}: installed ${version} but manifest pins ${manifest.dependencies[name]} — re-run npm ci`);
    continue;
  }
  wanted.set(lib.slug, version);
  const destDir = path.join(VENDOR, `${lib.slug}@${version}`);

  // Old version folders for this library.
  const stale = fs.existsSync(VENDOR)
    ? fs.readdirSync(VENDOR).filter(d => d.startsWith(`${lib.slug}@`) && d !== `${lib.slug}@${version}`)
    : [];

  for (const [srcRel, destRel, opts = {}] of lib.files) {
    const src = path.join(pkgDir, srcRel);
    if (!fs.existsSync(src)) { fail(`${name}@${version}: ${srcRel} not found in package — layout changed? update LIBS`); continue; }

    for (const [s, d] of listFiles(src, destRel)) {
      const dest = path.join(destDir, d);
      if (opts.esm && STATIC_IMPORT.test(fs.readFileSync(s, 'utf8'))) {
        fail(`${name}@${version}: ${srcRel} has its own imports — cannot be self-hosted as a single file`);
        continue;
      }
      const same = fs.existsSync(dest) && digest(dest) === digest(s);
      if (CHECK) {
        if (!same) fail(`${lib.slug}@${version}/${d.replace(/\\/g, '/')} is missing or differs from the npm package`);
      } else if (!same) {
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.copyFileSync(s, dest);
        log(`copied ${lib.slug}@${version}/${d.replace(/\\/g, '/')}`);
      }
    }
  }

  for (const old of stale) {
    if (CHECK) { fail(`stale folder resources/vendor/${old} (manifest wants ${lib.slug}@${version})`); continue; }
    const oldVersion = old.slice(lib.slug.length + 1);
    const from = `vendor/${lib.slug}@${oldVersion}/`;
    const to   = `vendor/${lib.slug}@${version}/`;
    for (const rel of sourceFiles) {
      const file = path.join(REPO, rel);
      const text = fs.readFileSync(file, 'utf8');
      if (text.includes(from)) {
        fs.writeFileSync(file, text.split(from).join(to));
        log(`rewrote ${from} → ${to} in ${rel}`);
      }
    }
    fs.rmSync(path.join(VENDOR, old), { recursive: true, force: true });
    log(`removed resources/vendor/${old}`);
  }
}

// Every reference in tracked files must point at the manifest version.
const REF = /vendor\/([a-z0-9-]+)@([0-9][\w.-]*)\//g;
for (const rel of sourceFiles) {
  const text = fs.readFileSync(path.join(REPO, rel), 'utf8');
  for (const [, slug, ver] of text.matchAll(REF)) {
    if (wanted.has(slug) && wanted.get(slug) !== ver) {
      fail(`${rel} references ${slug}@${ver} but the manifest pins ${wanted.get(slug)}`);
    }
  }
}

if (problems.length) {
  console.error(`[vendor] ${problems.length} problem(s) — ${CHECK ? 'run `npm run sync` in scripts/vendor/ and commit' : 'sync incomplete'}`);
  process.exit(1);
}
log(CHECK ? 'OK — resources/vendor/ matches scripts/vendor/package.json' : 'sync complete');
