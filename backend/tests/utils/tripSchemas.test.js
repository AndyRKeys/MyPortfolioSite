import { describe, it, expect } from 'vitest';
import {
  CreateTripSchema, UpdateTripSchema,
  CreateBookingSchema, UpdateBookingSchema, ShiftBookingSchema, SegmentSchema, SegmentUpdateSchema,
  SegmentDetailsSchemas, DaysSchema, BOOKING_TYPES, SEGMENT_KINDS, flagFitsKind,
} from '../../middleware/validate.js';
import {
  TRIPS_RATE_WINDOW_MS, TRIPS_RATE_LIMIT, TRIP_TITLE_MAX, TRIP_NOTES_MAX,
} from '../../utils/constants.js';

const SEG_ID = '1b9d6bcd-bbfd-4b2d-9b5d-ab8dfbbd4bed';
const SEG_ID_2 = '6f1c2a9e-3d4b-4c5a-8e7f-0a1b2c3d4e5f';

const segment = (over = {}) => ({
  kind: 'flight', start_date: '2027-03-12', start_time: '14:05', start_tz: 'Europe/Lisbon', ...over,
});
const booking = (over = {}) => ({ type: 'flight', title: 'LIS to NRT', segments: [segment()], ...over });
// A booking with one segment changed
const withSegment = (over = {}) => booking({ segments: [segment(over)] });
const segmentsOf = (n) => Array.from({ length: n }, () => segment({ kind: 'stay', start_time: null }));

describe('trip constants', () => {
  it('has the agreed values', () => {
    expect(TRIPS_RATE_WINDOW_MS).toBe(15 * 60 * 1000);
    expect(TRIPS_RATE_LIMIT).toBe(300);
    expect(TRIP_TITLE_MAX).toBe(200);
    expect(TRIP_NOTES_MAX).toBe(10000);
  });
});

describe('CreateTripSchema', () => {
  const trip = (over = {}) => ({ name: 'Japan', start_date: '2027-03-10', end_date: '2027-03-24', ...over });

  it('accepts a trip and trims the name', () => {
    const r = CreateTripSchema.safeParse(trip({ name: '  Japan  ', note: 'Cherry blossom' }));
    expect(r.success).toBe(true);
    expect(r.data.name).toBe('Japan');
  });

  it('rejects a blank or 201-character name', () => {
    expect(CreateTripSchema.safeParse(trip({ name: '   ' })).success).toBe(false);
    expect(CreateTripSchema.safeParse(trip({ name: 'a'.repeat(201) })).success).toBe(false);
    expect(CreateTripSchema.safeParse(trip({ name: 'a'.repeat(200) })).success).toBe(true);
  });

  it('rejects 30 February and a missing date', () => {
    expect(CreateTripSchema.safeParse(trip({ start_date: '2027-02-30' })).success).toBe(false);
    expect(CreateTripSchema.safeParse({ name: 'x', start_date: '2027-03-10' }).success).toBe(false);
  });

  it('rejects an end before the start, allows a one-day trip', () => {
    const r = CreateTripSchema.safeParse(trip({ end_date: '2027-03-09' }));
    expect(r.success).toBe(false);
    expect(r.error.issues[0].path).toEqual(['end_date']);
    expect(CreateTripSchema.safeParse(trip({ end_date: '2027-03-10' })).success).toBe(true);
  });

  it('rejects a note over 10,000 characters and a NUL', () => {
    expect(CreateTripSchema.safeParse(trip({ note: 'a'.repeat(10001) })).success).toBe(false);
    expect(CreateTripSchema.safeParse(trip({ note: 'a\0b' })).success).toBe(false);
  });
});

describe('UpdateTripSchema', () => {
  it('accepts one field, rejects an empty body', () => {
    expect(UpdateTripSchema.safeParse({ note: null }).success).toBe(true);
    expect(UpdateTripSchema.safeParse({}).success).toBe(false);
  });

  it('checks end against start when both are sent', () => {
    expect(UpdateTripSchema.safeParse({ start_date: '2027-03-10', end_date: '2027-03-01' }).success).toBe(false);
    expect(UpdateTripSchema.safeParse({ end_date: '2027-03-01' }).success).toBe(true);
  });
});

