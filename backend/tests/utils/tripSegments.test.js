/**
 * Pure trip segment helpers (#768): the nights a stay covers, a date's day
 * number in a booking, and a segment's title for pushes and timeline rows.
 */
import { describe, it, expect } from 'vitest';
import { nightsCovered, bookingDayNumber, segmentTitle } from '../../utils/tripSegments.js';

describe('nightsCovered', () => {
  it('covers the start night up to the night before the end date (Mon → Wed is Mon and Tue)', () => {
    expect(nightsCovered({ start_date: '2027-05-03', end_date: '2027-05-05' })).toEqual(['2027-05-03', '2027-05-04']);
  });

  it('covers the start night only with no end date', () => {
    expect(nightsCovered({ start_date: '2027-05-03', end_date: null })).toEqual(['2027-05-03']);
    expect(nightsCovered({ start_date: '2027-05-03' })).toEqual(['2027-05-03']);
  });

  it('covers no night when it ends on the day it starts', () => {
    expect(nightsCovered({ start_date: '2027-05-03', end_date: '2027-05-03' })).toEqual([]);
  });

  it('crosses a month end and 29 February', () => {
    expect(nightsCovered({ start_date: '2028-02-28', end_date: '2028-03-02' }))
      .toEqual(['2028-02-28', '2028-02-29', '2028-03-01']);
  });
});

describe('bookingDayNumber', () => {
  // A tour: day 1 is the first segment's start date, the last day its last end date
  const tour = {
    start_date: '2027-04-09',
    segments: [
      { position: 0, kind: 'stay', start_date: '2027-04-09', end_date: '2027-04-12' },
      { position: 1, kind: 'stay', start_date: '2027-04-12', end_date: '2027-04-21' },
    ],
  };

  it('numbers days from the first segment\'s start date', () => {
    expect(bookingDayNumber(tour, '2027-04-09')).toBe(1);
    expect(bookingDayNumber(tour, '2027-04-14')).toBe(6);
    expect(bookingDayNumber(tour, '2027-04-21')).toBe(13);
  });

  it('is null before the first day and after the last', () => {
    expect(bookingDayNumber(tour, '2027-04-08')).toBeNull();
    expect(bookingDayNumber(tour, '2027-04-22')).toBeNull();
  });

  it('uses the first segment when the booking row has no start_date, and a start-only segment ends on its start', () => {
    const one = { segments: [{ position: 0, kind: 'activity', start_date: '2027-04-09', end_date: null }] };
    expect(bookingDayNumber(one, '2027-04-09')).toBe(1);
    expect(bookingDayNumber(one, '2027-04-10')).toBeNull();
  });
});

describe('segmentTitle', () => {
  const flight = (position, from, to) => ({ position, kind: 'flight', start_place_name: null,
    details: { departure_airport: from, arrival_airport: to } });

  it('is the booking title for a one-segment booking', () => {
    const segment = flight(0, 'LHR', 'AUH');
    expect(segmentTitle({ title: 'Flight to Abu Dhabi', segments: [segment] }, segment)).toBe('Flight to Abu Dhabi');
  });

  it('adds the airports for a flight segment of several', () => {
    const out = flight(0, 'LHR', 'AUH');
    const back = flight(1, 'AUH', 'LHR');
    const booking = { title: 'Abu Dhabi return', segments: [out, back] };
    expect(segmentTitle(booking, out)).toBe('Abu Dhabi return · LHR → AUH');
    expect(segmentTitle(booking, back)).toBe('Abu Dhabi return · AUH → LHR');
  });

  it('adds the start place name for a stay, and "part N" for an unnamed segment', () => {
    const stay = { position: 1, kind: 'stay', start_place_name: 'Hotel Example', details: {} };
    const unnamed = { position: 2, kind: 'transport', start_place_name: null, details: {} };
    const halfFlight = { position: 0, kind: 'flight', start_place_name: null, details: { departure_airport: 'LHR' } };
    const booking = { title: 'Northern tour', segments: [halfFlight, stay, unnamed] };
    expect(segmentTitle(booking, stay)).toBe('Northern tour · Hotel Example');
    expect(segmentTitle(booking, unnamed)).toBe('Northern tour · part 3');
    expect(segmentTitle(booking, halfFlight)).toBe('Northern tour · part 1');
  });

  it('cuts a long title to 120 characters', () => {
    const stay = { position: 0, kind: 'stay', start_place_name: 'Hotel Example', details: {} };
    const booking = { title: 'A'.repeat(150), segments: [stay, { ...stay, position: 1 }] };
    const title = segmentTitle(booking, stay);
    expect(title).toHaveLength(120);
    expect(title.endsWith('…')).toBe(true);
    expect(segmentTitle({ title: 'B'.repeat(150), segments: [stay] }, stay)).toHaveLength(120);
  });
});
