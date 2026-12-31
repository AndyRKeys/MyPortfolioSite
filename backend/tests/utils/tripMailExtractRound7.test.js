/**
 * Reading a forwarded booking email, round 7 of PR #764 (#731): templates
 * read in code and general fixes. Every email here is made up: no real
 * person, booking, reference or price.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';

vi.mock('../../utils/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import { logger } from '../../utils/logger.js';
import { extractBooking } from '../../utils/tripMailExtract.js';
import { CreateBookingSchema } from '../../middleware/validate.js';

const valid = (booking) => expect(CreateBookingSchema.safeParse(booking).success).toBe(true);
const model = (reply) => async () => JSON.stringify(reply);
const extractLog = () => logger.info.mock.calls.flat().filter((l) => String(l).startsWith('[trips/mail] extract')).join('\n');
const allLogs = () => [logger.info, logger.warn, logger.error, logger.debug]
  .flatMap((fn) => fn.mock.calls).map((c) => JSON.stringify(c)).join('\n');
const codes = (booking) => [booking.details?.departure_airport, booking.details?.arrival_airport];

afterEach(() => vi.clearAllMocks());

const FLIGHT = { type: 'flight', title: 'Flight', start_local: '2027-03-12T21:30', end_local: '2027-03-13T16:35' };

describe('airport short names to codes (C3)', () => {
  it('the model names Heathrow and Changi, no codes printed: LHR and SIN, flagged, logged as name', async () => {
    const { booking, flags } = await extractBooking({ subject: 'Fwd: flight', text: 'Your flight\nDeparts 21:30\nArrives 16:35' },
      { ollama: model({ ...FLIGHT, start_place: { name: 'Heathrow' }, end_place: { name: 'Changi Airport' } }) });
    valid(booking);
    expect(codes(booking)).toEqual(['LHR', 'SIN']);
    expect(booking).toMatchObject({ start_tz: 'Europe/London', end_tz: 'Asia/Singapore' });
    expect(flags).toEqual(expect.arrayContaining([
      { field: 'details.departure_airport', reason: 'code-from-city' },
      { field: 'details.arrival_airport', reason: 'code-from-city' },
    ]));
    expect(extractLog()).toMatch(/codes=name,name/);
  });

  it('no place names, the email prints Gatwick then Suvarnabhumi: LGW and BKK', async () => {
    const { booking } = await extractBooking({ subject: 'Fwd: flight', text: 'Leaving Gatwick at 21:30\nLanding at Suvarnabhumi 16:35' },
      { ollama: model(FLIGHT) });
    expect(codes(booking)).toEqual(['LGW', 'BKK']);
  });
});

describe('countries and cities (C4, C5)', () => {
  it('an alpha-3 country places a stay; the address shows the alpha-2 code', async () => {
    const { booking, flags } = await extractBooking({ subject: 'Fwd: stay', text: 'Your stay' }, {
      ollama: model({ type: 'stay', title: 'Example Lodge', start_local: '2027-02-01T14:00', end_local: '2027-02-03T11:00',
        start_place: { name: 'Example Lodge', city: 'Vientiane', country: 'LAO' } }),
    });
    valid(booking);
    expect(booking.start_tz).toBe('Asia/Vientiane');
    expect(booking.start_place.address).toBe('Vientiane, LA');
    expect(flags.filter((f) => f.field === 'start_tz')).toEqual([]);
  });

  it('Guernsey as the city: the island\'s zone, not flagged', async () => {
    const { booking, flags } = await extractBooking({ subject: 'Fwd: stay', text: 'Your stay' }, {
      ollama: model({ type: 'stay', title: 'Example House', start_local: '2027-02-01T14:00',
        start_place: { name: 'Example House', city: 'Guernsey' } }),
    });
    expect(booking.start_tz).toBe('Europe/Guernsey');
    expect(flags.filter((f) => f.field === 'start_tz')).toEqual([]);
  });

  it('a flight to Luang Prabang with no code printed: LPQ from the city', async () => {
    const { booking, flags } = await extractBooking({ subject: 'Fwd: flight', text: 'Your flight' }, {
      ollama: model({ ...FLIGHT, start_place: { city: 'Bangkok' }, end_place: { city: 'Luang Prabang', country: 'LAO' } }),
    });
    expect(booking.details.arrival_airport).toBe('LPQ');
    expect(booking.end_tz).toBe('Asia/Vientiane');
    expect(flags).toContainEqual({ field: 'details.arrival_airport', reason: 'code-from-city' });
  });
});