describe('BOOKING_TYPES and SEGMENT_KINDS', () => {
  it('a booking has seven types, a segment six kinds (no tour)', () => {
    expect(BOOKING_TYPES).toEqual(['flight', 'transport', 'stay', 'car', 'activity', 'tour', 'other']);
    expect(SEGMENT_KINDS).toEqual(['flight', 'transport', 'stay', 'car', 'activity', 'other']);
  });
});

describe('CreateBookingSchema', () => {
  it('accepts a minimal booking and trims the title', () => {
    const r = CreateBookingSchema.safeParse(booking({ title: '  LIS to NRT ' }));
    expect(r.success).toBe(true);
    expect(r.data.title).toBe('LIS to NRT');
  });

  it('accepts a full booking with places, days and several segments', () => {
    const r = CreateBookingSchema.safeParse(booking({
      type: 'tour', provider: 'Made-up Tours', reference: 'ABC123', notes: 'Bring boots',
      days: [{ offset: 0, lines: ['Meet the group', 'Welcome dinner'] }, { offset: 1, lines: ['Walk'] }],
      segments: [
        segment({
          end_date: '2027-03-13', end_time: '09:40', end_tz: 'Asia/Tokyo',
          start_place: { name: 'Lisbon airport', address: 'Somewhere 1', city: 'Lisbon', country: 'Portugal', lat: 38.77, lng: -9.13 },
          end_place: { name: 'Narita' },
          details: { airline: 'TAP', flight_number: 'TP123', seat: '12A', terminal: '1', checkin_opens: '2027-03-11T14:05' },
        }),
        segment({ kind: 'stay', start_date: '2027-03-13', start_time: null, end_date: '2027-03-15', end_tz: 'Asia/Tokyo', start_tz: 'Asia/Tokyo' }),
      ],
    }));
    expect(r.success, r.error?.message).toBe(true);
    expect(r.data.segments).toHaveLength(2);
    expect(r.data.segments[0].start_place.city).toBe('Lisbon');
    expect(r.data.days[1]).toEqual({ offset: 1, lines: ['Walk'] });
  });

  it.each(['flight', 'transport', 'stay', 'car', 'activity', 'tour', 'other'])('accepts type %s', type => {
    expect(CreateBookingSchema.safeParse(booking({ type })).success).toBe(true);
  });

  it("rejects type 'boat'", () => {
    expect(CreateBookingSchema.safeParse(booking({ type: 'boat' })).success).toBe(false);
  });

  it("refuses 'tour' as a segment kind", () => {
    const r = CreateBookingSchema.safeParse(withSegment({ kind: 'tour' }));
    expect(r.success).toBe(false);
    expect(r.error.issues[0].path).toEqual(['segments', 0, 'kind']);
  });

  it('refuses no segments, an empty list or 61; takes 1 and 60', () => {
    const { segments: _omit, ...noSegments } = booking();
    expect(CreateBookingSchema.safeParse(noSegments).success).toBe(false);
    expect(CreateBookingSchema.safeParse(booking({ segments: [] })).success).toBe(false);
    expect(CreateBookingSchema.safeParse(booking({ segments: segmentsOf(61) })).success).toBe(false);
    expect(CreateBookingSchema.safeParse(booking({ segments: segmentsOf(1) })).success).toBe(true);
    expect(CreateBookingSchema.safeParse(booking({ segments: segmentsOf(60) })).success).toBe(true);
  });

  it('rejects a 201-character title, allows 200', () => {
    expect(CreateBookingSchema.safeParse(booking({ title: 'a'.repeat(201) })).success).toBe(false);
    expect(CreateBookingSchema.safeParse(booking({ title: 'a'.repeat(200) })).success).toBe(true);
  });

  it('rejects notes over 10,000 and a 201-character reference', () => {
    expect(CreateBookingSchema.safeParse(booking({ notes: 'a'.repeat(10001) })).success).toBe(false);
    expect(CreateBookingSchema.safeParse(booking({ reference: 'a'.repeat(201) })).success).toBe(false);
  });

  it('has no status, source or booking-level time fields (stripped)', () => {
    const r = CreateBookingSchema.safeParse(booking({
      status: 'draft', source: 'email', source_message_id: 'x', start_local: '2027-03-12T14:05', details: { seat: '1A' },
    }));
    expect(r.success).toBe(true);
    for (const key of ['status', 'source', 'source_message_id', 'start_local', 'details']) expect(r.data).not.toHaveProperty(key);
  });
});

