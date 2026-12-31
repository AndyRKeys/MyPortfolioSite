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

describe('flight numbers read in code (C1)', () => {
  const run = (details, text = 'Your trip\nEY 62 LHR → AUH 21:30') => extractBooking({ subject: 'Fwd: flight', text },
    { ollama: model({ ...FLIGHT, details: { airline: 'Etihad Airways', ...details } }) });

  it('missing: the printed EY 62', async () => {
    const { booking } = await run({});
    valid(booking);
    expect(booking.details.flight_number).toBe('EY 62');
    expect(extractLog()).toMatch(/flightno=email/);
  });

  it('only digits: "62" becomes the printed EY 62', async () => {
    const { booking } = await run({ flight_number: '62' });
    expect(booking.details.flight_number).toBe('EY 62');
    expect(extractLog()).toMatch(/flightno=email/);
  });

  it('only digits not printed with the code: kept as given', async () => {
    const { booking } = await run({ flight_number: '77' });
    expect(booking.details.flight_number).toBe('77');
    expect(extractLog()).toMatch(/flightno=model/);
  });

  it('"SMART" is a fare, not a flight number: moved to an empty fare', async () => {
    const { booking } = await run({ flight_number: 'SMART' });
    expect(booking.details).toMatchObject({ flight_number: 'EY 62', fare: 'SMART' });
  });

  it('"SMART" with a fare already given: dropped', async () => {
    const { booking } = await run({ flight_number: 'SMART', fare: 'Economy Saver' });
    expect(booking.details).toMatchObject({ flight_number: 'EY 62', fare: 'Economy Saver' });
  });

  it('a good flight number from the model is kept', async () => {
    const { booking } = await run({ flight_number: 'EY 404' });
    expect(booking.details.flight_number).toBe('EY 404');
    expect(extractLog()).toMatch(/flightno=model/);
  });

  it('none anywhere: flightno=none', async () => {
    const { booking } = await run({}, 'Your trip\nLHR → AUH');
    expect(booking.details.flight_number).toBeUndefined();
    expect(extractLog()).toMatch(/flightno=none/);
  });

  it('the log never carries the flight number', async () => {
    await run({});
    expect(allLogs()).not.toContain('EY 62');
  });
});

describe('fare clean-up (C6)', () => {
  it.each(['Non-stop', 'Direct', 'Non-Refundable', '1 stop'])('a fare of %s is removed quietly', async (fare) => {
    const { booking, flags } = await extractBooking({ subject: 'Fwd: flight', text: 'LHR → AUH' },
      { ollama: model({ ...FLIGHT, details: { fare } }) });
    expect(booking.details.fare).toBeUndefined();
    expect(flags).not.toContainEqual(expect.objectContaining({ field: 'details.fare' }));
    expect(extractLog()).not.toMatch(/dropped=/);
  });

  it('a real fare name is kept', async () => {
    const { booking } = await extractBooking({ subject: 'Fwd: flight', text: 'LHR → AUH' },
      { ollama: model({ ...FLIGHT, details: { fare: 'Economy flex' } }) });
    expect(booking.details.fare).toBe('Economy flex');
  });
});

describe('the provider from the forwarded header (C7)', () => {
  const STAY = { type: 'stay', title: 'Example Lodge', start_local: '2027-02-01T14:00', start_place: { name: 'Example Lodge', city: 'Vientiane', country: 'LA' } };

  it('a booking site in the From line is the provider', async () => {
    const text = '---------- Forwarded message ---------\nFrom: Booking.com <noreply@example.com>\n\nYour stay';
    const { booking } = await extractBooking({ subject: 'Fwd: stay', text }, { ollama: model({ ...STAY, provider: 'Example Lodge' }) });
    expect(booking.provider).toBe('Booking.com');
    expect(booking.title).toBe('Example Lodge');
  });

  it('a stay whose provider is its own hotel takes the sender\'s name', async () => {
    const text = 'From: Example Stays Group <hello@example.com>\nYour stay';
    const { booking } = await extractBooking({ subject: 'Fwd: stay', text }, { ollama: model({ ...STAY, provider: 'example lodge' }) });
    expect(booking.provider).toBe('Example Stays Group');
  });

  it('a stay with its own provider keeps it', async () => {
    const text = 'From: Someone Else <x@example.com>\nYour stay';
    const { booking } = await extractBooking({ subject: 'Fwd: stay', text }, { ollama: model({ ...STAY, provider: 'Example Chain' }) });
    expect(booking.provider).toBe('Example Chain');
  });

  it('the display name never reaches the logs', async () => {
    const text = 'From: Uniquely Named Sender <x@example.com>\nYour stay';
    await extractBooking({ subject: 'Fwd: stay', text }, { ollama: model({ ...STAY, provider: 'Example Lodge' }) });
    expect(allLogs()).not.toContain('Uniquely Named Sender');
  });
});

describe('references read in code (C8)', () => {
  it('missing from the model: the printed reference', async () => {
    const { booking } = await extractBooking({ subject: 'Fwd: flight', text: 'Booking Reference: ZX9QWE\nLHR → AUH' },
      { ollama: model(FLIGHT) });
    expect(booking.reference).toBe('ZX9QWE');
    expect(extractLog()).toMatch(/ref=email/);
    expect(allLogs()).not.toContain('ZX9QWE');
  });

  it('given by the model: kept', async () => {
    const { booking } = await extractBooking({ subject: 'Fwd: flight', text: 'Booking Reference: ZX9QWE\nLHR → AUH' },
      { ollama: model({ ...FLIGHT, reference: 'MODEL1' }) });
    expect(booking.reference).toBe('MODEL1');
    expect(extractLog()).toMatch(/ref=model/);
  });

  it('none printed: ref=none', async () => {
    await extractBooking({ subject: 'Fwd: flight', text: 'LHR → AUH' }, { ollama: model(FLIGHT) });
    expect(extractLog()).toMatch(/ref=none/);
  });

  it('a draft the model couldn\'t read still carries the reference and the sender', async () => {
    const text = 'From: Example Ferries <x@example.com>\nReservation number: FE12345\nSomething odd';
    const { method, booking } = await extractBooking({ subject: 'Fwd: odd', text }, { ollama: async () => 'not json' });
    expect(method).toBe('none');
    valid(booking);
    expect(booking).toMatchObject({ type: 'other', reference: 'FE12345', provider: 'Example Ferries' });
    expect(extractLog()).toMatch(/method=none .*ref=email/);
  });
});
