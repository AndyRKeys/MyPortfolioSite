/**
 * Trip reminders (#731, per segment since #768): the pure parts, the push text. What it sends and when
 * is tested on real PostgreSQL in tests/db/tripReminders.db.test.js.
 *
 * A push shows on the lock screen, so it carries the title, local time and
 * place name only: never the booking reference, address or notes.
 */
import { describe, it, expect, vi } from 'vitest';
import {
  buildTripMessage, buildUpcomingMessage, buildTripsSummaryMessage, summaryItem, tripsSummaryLine, tourDayItem, segmentRow,
} from '../../utils/tripReminders.js';
import { NOTIFY_KINDS } from '../../utils/notificationSends.js';

const TRIP = '11111111-2222-4333-8444-555555555555';
const flight = {
  id: 'aaaaaaaa-2222-4333-8444-555555555555',
  trip_id: TRIP,
  kind: 'flight',
  title: 'Flight BA123',
  reference: 'XK9QZP',
  start_date: '2027-03-12',
  start_time: '14:05',
  start_tz: 'Europe/London',
  start_place_name: 'Gatwick',
  start_address: '1 Secret Road, Crawley',
  end_place_name: 'Lisbon',
  end_address: 'Rua Escondida 9',
  notes: 'Door code 4321',
  details: { flight_number: 'BA123', seat: '12A' },
};
const LONDON = { currentZone: 'Europe/London' };
const secrets = ['XK9QZP', 'Secret Road', 'Escondida', '4321'];
const leaks = (msg) => secrets.filter((s) => JSON.stringify(msg).includes(s));

describe('the kinds', () => {
  it('NOTIFY_KINDS has the five trip kinds', () => {
    expect(NOTIFY_KINDS).toMatchObject({
      tripBooking: 'trip-booking', tripCheckin: 'trip-checkin', tripUpcoming: 'trip-upcoming',
      tripMail: 'trip-mail', tripSummary: 'trip-summary',
    });
  });
});