describe('SegmentSchema', () => {
  it('passes a date-only segment, with no end', () => {
    const r = SegmentSchema.safeParse({ kind: 'stay', start_date: '2027-03-12', start_tz: 'Europe/Lisbon' });
    expect(r.success, r.error?.message).toBe(true);
    expect(SegmentSchema.safeParse(segment({ start_time: null, end_date: '2027-03-14', end_time: null, end_tz: 'Europe/Lisbon' })).success).toBe(true);
  });

  it('refuses an end time without an end date', () => {
    const r = SegmentSchema.safeParse(segment({ end_time: '10:00', end_tz: 'Europe/Lisbon' }));
    expect(r.success).toBe(false);
    expect(r.error.issues.map(i => i.path.join('.'))).toContain('end_date');
  });

  it('refuses an end date without its zone, and a zone without an end date', () => {
    const r = SegmentSchema.safeParse(segment({ end_date: '2027-03-13' }));
    expect(r.success).toBe(false);
    expect(r.error.issues.map(i => i.path.join('.'))).toContain('end_tz');
    expect(SegmentSchema.safeParse(segment({ end_tz: 'Asia/Tokyo' })).success).toBe(false);
    expect(SegmentSchema.safeParse(segment({ end_date: null, end_time: null, end_tz: null })).success).toBe(true);
  });

  it("refuses '24:00', a time with seconds, 30 February, and a date with a time in it", () => {
    expect(SegmentSchema.safeParse(segment({ start_time: '24:00' })).success).toBe(false);
    expect(SegmentSchema.safeParse(segment({ start_time: '14:05:00' })).success).toBe(false);
    expect(SegmentSchema.safeParse(segment({ start_time: '00:00' })).success).toBe(true);
    expect(SegmentSchema.safeParse(segment({ start_time: '23:59' })).success).toBe(true);
    expect(SegmentSchema.safeParse(segment({ start_date: '2027-02-30' })).success).toBe(false);
    expect(SegmentSchema.safeParse(segment({ start_date: '2027-03-12T14:05' })).success).toBe(false);
    expect(SegmentSchema.safeParse(segment({ end_date: '2027-02-30', end_tz: 'Asia/Tokyo' })).success).toBe(false);
    expect(SegmentSchema.safeParse(segment({ end_date: '2027-03-13', end_time: '24:00', end_tz: 'Asia/Tokyo' })).success).toBe(false);
  });

  it('needs a kind, a start date and a start zone', () => {
    for (const key of ['kind', 'start_date', 'start_tz']) {
      const { [key]: _omit, ...rest } = segment();
      expect(SegmentSchema.safeParse(rest).success, key).toBe(false);
    }
  });

  it('does not check end against start (zones decide; the route checks in SQL)', () => {
    expect(SegmentSchema.safeParse(segment({ end_date: '2027-03-12', end_time: '10:00', end_tz: 'Atlantic/Azores' })).success).toBe(true);
  });

  it('saves a zone in its canonical spelling, and an old name by its current one', () => {
    const r = SegmentSchema.parse(segment({ start_tz: 'europe/london', end_date: '2027-03-13', end_tz: 'Asia/Saigon' }));
    expect(r.start_tz).toBe('Europe/London');
    expect(r.end_tz).toBe('Asia/Ho_Chi_Minh');
  });

  it("rejects 'GMT+1' and an unknown zone", () => {
    expect(SegmentSchema.safeParse(segment({ start_tz: 'GMT+1' })).success).toBe(false);
    expect(SegmentSchema.safeParse(segment({ start_tz: 'Mars/Base' })).success).toBe(false);
  });

  it('places take a city and a country, up to 100 characters each', () => {
    const r = SegmentSchema.parse(segment({ start_place: { name: 'Hotel', city: ' Kyoto ', country: 'Japan' } }));
    expect(r.start_place).toEqual({ name: 'Hotel', city: 'Kyoto', country: 'Japan' });
    expect(SegmentSchema.safeParse(segment({ start_place: { city: 'a'.repeat(100) } })).success).toBe(true);
    expect(SegmentSchema.safeParse(segment({ start_place: { city: 'a'.repeat(101) } })).success).toBe(false);
    expect(SegmentSchema.safeParse(segment({ end_place: { country: 'a'.repeat(101) } })).success).toBe(false);
  });

  it('rejects out-of-range coordinates and a long address or name', () => {
    expect(SegmentSchema.safeParse(segment({ start_place: { lat: 91 } })).success).toBe(false);
    expect(SegmentSchema.safeParse(segment({ end_place: { lng: -181 } })).success).toBe(false);
    expect(SegmentSchema.safeParse(segment({ start_place: { address: 'a'.repeat(501) } })).success).toBe(false);
    expect(SegmentSchema.safeParse(segment({ start_place: { name: 'a'.repeat(201) } })).success).toBe(false);
  });

  it('keeps details.seat on a flight segment, strips it on a stay', () => {
    expect(SegmentSchema.parse(segment({ details: { seat: '1A', evil: '<script>', room_type: 'Twin' } })).details).toEqual({ seat: '1A' });
    expect(SegmentSchema.parse(segment({ kind: 'stay', details: { room_type: 'Twin', seat: '1A' } })).details).toEqual({ room_type: 'Twin' });
  });

  it('gives a details issue the segments.<i>.details.<key> path in a booking', () => {
    const r = CreateBookingSchema.safeParse(booking({ segments: [segment(), segment({ details: { checkin_opens: 'soon' } })] }));
    expect(r.success).toBe(false);
    expect(r.error.issues[0].path).toEqual(['segments', 1, 'details', 'checkin_opens']);
  });

  it('checks the checkin_opens format', () => {
    expect(SegmentSchema.safeParse(segment({ details: { checkin_opens: '2027-03-11T14:05' } })).success).toBe(true);
    for (const bad of ['2027-03-11 14:05', '2027-03-11', '14:05', '2027-02-30T10:00', '2027-03-11T14:05Z']) {
      const r = SegmentSchema.safeParse(segment({ details: { checkin_opens: bad } }));
      expect(r.success, bad).toBe(false);
      expect(r.error.issues[0].path).toEqual(['details', 'checkin_opens']);
    }
  });

  it('rejects details that are not an object', () => {
    expect(SegmentSchema.safeParse(segment({ details: 'x' })).success).toBe(false);
  });

  it("takes a flight's airport codes, trimmed and upper-cased, flights only", () => {
    expect(SegmentSchema.parse(segment({ details: { departure_airport: ' lis ', arrival_airport: 'NRT' } })).details)
      .toEqual({ departure_airport: 'LIS', arrival_airport: 'NRT' });
    expect(SegmentSchema.parse(segment({ kind: 'stay', details: { departure_airport: 'LIS' } })).details).toEqual({});
  });

  it('refuses an airport code that is not three letters', () => {
    for (const key of ['departure_airport', 'arrival_airport']) {
      for (const bad of ['LI', 'LISB', 'L1S', 'Lisbon', '', 123, null]) {
        const r = SegmentSchema.safeParse(segment({ details: { [key]: bad } }));
        expect(r.success, `${key}=${bad}`).toBe(false);
        expect(r.error.issues[0].path).toEqual(['details', key]);
      }
    }
  });

  it("takes a flight's fare (PR #764), trimmed, up to 60 characters, flights only", () => {
    expect(SegmentSchema.parse(segment({ details: { fare: ' Economy Smart ' } })).details).toEqual({ fare: 'Economy Smart' });
    const long = SegmentSchema.safeParse(segment({ details: { fare: 'x'.repeat(61) } }));
    expect(long.success).toBe(false);
    expect(long.error.issues[0].path).toEqual(['details', 'fare']);
    expect(SegmentSchema.parse(segment({ kind: 'stay', details: { fare: 'Smart' } })).details).toEqual({});
  });

  it('takes no id: only an update names a stored segment', () => {
    expect(SegmentSchema.parse(segment({ id: SEG_ID }))).not.toHaveProperty('id');
    expect(SegmentUpdateSchema.parse(segment({ id: SEG_ID })).id).toBe(SEG_ID);
    expect(SegmentUpdateSchema.safeParse(segment({ id: 'nope' })).success).toBe(false);
  });
});

