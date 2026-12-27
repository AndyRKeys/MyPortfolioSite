/**
 * Browser selection for the Playwright shim (#535): run-e2e.js adds one
 * --project per name in E2E_BROWSERS unless the npm script names its own.
 */
import { describe, it, expect } from 'vitest';
import { E2E_BROWSER_NAMES, projectArgs } from '../../scripts/tests/e2e-browsers.js';

describe('projectArgs', () => {
  it('lists the known browsers', () => {
    expect(E2E_BROWSER_NAMES).toEqual(['chromium', 'firefox']);
  });

  it('defaults to chromium when E2E_BROWSERS is not set', () => {
    expect(projectArgs(['tests/e2e/x.spec.js'], undefined)).toEqual(['tests/e2e/x.spec.js', '--project=chromium']);
  });

  it('adds one project per browser in the list', () => {
    expect(projectArgs([], 'chromium,firefox')).toEqual(['--project=chromium', '--project=firefox']);
  });

  it('runs firefox alone', () => {
    expect(projectArgs([], 'firefox')).toEqual(['--project=firefox']);
  });

  it('keeps explicit --project args and ignores E2E_BROWSERS', () => {
    expect(projectArgs(['a.spec.js', '--project=chromium', '--project=firefox'], 'firefox'))
      .toEqual(['a.spec.js', '--project=chromium', '--project=firefox']);
  });

  it.each(['webkit', 'chrome', '', ',', 'chromium,chromium', 'chromium;rm'])(
    'refuses %j',
    (bad) => {
      expect(() => projectArgs([], bad)).toThrow(/^\[run-e2e\]/);
    },
  );
});
