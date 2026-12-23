import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';

// sharp's compiled parts ship as optional packages, and npm skips an optional
// package whose download fails without a word: the first dev deploy of #640
// built an image without libvips-cpp and the backend died at boot. We list
// the Linux x64 packages as normal dependencies so `npm ci` fails instead.
// They must stay at exactly the versions the installed sharp asks for.
const require = createRequire(import.meta.url);
const pkg = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'));
const sharpPkg = require('sharp/package.json');
const PLATFORM_PACKAGES = ['@img/sharp-linux-x64', '@img/sharp-libvips-linux-x64'];

describe('sharp platform packages (#640)', () => {
  it('pins sharp to an exact version that is the one installed', () => {
    expect(pkg.dependencies.sharp).toMatch(/^\d+\.\d+\.\d+$/);
    expect(sharpPkg.version).toBe(pkg.dependencies.sharp);
  });

  it.each(PLATFORM_PACKAGES)('%s is a required dependency at the version sharp expects', (name) => {
    expect(pkg.dependencies[name], `${name} missing from dependencies`).toBeDefined();
    expect(pkg.optionalDependencies?.[name]).toBeUndefined();
    expect(pkg.dependencies[name]).toBe(sharpPkg.optionalDependencies[name]);
  });

  it('loads sharp and its native libvips', async () => {
    const { default: sharp } = await import('sharp');
    expect(typeof sharp).toBe('function');
    expect(sharp.versions.vips).toMatch(/^\d+\.\d+\.\d+/);
  });
});