describe('SegmentDetailsSchemas', () => {
  it('has one schema per segment kind', () => {
    expect(Object.keys(SegmentDetailsSchemas).sort())
      .toEqual(['activity', 'car', 'flight', 'other', 'stay', 'transport']);
  });

  it('strips every key for kinds without details', () => {
    expect(SegmentDetailsSchemas.other.parse({ seat: '1A' })).toEqual({});
    expect(SegmentDetailsSchemas.car.parse({ pickup_instructions: 'Desk 4', x: 1 })).toEqual({ pickup_instructions: 'Desk 4' });
  });

  // #759: a train or coach ticket's seat and coach
  it('a transport segment keeps seat and coach, and strips unknown keys', () => {
    expect(SegmentDetailsSchemas.transport.parse({ seat: '12A', coach: '7' })).toEqual({ seat: '12A', coach: '7' });
    expect(SegmentDetailsSchemas.transport.parse({ seat: '12A', platform: '11' })).toEqual({ seat: '12A' });
    expect(SegmentDetailsSchemas.transport.parse({})).toEqual({});
  });

  it.each(['seat', 'coach'])('a transport %s over 200 characters is refused', (key) => {
    expect(SegmentDetailsSchemas.transport.safeParse({ [key]: 'x'.repeat(200) }).success).toBe(true);
    expect(SegmentDetailsSchemas.transport.safeParse({ [key]: 'x'.repeat(201) }).success).toBe(false);
  });

  it('a stay segment still strips seat and coach', () => {
    expect(SegmentDetailsSchemas.stay.parse({ seat: '12A', coach: '7', room_type: 'Twin' })).toEqual({ room_type: 'Twin' });
  });

  it('the transport seat and coach can carry review flags', () => {
    expect(flagFitsKind('details.coach', 'transport')).toBe(true);
    expect(flagFitsKind('details.seat', 'transport')).toBe(true);
    expect(flagFitsKind('details.coach', 'flight')).toBe(false);
  });
});

