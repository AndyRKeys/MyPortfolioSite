/**
 * Test logs must go through console, so Vitest can tie them to a test and
 * print them only when that test fails (`silent: 'passed-only'`, #610).
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { logger } from '../../utils/logger.js';

afterEach(() => vi.restoreAllMocks());

describe('logger in tests', () => {
  it('writes through console, with the error and its stack', () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    logger.error({ err: new Error('boom') }, '[test] something failed');
    const out = log.mock.calls.flat().join('\n');
    expect(out).toContain('[test] something failed');
    expect(out).toContain('Error: boom');
    expect(out).toContain('logger.test.js');
  });

  it('still redacts secrets', () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    logger.info({ token: 'abc123' }, 'x');
    const out = log.mock.calls.flat().join('\n');
    expect(out).toContain('[redacted]');
    expect(out).not.toContain('abc123');
  });
});
