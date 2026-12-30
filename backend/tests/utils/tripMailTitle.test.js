/**
 * Titles for forwarded bookings built from their fields (#731, PR #764 round
 * 3), so every email of a kind gets the same kind of title. Made-up values only.
 */
import { describe, it, expect } from 'vitest';
import { titleFromFields, TITLE_MAX } from '../../utils/tripMailTitle.js';

const t = (b, opts) => titleFromFields(b, opts);

describe('titleFromFields: flight', () => {
  it('both airport codes: Flight DEP → ARR', () => {
    expect(t({ type: 'flight', details: { departure_airport: 'lgw', arrival_airport: 'BCN', airline: 'Example Air', flight_number: 'EX1' } }, { modelTitle: 'whatever' }))
      .toEqual({ title: 'Flight LGW → BCN', from: 'fields' });
  });
  it('one code only: the airline and flight number', () => {
    expect(t({ type: 'flight', details: { departure_airport: 'LGW', airline: 'Example Air', flight_number: 'EX1' } }).title).toBe('Flight Example Air EX1');
    expect(t({ type: 'flight', details: { flight_number: 'EX1' } }).title).toBe('Flight EX1');
  });
  it('else Flight to the end city', () => {
    expect(t({ type: 'flight' }, { cities: { end: 'Barcelona' } }).title).toBe('Flight to Barcelona');
  });
  it('nothing: the model title, else the provider, else none', () => {
    expect(t({ type: 'flight' }, { modelTitle: 'My flight' })).toEqual({ title: 'My flight', from: 'model' });
    expect(t({ type: 'flight', provider: 'Example Air' })).toEqual({ title: 'Example Air', from: 'provider' });
    expect(t({ type: 'flight' })).toEqual({ title: null, from: null });
  });
});

describe('titleFromFields: stay', () => {
  const ROOM = 'Deluxe Double Room';
  it('two booking.com replies, one titled with the room type and one with the hotel: both the hotel name', () => {
    const a = { type: 'stay', provider: 'Booking.com', start_place: { name: 'Hotel Sample' }, details: { room_type: ROOM } };
    expect(t(a, { modelTitle: ROOM }).title).toBe('Hotel Sample');
    expect(t(a, { modelTitle: 'Hotel Sample' }).title).toBe('Hotel Sample');
  });
  it('no place name: the provider', () => {
    expect(t({ type: 'stay', provider: 'Sample Stays' }, { modelTitle: 'Hotel Sample' })).toEqual({ title: 'Sample Stays', from: 'fields' });
  });
  it('the model title only when it is not the room type', () => {
    expect(t({ type: 'stay', details: { room_type: ROOM } }, { modelTitle: 'Hotel Sample' })).toEqual({ title: 'Hotel Sample', from: 'model' });
    expect(t({ type: 'stay', details: { room_type: ROOM } }, { modelTitle: ' deluxe double room ' })).toEqual({ title: null, from: null });
  });
});

describe('titleFromFields: car', () => {
  it('Car hire · provider · pick-up city, with what is known', () => {
    expect(t({ type: 'car', provider: 'Sample Cars' }, { cities: { start: 'Faro' } }).title).toBe('Car hire · Sample Cars · Faro');
    expect(t({ type: 'car', provider: 'Sample Cars' }).title).toBe('Car hire · Sample Cars');
    expect(t({ type: 'car' }, { cities: { start: 'Faro' } }).title).toBe('Car hire · Faro');
    expect(t({ type: 'car' }, { modelTitle: 'Rental' })).toEqual({ title: 'Rental', from: 'model' });
  });
});

describe('titleFromFields: transport', () => {
  it('mode or provider, then start → end (city, else place name)', () => {
    expect(t({ type: 'transport', provider: 'Sample Rail' }, { cities: { start: 'London', end: 'Paris' } }).title).toBe('Sample Rail London → Paris');
    expect(t({ type: 'transport', start_place: { name: 'St Sample' }, end_place: { name: 'Gare Sample' } }, { mode: 'Train 9014' }).title)
      .toBe('Train 9014 St Sample → Gare Sample');
    expect(t({ type: 'transport' }, { cities: { end: 'Paris' } }).title).toBe('Transport to Paris');
    expect(t({ type: 'transport', provider: 'Sample Bus' }).title).toBe('Sample Bus');
    expect(t({ type: 'transport' }, { modelTitle: 'Ferry' })).toEqual({ title: 'Ferry', from: 'model' });
  });
});

describe('titleFromFields: activity (owner rule: Activity · company · name)', () => {
  it('both parts', () => {
    expect(t({ type: 'activity', provider: 'Sample Tours' }, { modelTitle: 'Old town walk' }).title).toBe('Activity · Sample Tours · Old town walk');
  });
  it('the name without an Activity, Tickets for or Booking: prefix', () => {
    const p = { type: 'activity', provider: 'Sample Tours' };
    expect(t(p, { modelTitle: 'Activity: Old town walk' }).title).toBe('Activity · Sample Tours · Old town walk');
    expect(t(p, { modelTitle: 'Activity - Old town walk' }).title).toBe('Activity · Sample Tours · Old town walk');
    expect(t(p, { modelTitle: 'Tickets for Sample Show' }).title).toBe('Activity · Sample Tours · Sample Show');
    expect(t(p, { modelTitle: 'Booking: Sample Show' }).title).toBe('Activity · Sample Tours · Sample Show');
    expect(t(p, { modelTitle: 'Activities fair' }).title).toBe('Activity · Sample Tours · Activities fair');   // a word, not the prefix
  });
  it('the name dropped when it is the provider', () => {
    expect(t({ type: 'activity', provider: 'Sample Tours' }, { modelTitle: 'sample tours' }).title).toBe('Activity · Sample Tours');
  });
  it('one part missing: left out with its separator', () => {
    expect(t({ type: 'activity' }, { modelTitle: 'Old town walk' }).title).toBe('Activity · Old town walk');
    expect(t({ type: 'activity', provider: 'Sample Tours' }).title).toBe('Activity · Sample Tours');
  });
  it('both missing: none (the caller uses the subject)', () => {
    expect(t({ type: 'activity' })).toEqual({ title: null, from: null });
    expect(t({ type: 'activity' }, { modelTitle: 'Activity' })).toEqual({ title: null, from: null });
  });
});

describe('titleFromFields: other and limits', () => {
  it('other: the model title, else the provider', () => {
    expect(t({ type: 'other', provider: 'Sample Co' }, { modelTitle: 'Visa appointment' })).toEqual({ title: 'Visa appointment', from: 'model' });
    expect(t({ type: 'other', provider: 'Sample Co' })).toEqual({ title: 'Sample Co', from: 'provider' });
  });
  it('cut to the title limit', () => {
    expect(t({ type: 'stay', start_place: { name: 'H'.repeat(300) } }).title).toHaveLength(TITLE_MAX);
  });
  it('values that are not text are ignored', () => {
    expect(t({ type: 'stay', start_place: { name: 42 }, provider: ['x'] }, { modelTitle: { a: 1 } })).toEqual({ title: null, from: null });
  });
});