describe('buildTripMessage', () => {
  it('trip-booking: title, place and local time; tap opens the trip', () => {
    expect(buildTripMessage('trip-booking', flight, LONDON)).toEqual({
      title: 'Flight BA123', body: 'Gatwick 14:05', url: `/admin/trip.html?id=${TRIP}`, tag: `trip-booking-${flight.id}`, kind: 'trip-booking',
    });
  });

  it('never carries the reference, addresses or notes', () => {
    expect(leaks(buildTripMessage('trip-booking', flight, LONDON))).toEqual([]);
    expect(leaks(buildTripMessage('trip-checkin', flight, { ...LONDON, now: new Date('2027-03-11T14:05:00Z') }))).toEqual([]);
  });

  it('the zone label only when the booking\'s zone is not the zone you are in', () => {
    expect(buildTripMessage('trip-booking', flight, LONDON).body).toBe('Gatwick 14:05');
    expect(buildTripMessage('trip-booking', flight, { currentZone: 'Asia/Tokyo' }).body).toBe('Gatwick 14:05 GMT');
    const lisbon = { ...flight, start_tz: 'Europe/Lisbon', start_place_name: 'Lisbon', start_date: '2027-07-12', start_time: '09:30' };
    expect(buildTripMessage('trip-booking', lisbon, LONDON).body).toMatch(/^Lisbon 09:30 \S+$/);
    expect(buildTripMessage('trip-booking', lisbon, { currentZone: 'Europe/Lisbon' }).body).toBe('Lisbon 09:30');
  });

  it('no place name: just the time', () => {
    expect(buildTripMessage('trip-booking', { ...flight, start_place_name: null }, LONDON).body).toBe('14:05');
  });

  it('a hostile title is passed through as plain text (the push renders text, never HTML)', () => {
    const msg = buildTripMessage('trip-booking', { ...flight, title: '<img src=x onerror=alert(1)>' }, LONDON);
    expect(msg.title).toBe('<img src=x onerror=alert(1)>');
  });

  it('trip-checkin: "Check-in open", the flight number and when it leaves', () => {
    expect(buildTripMessage('trip-checkin', flight, { ...LONDON, now: new Date('2027-03-11T14:05:00Z') })).toEqual({
      title: 'Check-in open', body: 'BA123 · tomorrow 14:05', url: `/admin/trip.html?id=${TRIP}`, tag: `trip-checkin-${flight.id}`, kind: 'trip-checkin',
    });
    expect(buildTripMessage('trip-checkin', flight, { ...LONDON, now: new Date('2027-03-12T08:00:00Z') }).body).toBe('BA123 · today 14:05');
    expect(buildTripMessage('trip-checkin', flight, { ...LONDON, now: new Date('2027-03-10T08:00:00Z') }).body).toBe('BA123 · Fri 12 Mar 14:05');
  });

  it('a second flight segment: "<booking title> · <airports>", its own id in the tag', () => {
    const back = segmentRow({
      id: 'cccccccc-2222-4333-8444-555555555555', trip_id: TRIP, kind: 'flight', position: 1,
      booking_title: 'Flight to Lisbon', segment_count: 2, start_place_name: 'Lisbon',
      start_date: '2027-03-19', start_time: '18:40', start_tz: 'Europe/Lisbon',
      details: { flight_number: 'TP1336', departure_airport: 'LIS', arrival_airport: 'LGW' }, for_date: '2027-03-19',
    });
    expect(back.title).toBe('Flight to Lisbon · LIS → LGW');
    expect(buildTripMessage('trip-booking', back, { currentZone: 'Europe/Lisbon' })).toEqual({
      title: 'Flight to Lisbon · LIS → LGW', body: 'Lisbon 18:40', url: `/admin/trip.html?id=${TRIP}`,
      tag: 'trip-booking-cccccccc-2222-4333-8444-555555555555', kind: 'trip-booking',
    });
  });

  it('a one-segment booking keeps the booking title', () => {
    expect(segmentRow({ ...flight, title: undefined, booking_title: 'Flight BA123', segment_count: 1, position: 0 }).title).toBe('Flight BA123');
  });

  it('trip-checkin with no flight number uses the title', () => {
    const msg = buildTripMessage('trip-checkin', { ...flight, details: {} }, { ...LONDON, now: new Date('2027-03-12T08:00:00Z') });
    expect(msg.body).toBe('Flight BA123 · today 14:05');
  });
});

describe('summaryItem', () => {
  it('"Flight BA123 14:05", a stay says check-in', () => {
    expect(summaryItem(flight, 'Europe/London')).toBe('Flight BA123 14:05');
    expect(summaryItem({ ...flight, kind: 'stay', title: 'Hotel X', start_time: '15:00' }, 'Europe/London')).toBe('Hotel X check-in 15:00');
  });

  it('date only: no time', () => {
    expect(summaryItem({ ...flight, kind: 'stay', title: 'Hotel X', start_time: null }, 'Europe/London')).toBe('Hotel X check-in');
    expect(summaryItem({ ...flight, kind: 'transport', title: 'Transfer', start_time: null }, 'Asia/Tokyo')).toBe('Transfer');
  });
});

describe('tourDayItem', () => {
  it('day, town, hotel and how many things are planned', () => {
    expect(tourDayItem({ day: 6, town: 'Riverton', hotel: 'Hotel Example', planned: 3 })).toBe('Day 6 · Riverton · Hotel Example · 3 planned');
  });

  it('no hotel named: day and town', () => {
    expect(tourDayItem({ day: 2, town: 'Riverton', hotel: null, planned: 1 })).toBe('Day 2 · Riverton · 1 planned');
  });

  it('nothing planned, or no stay that night: those parts left out', () => {
    expect(tourDayItem({ day: 4, town: 'Riverton', hotel: 'Hotel Example', planned: 0 })).toBe('Day 4 · Riverton · Hotel Example');
    expect(tourDayItem({ day: 13, town: null, hotel: null, planned: 0 })).toBe('Day 13');
  });
});

