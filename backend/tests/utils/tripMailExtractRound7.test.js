/**
 * Reading a forwarded booking email, round 7 of PR #764 (#731): templates
 * read in code and general fixes. Every email here is made up: no real
 * person, booking, reference or price.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

vi.mock('../../utils/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import { logger } from '../../utils/logger.js';
import { extractBookings } from '../../utils/tripMailExtract.js';
import { CreateBookingSchema } from '../../middleware/validate.js';

// The first booking of a reading seen as one booking with one segment (#768):
// the booking's fields and its first segment's side by side (booking.segments
// is still there, so valid(booking) checks the whole create body), and its
// booking and first-segment flags as one list (their field names differ)
async function extractOne(email, opts) {
  const result = await extractBookings(email, opts);
  const [{ booking: body, flags: split }] = result.bookings;
  return { ...result, body, booking: { ...body, ...body.segments[0] }, flags: [...split.booking, ...split.segments[0]], split };
}

const fixture = (name) => readFileSync(fileURLToPath(new URL(`../fixtures/trip-mail/${name}`, import.meta.url)), 'utf8');
const noModel = vi.fn(async () => { throw new Error('model should not be called'); });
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
    const { booking, flags } = await extractOne({ subject: 'Fwd: flight', text: 'Your flight\nDeparts 21:30\nArrives 16:35' },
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

  it('no place names, the email prints Gatwick Airport then Suvarnabhumi Airport: LGW and BKK', async () => {
    const { booking } = await extractOne({ subject: 'Fwd: flight', text: 'Leaving Gatwick Airport at 21:30\nLanding at Suvarnabhumi Airport 16:35' },
      { ollama: model(FLIGHT) });
    expect(codes(booking)).toEqual(['LGW', 'BKK']);
  });

  it('short names only in prose give no code', async () => {
    const { booking } = await extractOne({ subject: 'Fwd: flight', text: 'Parking at Gatwick is cheaper than Heathrow' },
      { ollama: model(FLIGHT) });
    expect(codes(booking)).toEqual([undefined, undefined]);
  });
});

describe('countries and cities (C4, C5)', () => {
  it('an alpha-3 country places a stay; the address shows the alpha-2 code', async () => {
    const { booking, flags } = await extractOne({ subject: 'Fwd: stay', text: 'Your stay' }, {
      ollama: model({ type: 'stay', title: 'Example Lodge', start_local: '2027-02-01T14:00', end_local: '2027-02-03T11:00',
        start_place: { name: 'Example Lodge', city: 'Vientiane', country: 'LAO' } }),
    });
    valid(booking);
    expect(booking.start_tz).toBe('Asia/Vientiane');
    expect(booking.start_place.address).toBe('Vientiane, LA');
    expect(flags.filter((f) => f.field === 'start_tz')).toEqual([]);
  });

  it('Guernsey as the city: the island\'s zone, not flagged', async () => {
    const { booking, flags } = await extractOne({ subject: 'Fwd: stay', text: 'Your stay' }, {
      ollama: model({ type: 'stay', title: 'Example House', start_local: '2027-02-01T14:00',
        start_place: { name: 'Example House', city: 'Guernsey' } }),
    });
    expect(booking.start_tz).toBe('Europe/Guernsey');
    expect(flags.filter((f) => f.field === 'start_tz')).toEqual([]);
  });

  it('a flight to Luang Prabang with no code printed: LPQ from the city', async () => {
    const { booking, flags } = await extractOne({ subject: 'Fwd: flight', text: 'Your flight' }, {
      ollama: model({ ...FLIGHT, start_place: { city: 'Bangkok' }, end_place: { city: 'Luang Prabang', country: 'LAO' } }),
    });
    expect(booking.details.arrival_airport).toBe('LPQ');
    expect(booking.end_tz).toBe('Asia/Vientiane');
    expect(flags).toContainEqual({ field: 'details.arrival_airport', reason: 'code-from-city' });
  });
});

describe('flight numbers read in code (C1)', () => {
  const run = (details, text = 'Your trip\nEY 62 LHR → AUH 21:30') => extractOne({ subject: 'Fwd: flight', text },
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
    const { booking, flags } = await extractOne({ subject: 'Fwd: flight', text: 'LHR → AUH' },
      { ollama: model({ ...FLIGHT, details: { fare } }) });
    expect(booking.details.fare).toBeUndefined();
    expect(flags).not.toContainEqual(expect.objectContaining({ field: 'details.fare' }));
    expect(extractLog()).not.toMatch(/dropped=/);
  });

  it('a real fare name is kept', async () => {
    const { booking } = await extractOne({ subject: 'Fwd: flight', text: 'LHR → AUH' },
      { ollama: model({ ...FLIGHT, details: { fare: 'Economy flex' } }) });
    expect(booking.details.fare).toBe('Economy flex');
  });
});

describe('the provider from the forwarded header (C7)', () => {
  const STAY = { type: 'stay', title: 'Example Lodge', start_local: '2027-02-01T14:00', start_place: { name: 'Example Lodge', city: 'Vientiane', country: 'LA' } };

  it('a booking site in the From line is the provider', async () => {
    const text = '---------- Forwarded message ---------\nFrom: Booking.com <noreply@example.com>\n\nYour stay';
    const { booking } = await extractOne({ subject: 'Fwd: stay', text }, { ollama: model({ ...STAY, provider: 'Example Lodge' }) });
    expect(booking.provider).toBe('Booking.com');
    expect(booking.title).toBe('Example Lodge');
  });

  it('a stay whose provider is its own hotel takes the sender\'s name', async () => {
    const text = 'From: Example Hotels Group <hello@example.com>\nYour stay';
    const { booking } = await extractOne({ subject: 'Fwd: stay', text }, { ollama: model({ ...STAY, provider: 'example lodge' }) });
    expect(booking.provider).toBe('Example Hotels Group');
  });

  it('a sender that looks like a person is never the provider (batch review)', async () => {
    const text = 'From: Sam Example <sam@example.com>\nYour stay';
    const { booking } = await extractOne({ subject: 'Fwd: stay', text }, { ollama: model({ ...STAY, provider: 'Example Lodge' }) });
    expect(booking.provider).toBe('Example Lodge');
    const none = await extractOne({ subject: 'Fwd: odd', text: 'From: Sam Example <sam@example.com>\nBooking reference: AB12345' }, { ollama: async () => 'x' });
    expect(none.booking).not.toHaveProperty('provider');
  });

  it('in a forward chain the innermost (last) From wins', async () => {
    const text = 'From: Sam Example <sam@example.com>\nSent: today\n---\nFrom: Booking.com <noreply@example.com>\nYour stay';
    const { booking } = await extractOne({ subject: 'Fwd: stay', text }, { ollama: model({ ...STAY, provider: 'Example Lodge' }) });
    expect(booking.provider).toBe('Booking.com');
  });

  it('a stay with its own provider keeps it', async () => {
    const text = 'From: Someone Else <x@example.com>\nYour stay';
    const { booking } = await extractOne({ subject: 'Fwd: stay', text }, { ollama: model({ ...STAY, provider: 'Example Chain' }) });
    expect(booking.provider).toBe('Example Chain');
  });

  it('the display name never reaches the logs', async () => {
    const text = 'From: Uniquely Named Sender <x@example.com>\nYour stay';
    await extractOne({ subject: 'Fwd: stay', text }, { ollama: model({ ...STAY, provider: 'Example Lodge' }) });
    expect(allLogs()).not.toContain('Uniquely Named Sender');
  });
});

describe('references read in code (C8)', () => {
  it('missing from the model: the printed reference', async () => {
    const { booking } = await extractOne({ subject: 'Fwd: flight', text: 'Booking Reference: ZX9QWE\nLHR → AUH' },
      { ollama: model(FLIGHT) });
    expect(booking.reference).toBe('ZX9QWE');
    expect(extractLog()).toMatch(/ref=email/);
    expect(allLogs()).not.toContain('ZX9QWE');
  });

  it('given by the model: kept', async () => {
    const { booking } = await extractOne({ subject: 'Fwd: flight', text: 'Booking Reference: ZX9QWE\nLHR → AUH' },
      { ollama: model({ ...FLIGHT, reference: 'MODEL1' }) });
    expect(booking.reference).toBe('MODEL1');
    expect(extractLog()).toMatch(/ref=model/);
  });

  it('none printed: ref=none', async () => {
    await extractOne({ subject: 'Fwd: flight', text: 'LHR → AUH' }, { ollama: model(FLIGHT) });
    expect(extractLog()).toMatch(/ref=none/);
  });

  it('a draft the model couldn\'t read still carries the reference and the sender', async () => {
    const text = 'From: Example Ferries <x@example.com>\nReservation number: FE12345\nSomething odd';
    const { method, booking } = await extractOne({ subject: 'Fwd: odd', text }, { ollama: async () => 'not json' });
    expect(method).toBe('none');
    valid(booking);
    expect(booking).toMatchObject({ type: 'other', reference: 'FE12345', provider: 'Example Ferries' });
    expect(extractLog()).toMatch(/method=none .*ref=email/);
  });
});

describe('the Aurigny template (A)', () => {
  const RECEIVED = '2027-01-02T09:12:00Z';
  const read = (text, subject = 'Fwd: Your booking confirmation', ollama = noModel) => extractOne({ subject, text, receivedAt: RECEIVED }, { ollama });

  it('a return: one booking read in code, a segment per leg, no model call', async () => {
    const { method, booking, bookings, body, flags, split, marker } = await read(fixture('aurigny-return.txt'));
    expect(method).toBe('template:aurigny');
    expect(bookings).toHaveLength(1);
    expect(body.segments).toHaveLength(2);
    valid(booking);
    expect(booking).toMatchObject({
      type: 'flight', title: 'Flight GCI → LGW / LCY → GCI', provider: 'Aurigny', reference: 'QX7RTA',
      start_date: '2027-03-05', start_time: '07:10', start_tz: 'Europe/Guernsey', end_date: '2027-03-05', end_time: '08:05', end_tz: 'Europe/London',
      start_place: { name: 'Guernsey Airport (GCI)', lat: expect.any(Number) },
      end_place: { name: 'London Gatwick Airport (LGW)', lat: expect.any(Number) },
      details: { airline: 'Aurigny', flight_number: 'GR0123', departure_airport: 'GCI', arrival_airport: 'LGW', fare: 'SMART' },
    });
    // the S follows the destination: an arrival terminal, which the booking has no field for
    expect(booking.details).not.toHaveProperty('terminal');
    expect(booking).not.toHaveProperty('notes');
    expect(flags).toEqual([]);
    expect(split).toEqual({ booking: [], segments: [[], []] });
    expect(marker).toMatch(/method=template:aurigny type=flight legs=2 .*bookings=1 segments=2$/);
    expect(noModel).not.toHaveBeenCalled();
    expect(allLogs()).not.toMatch(/QX7RTA|Guernsey|GCI|Example/);
  });

  it('the second leg is the booking\'s second segment, with its own times, zones and details', async () => {
    const { body } = await read(fixture('aurigny-return.txt'));
    expect(body.segments[1]).toMatchObject({
      kind: 'flight', start_date: '2027-03-19', start_time: '17:40', start_tz: 'Europe/London',
      end_date: '2027-03-19', end_time: '19:00', end_tz: 'Europe/Guernsey',
      details: { flight_number: 'GR0456', fare: 'LITE', departure_airport: 'LCY', arrival_airport: 'GCI' },
    });
  });

  it('a one-way: one flight, one segment, no notes', async () => {
    const { method, booking, body } = await read(fixture('aurigny-oneway.txt'));
    expect(method).toBe('template:aurigny');
    expect(body.segments).toHaveLength(1);
    expect(booking).toMatchObject({ title: 'Flight JER → GCI', reference: 'KL4MNB', start_tz: 'Europe/Jersey', start_date: '2027-06-12', start_time: '08:30' });
    expect(booking).not.toHaveProperty('notes');
  });

  it('the Aurigny name in the subject is enough to recognise it', async () => {
    const text = fixture('aurigny-oneway.txt').replace('From: Aurigny <noreply@example.com>', '');
    expect((await read(text, 'Fwd: Aurigny booking')).method).toBe('template:aurigny');
  });

  it('without Aurigny in the sender or subject the template is not used', async () => {
    const text = fixture('aurigny-oneway.txt').replace('From: Aurigny <noreply@example.com>', 'From: Someone <x@example.com>');
    const ollama = vi.fn(async () => '{}');
    expect((await read(text, 'Fwd: booking', ollama)).method).toBe('none');
    expect(ollama).toHaveBeenCalled();
  });

  it('a terminal letter after the origin is the departure terminal', async () => {
    const text = fixture('aurigny-oneway.txt').replace('Jersey Guernsey', 'London Gatwick N Guernsey');
    const { booking } = await read(text);
    expect(booking.details).toMatchObject({ departure_airport: 'LGW', terminal: 'North' });
  });

  it('an arrival before the departure time is the next day', async () => {
    const text = fixture('aurigny-oneway.txt').replace('08:30 08:55', '23:30 00:25');
    const { booking } = await read(text);
    expect(booking).toMatchObject({ start_date: '2027-06-12', start_time: '23:30', end_date: '2027-06-13', end_time: '00:25' });
  });

  it('Paris Charles de Gaulle and Paris CDG are both CDG', async () => {
    for (const name of ['Paris Charles de Gaulle', 'Paris CDG']) {
      const { booking } = await read(fixture('aurigny-oneway.txt').replace('Jersey Guernsey', `Guernsey ${name}`));
      expect(booking.details.arrival_airport).toBe('CDG');
    }
  });

  it('an unknown place name: no template, the model reads it, and the miss is logged', async () => {
    const text = fixture('aurigny-oneway.txt').replace('Jersey Guernsey', 'Atlantis Guernsey');
    const ollama = vi.fn(async () => '{}');
    const { method } = await read(text, 'Fwd: booking', ollama);
    expect(ollama).toHaveBeenCalled();
    expect(method).toBe('none');
    expect(extractLog()).toMatch(/template=aurigny-miss reason=route/);
    expect(allLogs()).not.toContain('Atlantis');
  });

  it('a missing time line: no template, the model reads it', async () => {
    const text = fixture('aurigny-oneway.txt').replace('08:30 08:55\n', '');
    const ollama = vi.fn(async () => '{}');
    await read(text, 'Fwd: booking', ollama);
    expect(ollama).toHaveBeenCalled();
    expect(extractLog()).toMatch(/template=aurigny-miss reason=times/);
  });

  it('one bad leg of two: no template result at all', async () => {
    const text = fixture('aurigny-return.txt').replace('17:40 19:00', 'soon');
    const ollama = vi.fn(async () => '{}');
    expect((await read(text, 'Fwd: booking', ollama)).method).toBe('none');
    expect(ollama).toHaveBeenCalled();
  });

  it('no leg lines: a miss with reason no-legs', async () => {
    const ollama = vi.fn(async () => '{}');
    await read('From: Aurigny <noreply@example.com>\nBooking Reference: QX7RTA\nYour trip was cancelled', 'Fwd: x', ollama);
    expect(extractLog()).toMatch(/template=aurigny-miss reason=no-legs/);
  });

  it.each([
    ['05 Mar 27', '2027-03-05'], ['5 Mar 28', '2028-03-05'], ['29 Feb 28', '2028-02-29'], ['01 Jan 30', '2030-01-01'],
  ])('the date "%s" is %s', async (printed, date) => {
    const { booking } = await read(fixture('aurigny-oneway.txt').replace('12 Jun 27', printed));
    expect(booking.start_date).toBe(date);
  });

  it.each(['29 Feb 27', '31 Apr 27', '05 Foo 27'])('an impossible date "%s": a miss', async (printed) => {
    const ollama = vi.fn(async () => '{}');
    await read(fixture('aurigny-oneway.txt').replace('12 Jun 27', printed), 'Fwd: x', ollama);
    expect(ollama).toHaveBeenCalled();
    expect(extractLog()).toMatch(/template=aurigny-miss reason=/);
  });
});

describe('the Booking.com stay template (B)', () => {
  const RECEIVED = '2027-01-02T18:40:00Z';
  const SUBJECT = 'Fwd: Your booking is confirmed at Example Garden Lodge';
  const read = (text, ollama = model({}), subject = SUBJECT) => extractOne({ subject, text, receivedAt: RECEIVED }, { ollama });

  it('reads the stay in code: reference, provider, hotel, check-in and check-out windows, room, address, zone', async () => {
    const { method, booking, flags, marker } = await read(fixture('booking-com-stay.txt'));
    expect(method).toBe('template:booking');
    valid(booking);
    expect(booking).toMatchObject({
      type: 'stay', title: 'Example Garden Lodge', provider: 'Booking.com', reference: '1234567890',
      start_date: '2027-03-10', start_time: '14:00', start_tz: 'Asia/Bangkok',
      end_date: '2027-03-12', end_time: '12:00', end_tz: 'Asia/Bangkok',
      start_place: { name: 'Example Garden Lodge', address: '12 Example Road, 50200 Chiang Mai, Thailand' },
      details: { room_type: 'Standard Double Room' },
    });
    expect(flags).toEqual([]);
    expect(marker).toMatch(/method=template:booking type=stay model=ok ref=email .*zones=city,start/);
    expect(allLogs()).not.toMatch(/1234567890|Garden|Chiang|4821/);
  });

  it('the model fills what the template doesn\'t, and never overrides it', async () => {
    const text = fixture('booking-com-stay.txt').replace(/^Your reservation.*\n/m, '');
    const { booking } = await read(text, model({
      type: 'stay', title: 'Wrong Hotel', reference: 'WRONG1', start_local: '2027-04-01T15:00',
      details: { room_type: 'Deluxe Twin' }, notes: 'Breakfast included',
    }));
    expect(booking).toMatchObject({ title: 'Example Garden Lodge', reference: '1234567890', start_date: '2027-03-10', start_time: '14:00', notes: 'Breakfast included' });
    expect(booking.details.room_type).toBe('Deluxe Twin');
  });

  it('a model that fails: the template alone', async () => {
    const { method, booking, marker } = await read(fixture('booking-com-stay.txt'), async () => { throw new Error('down'); });
    expect(method).toBe('template:booking');
    expect([booking.start_date, booking.start_time]).toEqual(['2027-03-10', '14:00']);
    expect(marker).toMatch(/model=error/);
  });

  it('no window printed: one stay booking, one date-only segment, no check-in time assumed (#768)', async () => {
    const text = fixture('booking-com-stay.txt').replace(' (14:00 - 23:00)', '').replace(' (05:00 - 12:00)', '');
    const { bookings, body, booking, flags, marker } = await read(text);
    expect(bookings).toHaveLength(1);
    expect(body.type).toBe('stay');
    expect(body.segments).toHaveLength(1);
    expect(booking).toMatchObject({ kind: 'stay', start_date: '2027-03-10', start_time: null, end_date: '2027-03-12', end_time: null });
    expect(flags.some((f) => f.reason === 'time-assumed')).toBe(false);
    expect(marker).not.toMatch(/assumed=/);
    expect(marker).toMatch(/bookings=1 segments=1$/);
  });

  it('a 12-hour window', async () => {
    const text = fixture('booking-com-stay.txt').replace('(14:00 - 23:00)', '(2:00 PM - 11:00 PM)').replace('(05:00 - 12:00)', '(5:00 AM - 12:00 PM)');
    const { booking } = await read(text);
    expect(booking).toMatchObject({ start_date: '2027-03-10', start_time: '14:00', end_date: '2027-03-12', end_time: '12:00' });
  });

  it('a city and country that place nothing: the printed offset, flagged zone-offset', async () => {
    const text = fixture('booking-com-stay.txt').replace('in Chiang Mai is', 'in Springfield is')
      .replace('50200 Chiang Mai, Thailand', '10100 Springfield, United States').replace('[+07]', '[-05]');
    const { booking, flags } = await read(text);
    expect(booking).toMatchObject({ start_tz: 'Etc/GMT+5', end_tz: 'Etc/GMT+5' });
    expect(flags).toContainEqual({ field: 'start_tz', reason: 'zone-offset' });
  });

  it('the hotel from the "is expecting you" line when the subject doesn\'t name it', async () => {
    const { booking } = await read(fixture('booking-com-stay.txt'), model({}), 'Fwd: Your booking');
    expect(booking.title).toBe('Example Garden Lodge');
  });

  it('recognised without the sender by Confirmation plus Check-in and Check-out', async () => {
    const text = fixture('booking-com-stay.txt').replace('From: Booking.com <noreply@example.com>', '');
    expect((await read(text)).method).toBe('template:booking');
  });

  it('the same layout from a hotel that never mentions Booking.com keeps the model\'s provider', async () => {
    const text = fixture('booking-com-stay.txt').replace('From: Booking.com <noreply@example.com>', '').replace(/^Booking\.com\n/m, '');
    const { method, booking } = await read(text, model({ type: 'stay', provider: 'Example Hotels' }), 'Fwd: Your stay');
    expect(method).toBe('template:booking');
    expect(booking.provider).toBe('Example Hotels');
  });

  it('a check-in date that doesn\'t read: the model alone, logged as a miss', async () => {
    const text = fixture('booking-com-stay.txt').replace('Check-in Wednesday, 10 March 2027', 'Check-in soon');
    const { method } = await read(text, model({ type: 'stay', title: 'Example Garden Lodge', start_local: '2027-03-10T14:00' }));
    expect(method).toBe('model');
    expect(extractLog()).toMatch(/template=booking-miss reason=checkin/);
  });
});

describe('the tour fallback (C9)', () => {
  const RECEIVED = '2026-11-01T10:00:00Z';
  const read = (text, ollama = model({})) => extractOne({ subject: 'Fwd: Your adventure is booked', text, receivedAt: RECEIVED }, { ollama });

  it('a trip name and date range the model couldn\'t read: a tour with one date-only stay from the first day to the last (#768)', async () => {
    const { method, body, booking, flags, split, marker } = await read(fixture('tour-dates.txt'));
    expect(method).toBe('template:tour');
    valid(body);
    expect(body).toMatchObject({ type: 'tour', title: 'Mekong Explorer', provider: 'Example Adventure Tours', reference: 'EA123456' });
    expect(body.segments).toEqual([{
      kind: 'stay', start_date: '2027-01-30', start_time: null, start_tz: 'Asia/Vientiane',
      end_date: '2027-02-11', end_time: null, end_tz: 'Asia/Vientiane',
      start_place: { city: 'Luang Prabang', country: 'Laos' },
    }]);
    expect(booking).toMatchObject({ start_time: null, end_time: null });
    expect(flags).toEqual([]);   // a city's zone, no invented times
    expect(split).toEqual({ booking: [], segments: [[]] });
    expect(marker).toMatch(/method=template:tour type=tour ref=email zones=city,city model=\S+ bookings=1 segments=1$/);
    expect(marker).not.toMatch(/assumed=/);
    expect(allLogs()).not.toMatch(/Mekong|Luang|EA123456|Example Adventure Tours/);
  });

  it('"Trip Date: Jan 15 - 27, 2027" and a country only: the country\'s zone, flagged', async () => {
    const text = fixture('tour-dates.txt').replace('Trip: ', 'Trip Name: ').replace(/^Dates:.*$/m, 'Trip Date: Jan 15 - 27, 2027')
      .replace('Destination: Luang Prabang, Laos', 'Destination: Laos');
    const { booking, flags } = await read(text);
    expect(booking).toMatchObject({ start_date: '2027-01-15', start_time: null, end_date: '2027-01-27', end_time: null, start_tz: 'Asia/Vientiane' });
    expect(flags).toContainEqual({ field: 'start_tz', reason: 'zone-country' });
  });

  it('"Mar 3 - Apr 2, 2027" with no destination: the fallback zone, flagged', async () => {
    const text = fixture('tour-dates.txt').replace(/^Dates:.*$/m, 'When: Mar 3 - Apr 2, 2027').replace(/^Destination:.*\n/m, '');
    const { booking, flags } = await read(text);
    expect(booking).toMatchObject({ start_date: '2027-03-03', start_time: null, end_date: '2027-04-02', end_time: null, start_tz: 'Europe/London' });
    expect(booking).not.toHaveProperty('start_place');
    expect(flags).toContainEqual({ field: 'start_tz', reason: 'zone-fallback' });
  });

  it('no trip name: the plain draft', async () => {
    const { method } = await read(fixture('tour-dates.txt').replace(/^Trip:.*\n/m, ''));
    expect(method).toBe('none');
  });

  it('a model that did read it wins', async () => {
    const { method } = await read(fixture('tour-dates.txt'), model({ type: 'activity', title: 'Mekong Explorer', start_local: '2027-01-30T08:00' }));
    expect(method).toBe('model');
  });

  it('a model error: still the tour', async () => {
    const { method } = await read(fixture('tour-dates.txt'), async () => { throw new Error('down'); });
    expect(method).toBe('template:tour');
  });
});

describe('the model is asked once', () => {
  it('a Booking.com stay asks the model once', async () => {
    const text = fixture('booking-com-stay.txt');
    const ollama = vi.fn(async () => JSON.stringify({ type: 'stay', title: 'Example Garden Lodge', start_local: '2027-03-10T14:00' }));
    await extractOne({ subject: 'Fwd: stay', text, receivedAt: '2027-01-02T00:00:00Z' }, { ollama });
    expect(ollama).toHaveBeenCalledTimes(1);
  });

  it('a model that fails with no template: one call, a plain draft', async () => {
    const ollama = vi.fn(async () => { throw new Error('down'); });
    const { method } = await extractOne({ subject: 'Fwd: x', text: 'nothing' }, { ollama });
    expect(method).toBe('none');
    expect(ollama).toHaveBeenCalledTimes(1);
    expect(extractLog()).toBe('');
    expect(logger.warn.mock.calls.flat().join('\n')).toMatch(/method=none reason=model-error err=Error ref=none/);
  });
});

describe('flightno-email: a number read for an airline not in the list (batch review)', () => {
  it('flagged for an unknown airline', async () => {
    const { booking, flags } = await extractOne({ subject: 'Fwd: flight', text: 'Example Air JQ 501 LHR → AUH' },
      { ollama: model({ ...FLIGHT, details: { airline: 'Example Air' } }) });
    expect(booking.details.flight_number).toBe('JQ 501');
    expect(flags).toContainEqual({ field: 'details.flight_number', reason: 'flightno-email' });
  });

  it('not flagged for a known airline', async () => {
    const { flags } = await extractOne({ subject: 'Fwd: flight', text: 'EY 62 LHR → AUH' },
      { ollama: model({ ...FLIGHT, details: { airline: 'Etihad' } }) });
    expect(flags).not.toContainEqual(expect.objectContaining({ reason: 'flightno-email' }));
  });
});

describe('Booking.com printed offsets with no Etc zone (batch review)', () => {
  it.each(['[-03:30]', '[+44]'])('%s gives no zone of its own: the fallback, flagged', async (off) => {
    const text = fixture('booking-com-stay.txt').replace('in Chiang Mai is', 'in Nowhereville is')
      .replace('50200 Chiang Mai, Thailand', '1 Road, Atlantis').replace('[+07]', off);
    const { booking, flags } = await extractOne({ subject: 'Fwd: x', text, receivedAt: '2027-01-02T00:00:00Z' }, { ollama: model({}) });
    expect(booking.start_tz).toBe('Europe/London');
    expect(flags).toContainEqual({ field: 'start_tz', reason: 'zone-fallback' });
  });
});
