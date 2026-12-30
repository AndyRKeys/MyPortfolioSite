import { describe, it, expect } from 'vitest';
import {
  CreateTripSchema, UpdateTripSchema,
  CreateBookingSchema, UpdateBookingSchema, BookingDetailsSchemas,
} from '../../middleware/validate.js';
import {
  TRIPS_RATE_WINDOW_MS, TRIPS_RATE_LIMIT, TRIP_TITLE_MAX, TRIP_NOTES_MAX,
} from '../../utils/constants.js';

const booking = (over = {}) => ({
  type: 'flight', title: 'LIS to NRT', start_local: '2027-03-12T14:05', start_tz: 'Europe/Lisbon', ...over,
});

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

describe('CreateBookingSchema', () => {
  it('accepts a minimal booking and trims the title', () => {
    const r = CreateBookingSchema.safeParse(booking({ title: '  LIS to NRT ' }));
    expect(r.success).toBe(true);
    expect(r.data.title).toBe('LIS to NRT');
  });

  it('accepts a full booking with places', () => {
    const r = CreateBookingSchema.safeParse(booking({
      provider: 'TAP', reference: 'ABC123',
      end_local: '2027-03-13T09:40', end_tz: 'Asia/Tokyo',
      start_place: { name: 'Lisbon airport', address: 'Alameda das Comunidades', lat: 38.77, lng: -9.13 },
      end_place: { name: 'Narita' },
      notes: 'Window seat',
      details: { airline: 'TAP', flight_number: 'TP123', seat: '12A', terminal: '1', checkin_opens: '2027-03-11T14:05' },
    }));
    expect(r.success).toBe(true);
  });

  it.each(['flight', 'transport', 'stay', 'car', 'activity', 'other'])('accepts type %s', type => {
    expect(CreateBookingSchema.safeParse(booking({ type, details: {} })).success).toBe(true);
  });

  it("rejects type 'boat'", () => {
    expect(CreateBookingSchema.safeParse(booking({ type: 'boat' })).success).toBe(false);
  });

  it('rejects a 201-character title, allows 200', () => {
    expect(CreateBookingSchema.safeParse(booking({ title: 'a'.repeat(201) })).success).toBe(false);
    expect(CreateBookingSchema.safeParse(booking({ title: 'a'.repeat(200) })).success).toBe(true);
  });

  it('saves a zone in its canonical spelling: europe/london becomes Europe/London', () => {
    const r = CreateBookingSchema.safeParse(booking({
      start_tz: 'europe/london', end_local: '2027-03-13T09:40', end_tz: 'ASIA/TOKYO',
    }));
    expect(r.success).toBe(true);
    expect(r.data.start_tz).toBe('Europe/London');
    expect(r.data.end_tz).toBe('Asia/Tokyo');
    expect(UpdateBookingSchema.parse({ start_tz: 'america/new_york' }).start_tz).toBe('America/New_York');
    expect(UpdateBookingSchema.parse({ end_local: null, end_tz: null }).end_tz).toBeNull();
  });

  it('saves an old zone name by its current IANA name, either way it is written', () => {
    const r = CreateBookingSchema.safeParse(booking({
      start_tz: 'Asia/Saigon', end_local: '2027-03-13T09:40', end_tz: 'asia/ho_chi_minh',
    }));
    expect(r.success).toBe(true);
    expect(r.data.start_tz).toBe('Asia/Ho_Chi_Minh');
    expect(r.data.end_tz).toBe('Asia/Ho_Chi_Minh');
    expect(UpdateBookingSchema.parse({ start_tz: 'Asia/Calcutta' }).start_tz).toBe('Asia/Kolkata');
  });

  it("rejects 'GMT+1' and an unknown zone", () => {
    expect(CreateBookingSchema.safeParse(booking({ start_tz: 'GMT+1' })).success).toBe(false);
    expect(CreateBookingSchema.safeParse(booking({ start_tz: 'Mars/Base' })).success).toBe(false);
  });

  it('rejects an end without a zone, and a zone without an end', () => {
    const r = CreateBookingSchema.safeParse(booking({ end_local: '2027-03-13T09:40' }));
    expect(r.success).toBe(false);
    expect(r.error.issues.map(i => i.path.join('.'))).toContain('end_tz');
    expect(CreateBookingSchema.safeParse(booking({ end_tz: 'Asia/Tokyo' })).success).toBe(false);
    expect(CreateBookingSchema.safeParse(booking({ end_local: null, end_tz: null })).success).toBe(true);
  });

  it('does not check end against start (zones decide; the route checks in SQL)', () => {
    expect(CreateBookingSchema.safeParse(booking({ end_local: '2027-03-12T10:00', end_tz: 'Atlantic/Azores' })).success).toBe(true);
  });

  it('rejects 30 February, a bad time and a date with no time', () => {
    expect(CreateBookingSchema.safeParse(booking({ start_local: '2027-02-30T10:00' })).success).toBe(false);
    expect(CreateBookingSchema.safeParse(booking({ start_local: '2027-03-12T24:00' })).success).toBe(false);
    expect(CreateBookingSchema.safeParse(booking({ start_local: '2027-03-12' })).success).toBe(false);
  });

  it('rejects out-of-range coordinates and a long address', () => {
    expect(CreateBookingSchema.safeParse(booking({ start_place: { lat: 91 } })).success).toBe(false);
    expect(CreateBookingSchema.safeParse(booking({ end_place: { lng: -181 } })).success).toBe(false);
    expect(CreateBookingSchema.safeParse(booking({ start_place: { address: 'a'.repeat(501) } })).success).toBe(false);
    expect(CreateBookingSchema.safeParse(booking({ start_place: { name: 'a'.repeat(201) } })).success).toBe(false);
  });

  it('rejects notes over 10,000 and a 201-character reference', () => {
    expect(CreateBookingSchema.safeParse(booking({ notes: 'a'.repeat(10001) })).success).toBe(false);
    expect(CreateBookingSchema.safeParse(booking({ reference: 'a'.repeat(201) })).success).toBe(false);
  });

  it('has no status or source field (stripped)', () => {
    const r = CreateBookingSchema.safeParse(booking({ status: 'draft', source: 'email', source_message_id: 'x' }));
    expect(r.success).toBe(true);
    expect(r.data).not.toHaveProperty('status');
    expect(r.data).not.toHaveProperty('source');
    expect(r.data).not.toHaveProperty('source_message_id');
  });

  it('strips unknown details keys, and keys of another type', () => {
    const r = CreateBookingSchema.safeParse(booking({ details: { seat: '1A', evil: '<script>', room_type: 'Twin' } }));
    expect(r.success).toBe(true);
    expect(r.data.details).toEqual({ seat: '1A' });
    const stay = CreateBookingSchema.safeParse(booking({ type: 'stay', details: { room_type: 'Twin', seat: '1A' } }));
    expect(stay.data.details).toEqual({ room_type: 'Twin' });
  });

  it('checks the checkin_opens format', () => {
    expect(CreateBookingSchema.safeParse(booking({ details: { checkin_opens: '2027-03-11T14:05' } })).success).toBe(true);
    for (const bad of ['2027-03-11 14:05', '2027-03-11', '14:05', '2027-02-30T10:00', '2027-03-11T14:05Z']) {
      const r = CreateBookingSchema.safeParse(booking({ details: { checkin_opens: bad } }));
      expect(r.success, bad).toBe(false);
      expect(r.error.issues[0].path).toEqual(['details', 'checkin_opens']);
    }
  });

  it('rejects details that are not an object', () => {
    expect(CreateBookingSchema.safeParse(booking({ details: 'x' })).success).toBe(false);
  });

  it('takes a flight\'s departure and arrival airport codes, trimmed and upper-cased', () => {
    const r = CreateBookingSchema.safeParse(booking({ details: { departure_airport: ' lis ', arrival_airport: 'NRT' } }));
    expect(r.success).toBe(true);
    expect(r.data.details).toEqual({ departure_airport: 'LIS', arrival_airport: 'NRT' });
  });

  it('refuses an airport code that is not three letters', () => {
    for (const key of ['departure_airport', 'arrival_airport']) {
      for (const bad of ['LI', 'LISB', 'L1S', 'Lisbon', '', 123, null]) {
        const r = CreateBookingSchema.safeParse(booking({ details: { [key]: bad } }));
        expect(r.success, `${key}=${bad}`).toBe(false);
        expect(r.error.issues[0].path).toEqual(['details', key]);
      }
    }
  });

  it('takes a flight\'s fare (PR #764), trimmed, up to 60 characters, flights only', () => {
    const r = CreateBookingSchema.safeParse(booking({ details: { fare: ' Economy Smart ' } }));
    expect(r.data.details).toEqual({ fare: 'Economy Smart' });
    const long = CreateBookingSchema.safeParse(booking({ details: { fare: 'x'.repeat(61) } }));
    expect(long.success).toBe(false);
    expect(long.error.issues[0].path).toEqual(['details', 'fare']);
    expect(CreateBookingSchema.safeParse(booking({ type: 'stay', details: { fare: 'Smart' } })).data.details).toEqual({});
  });

  it('keeps airport codes for flights only', () => {
    const r = CreateBookingSchema.safeParse(booking({ type: 'stay', details: { departure_airport: 'LIS' } }));
    expect(r.data.details).toEqual({});
  });
});