describe('DaysSchema', () => {
  const lines = (n, len = 5) => Array.from({ length: n }, (_, i) => `${i}`.padEnd(len, 'x'));

  it('takes day lines by offset, trimmed, and null', () => {
    expect(DaysSchema.parse([{ offset: 0, lines: ['  Walk  '] }, { offset: 400, lines: lines(20, 300) }]))
      .toEqual([{ offset: 0, lines: ['Walk'] }, { offset: 400, lines: lines(20, 300) }]);
    expect(DaysSchema.parse(null)).toBeNull();
  });

  it.each([
    ['21 lines', [{ offset: 0, lines: lines(21) }]],
    ['a 301-character line', [{ offset: 0, lines: ['a'.repeat(301)] }]],
    ['a blank line', [{ offset: 0, lines: ['   '] }]],
    ['an empty line list', [{ offset: 0, lines: [] }]],
    ['a duplicate offset', [{ offset: 2, lines: ['a'] }, { offset: 2, lines: ['b'] }]],
    ['a negative offset', [{ offset: -1, lines: ['a'] }]],
    ['an offset over 400', [{ offset: 401, lines: ['a'] }]],
    ['a fractional offset', [{ offset: 1.5, lines: ['a'] }]],
    ['more than 400 days', Array.from({ length: 401 }, (_, i) => ({ offset: i % 401, lines: ['a'] }))],
  ])('refuses %s', (_name, days) => {
    expect(DaysSchema.safeParse(days).success).toBe(false);
  });

  it('a booking refuses bad days with the days path', () => {
    const r = CreateBookingSchema.safeParse(booking({ days: [{ offset: 0, lines: lines(21) }] }));
    expect(r.success).toBe(false);
    expect(r.error.issues[0].path.slice(0, 1)).toEqual(['days']);
  });
});

