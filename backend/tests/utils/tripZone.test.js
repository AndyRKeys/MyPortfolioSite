/**
 * currentZone (#731): the fallbacks and logging, with the database faked. The
 * three rules themselves are tested on real PostgreSQL in
 * tests/db/tripZone.db.test.js.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../../db/pool.js', () => ({ pool: { query: vi.fn(() => Promise.resolve({ rows: [] })) } }));
vi.mock('../../utils/logger.js', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), fatal: vi.fn() },
}));

const NOW = new Date('2027-06-02T07:00:00Z');
const TRIP = '11111111-2222-4333-8444-555555555555';
const lines = (logger, level) => logger[level].mock.calls.flat().filter((a) => typeof a === 'string');
const db = (impl) => ({ query: vi.fn(impl) });

async function load() {
  vi.resetModules();
  const mod = await import('../../utils/tripZone.js');
  const { logger } = await import('../../utils/logger.js');
  return { ...mod, logger };
}

beforeEach(() => vi.clearAllMocks());

describe('currentZone', () => {
  it('no trip in progress → Europe/London', async () => {
    const { currentZone } = await load();
    expect(await currentZone(NOW, { db: db(async () => ({ rows: [] })) })).toBe('Europe/London');
  });

  it('passes now to the query and returns the zone it found', async () => {
    const { currentZone } = await load();
    const fake = db(async () => ({ rows: [{ trip_id: TRIP, zone: 'Asia/Tokyo', rule: 'booking-ended' }] }));
    expect(await currentZone(NOW, { db: fake })).toBe('Asia/Tokyo');
    expect(fake.query.mock.calls[0][1]).toEqual([NOW]);
  });

  it('a database error never throws: logs [trip-zone] failed — reason=error and returns Europe/London', async () => {
    const { currentZone, logger } = await load();
    expect(await currentZone(NOW, { db: db(async () => { throw new Error('connection refused'); }) })).toBe('Europe/London');
    expect(lines(logger, 'error').some((l) => l.includes('[trip-zone] failed — reason=error'))).toBe(true);
  });

  it('a zone this runtime does not know → Europe/London, logged', async () => {
    const { currentZone, logger } = await load();
    const fake = db(async () => ({ rows: [{ trip_id: TRIP, zone: 'Mars/Olympus', rule: 'booking-started' }] }));
    expect(await currentZone(NOW, { db: fake })).toBe('Europe/London');
    expect(lines(logger, 'warn').some((l) => l.includes('[trip-zone] failed — reason=bad-zone'))).toBe(true);
  });

  it('logs a change of zone once at info, with the rule and trip id; staying put logs at debug only', async () => {
    const { currentZone, logger } = await load();
    const fake = db(async () => ({ rows: [{ trip_id: TRIP, zone: 'Asia/Tokyo', rule: 'booking-ended' }] }));
    await currentZone(NOW, { db: fake });
    await currentZone(NOW, { db: fake });
    const info = lines(logger, 'info');
    expect(info).toEqual([`[trip-zone] changed — from=Europe/London zone=Asia/Tokyo rule=booking-ended trip=${TRIP}`]);
    await currentZone(NOW, { db: db(async () => ({ rows: [] })) });
    expect(lines(logger, 'info').at(-1)).toBe('[trip-zone] changed — from=Asia/Tokyo zone=Europe/London rule=default trip=none');
  });

  it('staying in Europe/London from boot logs nothing at info', async () => {
    const { currentZone, logger } = await load();
    await currentZone(NOW, { db: db(async () => ({ rows: [] })) });
    expect(logger.info).not.toHaveBeenCalled();
  });
});