describe('BookingDetailsSchemas', () => {
  it('has one schema per type', () => {
    expect(Object.keys(BookingDetailsSchemas).sort())
      .toEqual(['activity', 'car', 'flight', 'other', 'stay', 'transport']);
  });

  it('strips every key for types without details', () => {
    expect(BookingDetailsSchemas.other.parse({ seat: '1A' })).toEqual({});
    expect(BookingDetailsSchemas.car.parse({ pickup_instructions: 'Desk 4', x: 1 })).toEqual({ pickup_instructions: 'Desk 4' });
  });
});

describe('UpdateBookingSchema', () => {
  it('rejects an empty body', () => {
    expect(UpdateBookingSchema.safeParse({}).success).toBe(false);
  });

  it('accepts trip_id as a uuid or null, rejects anything else', () => {
    expect(UpdateBookingSchema.safeParse({ trip_id: '1b9d6bcd-bbfd-4b2d-9b5d-ab8dfbbd4bed' }).success).toBe(true);
    expect(UpdateBookingSchema.safeParse({ trip_id: null }).success).toBe(true);
    expect(UpdateBookingSchema.safeParse({ trip_id: 'nope' }).success).toBe(false);
  });

  it('accepts a title alone, rejects a 201-character one', () => {
    expect(UpdateBookingSchema.safeParse({ title: 'New' }).success).toBe(true);
    expect(UpdateBookingSchema.safeParse({ title: 'a'.repeat(201) }).success).toBe(false);
  });

  it('needs end_local and end_tz together', () => {
    expect(UpdateBookingSchema.safeParse({ end_local: '2027-03-13T09:40' }).success).toBe(false);
    expect(UpdateBookingSchema.safeParse({ end_tz: 'Asia/Tokyo' }).success).toBe(false);
    expect(UpdateBookingSchema.safeParse({ end_local: '2027-03-13T09:40', end_tz: 'Asia/Tokyo' }).success).toBe(true);
    expect(UpdateBookingSchema.safeParse({ end_local: null, end_tz: null }).success).toBe(true);
    expect(UpdateBookingSchema.safeParse({ end_local: null, end_tz: 'Asia/Tokyo' }).success).toBe(false);
  });

  it('checks details against the type when the type is sent', () => {
    const r = UpdateBookingSchema.safeParse({ type: 'stay', details: { room_type: 'Twin', seat: '1A' } });
    expect(r.data.details).toEqual({ room_type: 'Twin' });
  });

  it('without a type, keeps only known details keys and still checks checkin_opens', () => {
    const r = UpdateBookingSchema.safeParse({ details: { seat: '1A', evil: 1 } });
    expect(r.data.details).toEqual({ seat: '1A' });
    expect(UpdateBookingSchema.safeParse({ details: { checkin_opens: 'soon' } }).success).toBe(false);
  });

  it('has no status or source field', () => {
    expect(UpdateBookingSchema.safeParse({ status: 'confirmed' }).success).toBe(false);
  });
});