describe('UpdateBookingSchema', () => {
  it('rejects an empty body', () => {
    expect(UpdateBookingSchema.safeParse({}).success).toBe(false);
  });

  it('accepts trip_id as a uuid or null, rejects anything else', () => {
    expect(UpdateBookingSchema.safeParse({ trip_id: SEG_ID }).success).toBe(true);
    expect(UpdateBookingSchema.safeParse({ trip_id: null }).success).toBe(true);
    expect(UpdateBookingSchema.safeParse({ trip_id: 'nope' }).success).toBe(false);
  });

  it('accepts a title alone, rejects a 201-character one', () => {
    expect(UpdateBookingSchema.safeParse({ title: 'New' }).success).toBe(true);
    expect(UpdateBookingSchema.safeParse({ title: 'a'.repeat(201) }).success).toBe(false);
  });

  it('takes days alone, and null to clear them', () => {
    expect(UpdateBookingSchema.parse({ days: null })).toEqual({ days: null });
    expect(UpdateBookingSchema.safeParse({ days: [{ offset: 0, lines: [] }] }).success).toBe(false);
  });

  it('takes a segment list of 1 to 60, with and without ids', () => {
    const r = UpdateBookingSchema.parse({ segments: [segment({ id: SEG_ID }), segment()] });
    expect(r.segments[0].id).toBe(SEG_ID);
    expect(r.segments[1]).not.toHaveProperty('id');
    expect(UpdateBookingSchema.safeParse({ segments: [] }).success).toBe(false);
    expect(UpdateBookingSchema.safeParse({ segments: segmentsOf(60) }).success).toBe(true);
    expect(UpdateBookingSchema.safeParse({ segments: segmentsOf(61) }).success).toBe(false);
  });

  it('refuses the same segment id twice', () => {
    expect(UpdateBookingSchema.safeParse({ segments: [segment({ id: SEG_ID }), segment({ id: SEG_ID_2 })] }).success).toBe(true);
    const r = UpdateBookingSchema.safeParse({ segments: [segment({ id: SEG_ID }), segment({ id: SEG_ID })] });
    expect(r.success).toBe(false);
    expect(r.error.issues[0].path).toEqual(['segments', 1, 'id']);
    // the same id in another case is the same segment
    expect(UpdateBookingSchema.safeParse({ segments: [segment({ id: SEG_ID }), segment({ id: SEG_ID.toUpperCase() })] }).success).toBe(false);
  });

  it('lower-cases segment ids, in the list and in clear_flags, as PostgreSQL prints them', () => {
    const r = UpdateBookingSchema.parse({ segments: [segment({ id: SEG_ID.toUpperCase() })],
      clear_flags: [`${SEG_ID.toUpperCase()}:start_tz`, 'title', '*'] });
    expect(r.segments[0].id).toBe(SEG_ID.toLowerCase());
    expect(r.clear_flags).toEqual([`${SEG_ID.toLowerCase()}:start_tz`, 'title', '*']);
  });

  it('checks each sent segment, with its segments.<i> path', () => {
    const r = UpdateBookingSchema.safeParse({ segments: [segment({ end_date: '2027-03-13' })] });
    expect(r.success).toBe(false);
    expect(r.error.issues[0].path).toEqual(['segments', 0, 'end_tz']);
    expect(UpdateBookingSchema.parse({ segments: [segment({ kind: 'stay', details: { seat: '1A' } })] }).segments[0].details).toEqual({});
  });

  it("takes type 'tour'", () => {
    expect(UpdateBookingSchema.safeParse({ type: 'tour' }).success).toBe(true);
  });

  it('has no status, source or booking-level time fields', () => {
    expect(UpdateBookingSchema.safeParse({ status: 'confirmed' }).success).toBe(false);
    expect(UpdateBookingSchema.safeParse({ start_local: '2027-03-12T14:05' }).success).toBe(false);
  });
});

describe('ShiftBookingSchema', () => {
  it.each([1, -1, 366, -366])('takes %d days', days => {
    expect(ShiftBookingSchema.parse({ days })).toEqual({ days });
  });

  it.each([0, 367, -367, 1.5, '3', null])('refuses %j', days => {
    expect(ShiftBookingSchema.safeParse({ days }).success).toBe(false);
  });

  it('refuses a missing day count', () => {
    expect(ShiftBookingSchema.safeParse({}).success).toBe(false);
  });
});