describe('buildUpcomingMessage', () => {
  it('one trip: "Lisbon in 3 days", its bookings, tap opens it', () => {
    expect(buildUpcomingMessage([{ tripId: TRIP, title: 'Lisbon', bookings: 2 }], 3)).toEqual({
      title: 'Lisbon in 3 days', body: '2 bookings', url: `/admin/trip.html?id=${TRIP}`, tag: 'trip-upcoming', kind: 'trip-upcoming',
    });
    expect(buildUpcomingMessage([{ tripId: TRIP, title: 'Lisbon', bookings: 1 }], 1)).toMatchObject({ title: 'Lisbon in 1 day', body: '1 booking' });
  });

  it('several trips: listed, tap opens the trips list', () => {
    expect(buildUpcomingMessage([{ tripId: TRIP, title: 'Lisbon', bookings: 2 }, { tripId: 'x', title: 'Rome', bookings: 0 }], 3))
      .toMatchObject({ title: 'Trips in 3 days', body: 'Lisbon, Rome', url: '/admin/trips.html' });
  });
});

describe('buildTripsSummaryMessage', () => {
  it('the trips line on its own, when the morning summary is off', () => {
    expect(buildTripsSummaryMessage('Trips: Flight BA123 14:05')).toEqual({
      title: 'Trips', body: 'Flight BA123 14:05', url: '/admin/trips.html', tag: 'trip-summary', kind: 'trip-summary',
    });
  });
});

describe('tripsSummaryLine', () => {
  it('a booking whose time can\'t be formatted is left out, the rest still listed', async () => {
    const rows = [
      { ...flight, start_tz: 'Not/AZone' },
      { ...flight, id: 'bbbbbbbb-2222-4333-8444-555555555555', kind: 'stay', title: undefined, start_time: '15:00' },
    ].map((r) => ({ ...r, booking_title: r.title ?? 'Hotel X', segment_count: 1, position: 0 }));
    const db = { query: vi.fn().mockResolvedValueOnce({ rows }).mockResolvedValue({ rows: [] }) };
    expect(await tripsSummaryLine(db, new Date('2027-03-12T07:30:00Z'), 'Europe/London')).toBe('Trips: Hotel X check-in 15:00');
  });

  it('a tour with a malformed day entry is left out, the other tours and segments still listed', async () => {
    const stay = { kind: 'stay', position: 0, start_date: '2027-03-11', end_date: '2027-03-14', start_city: 'Riverton', start_place_name: 'Riverton' };
    const tours = [
      { id: 'cccccccc-2222-4333-8444-555555555555', days: [null], segments: [stay] },
      { id: 'dddddddd-2222-4333-8444-555555555555', days: [], segments: [stay] },
    ];
    const rows = [{ ...flight, kind: 'stay', start_time: '15:00', booking_title: 'Hotel X', segment_count: 1, position: 0 }];
    const db = { query: vi.fn().mockResolvedValueOnce({ rows }).mockResolvedValueOnce({ rows: tours }).mockResolvedValue({ rows: [] }) };
    expect(await tripsSummaryLine(db, new Date('2027-03-12T07:30:00Z'), 'Europe/London')).toBe('Trips: Day 2 · Riverton, Hotel X check-in 15:00');
  });

  it('only bad bookings: null', async () => {
    const bad = { ...flight, booking_title: 'Flight BA123', segment_count: 1, position: 0, start_time: 'garbage' };
    const db = { query: vi.fn().mockResolvedValueOnce({ rows: [bad] }).mockResolvedValue({ rows: [] }) };
    expect(await tripsSummaryLine(db, new Date('2027-03-12T07:30:00Z'), 'Europe/London')).toBeNull();
  });
});
