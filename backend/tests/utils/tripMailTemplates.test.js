/**
 * The layout readers' edge cases (#731, PR #764 round 7):
 * utils/tripMailTemplates.js. The end-to-end cases are in
 * tripMailExtractRound7.test.js. Every email here is made up.
 */
import { describe, it, expect } from 'vitest';
import { aurignyLegs, isAurigny, isBookingCom, bookingComStay, tourActivity, tourRange } from '../../utils/tripMailTemplates.js';

describe('aurignyLegs', () => {
  it('a leg without a fare line still reads', () => {
    const { legs } = aurignyLegs('GR0201 12 Jun 27\nJersey Guernsey\n08:30 08:55\nFare Rules & Additional Information');
    expect(legs).toHaveLength(1);
    expect(legs[0].details).not.toHaveProperty('fare');
  });

  it('the same place twice is a miss', () => {
    expect(aurignyLegs('GR0201 12 Jun 27\nGuernsey Guernsey\n08:30 08:55')).toEqual({ miss: 'route' });
  });

  it('an hour past 23 is a miss', () => {
    expect(aurignyLegs('GR0201 12 Jun 27\nJersey Guernsey\n24:30 08:55')).toEqual({ miss: 'times' });
  });

  it('isAurigny needs the name and the reference label', () => {
    expect(isAurigny({ subject: 'Aurigny', text: 'Booking Reference: X' })).toBe(true);
    expect(isAurigny({ subject: 'Aurigny', text: 'no label' })).toBe(false);
    expect(isAurigny({ subject: 'x', sender: 'Aurigny Air Services', text: 'Booking Reference: X' })).toBe(true);
  });
});

describe('bookingComStay', () => {
  it('isBookingCom by the sender alone', () => {
    expect(isBookingCom({ sender: 'Booking.com', text: '' })).toBe(true);
    expect(isBookingCom({ sender: 'Expedia', text: '' })).toBe(false);
  });

  it('a part-hour offset is kept as printed', () => {
    const stay = bookingComStay({ text: 'Check-in Wednesday, 10 March 2027 (14:00 - 23:00)\nFREE until 1 March [+05:30]' });
    expect(stay.offset).toBe('+05:30');
  });

  it('no check-in line: null', () => {
    expect(bookingComStay({ text: 'Confirmation: 1234567890' })).toBeNull();
  });
});

describe('tourActivity', () => {
  it.each([
    ['Dates: 30 Jan 2027 - 11 Feb 2027', '2027-01-30', '2027-02-11'],
    ['Dates: 30 Jan - 11 Feb 2027', '2027-01-30', '2027-02-11'],
    ['Dates: 3 - 11 Feb 2027', '2027-02-03', '2027-02-11'],
    ['Trip Date: Jan 15 - 27, 2027', '2027-01-15', '2027-01-27'],
    ['Mar 3 - Apr 2, 2027', '2027-03-03', '2027-04-02'],
    ['Dec 28, 2026 - Jan 4, 2027', '2026-12-28', '2027-01-04'],
  ])('%s', (line, start, end) => {
    expect(tourActivity(`Trip: Example Tour\n${line}`)).toMatchObject({ name: 'Example Tour', start, end, destination: null });
  });

  it('an end before the start, or no name: null', () => {
    expect(tourActivity('Trip: X tour\nDates: 11 Feb 2027 - 30 Jan 2027')).toBeNull();
    expect(tourActivity('Dates: 30 Jan 2027 - 11 Feb 2027')).toBeNull();
  });

  it('hostile input stays fast', () => {
    const text = `Trip: X\n${'1 - 1 Jan - '.repeat(1200)}`;
    const t0 = Date.now();
    tourActivity(text);
    aurignyLegs(text);
    bookingComStay({ text });
    expect(Date.now() - t0).toBeLessThan(500);
  });
});

describe('aurignyLegs: never drops a leg silently (batch review)', () => {
  const base = 'Booking Confirmation Booking Reference: QX7RTA\nYour Trip\nGR0123 05 Mar 27\nGuernsey Jersey\n07:10 08:05\nSMART 23Kg Hold Bags\n';
  it.each([
    ['a second header with a 4-digit year', 'GR 456 19 Mar 2027\nJersey Guernsey\n17:40 18:10'],
    ['a second header with a full month', 'GR0456 19 March 27\nJersey Guernsey\n17:40 18:10'],
    ['a header with no route or times', 'GR0456 19 Mar 27\nGR0789 20 Mar 27\nJersey Guernsey\n17:40 18:10'],
    ['a header at the very end', 'GR0456 19 Mar 27'],
  ])('%s: miss date', (_, tail) => {
    expect(aurignyLegs(base + tail)).toEqual({ miss: 'date' });
  });

  it('swapped times (a 23-hour flight) are a miss', () => {
    expect(aurignyLegs(base.replace('07:10 08:05', '08:05 07:10'))).toEqual({ miss: 'times' });
  });

  it('a flight over 6 hours is a miss; a short overnight one is not', () => {
    expect(aurignyLegs(base.replace('07:10 08:05', '07:10 13:20'))).toEqual({ miss: 'times' });
    expect(aurignyLegs(base.replace('07:10 08:05', '23:50 00:20')).legs[0].end_local).toBe('2027-03-06T00:20');
  });

  it('fare-rule prose starting GR and a word is not a leg', () => {
    expect(aurignyLegs(`${base}Fare Rules\nGR0999 changes are subject to 01 Jan 30 rules`).legs).toHaveLength(1);
  });
});

describe('tourActivity: the labelled range first, and year ends (batch review)', () => {
  const tour = (body) => tourActivity(`Trip Name: Example Explorer\n${body}`);

  it('a range on a Dates line wins over an earlier one elsewhere', () => {
    expect(tour('Booked on 1 - 2 Jan 2027\nDates: 30 Jan 2027 - 11 Feb 2027')).toMatchObject({ start: '2027-01-30', end: '2027-02-11' });
    expect(tour('Ages 3 - 11 Feb 2027 welcome\nTravel dates: 5 Mar - 9 Mar 2027')).toMatchObject({ start: '2027-03-05', end: '2027-03-09' });
    expect(tour('Offer 1 - 2 Jan 2027\nDeparture: Mar 3 - 9, 2027')).toMatchObject({ start: '2027-03-03', end: '2027-03-09' });
    expect(tour('Offer 1 - 2 Jan 2027\nTrip Dates: 4 - 8 Apr 2027')).toMatchObject({ start: '2027-04-04', end: '2027-04-08' });
  });

  it('with no labelled line, a range anywhere', () => {
    expect(tour('We go Mar 3 - Apr 2, 2027 together')).toMatchObject({ start: '2027-03-03', end: '2027-04-02' });
  });

  it.each([
    ['Dates: 28 Dec - 3 Jan 2028', '2027-12-28', '2028-01-03'],
    ['Dec 28 - Jan 3, 2028', '2027-12-28', '2028-01-03'],
    ['Dates: 28 Dec 2027 - 3 Jan 2028', '2027-12-28', '2028-01-03'],
  ])('a year end: %s', (body, start, end) => {
    expect(tour(body)).toMatchObject({ start, end });
  });
});

// ── Revalidation on dev (PR #764): receipt layouts put several labels on one line

describe('tourActivity: labels sharing a line', () => {
  it('reads the trip name, destination and dates from one receipt line', () => {
    const text = 'Customer Receipt\nReceipt Number: 123456789012 Participant: Sam Sample Trip Name: Example River Tour Destination: Springfield, Laos Trip Date: Mar 3 - 14, 2027 Trip Price:\nTotal $500.00';
    expect(tourActivity(text)).toMatchObject({
      name: 'Example River Tour', start: '2027-03-03', end: '2027-03-14', destination: 'Springfield, Laos',
    });
  });

  it('still reads a trip name alone on its line', () => {
    expect(tourActivity('Trip: Example Cycle Tour\nDates: 30 Jan 2027 - 11 Feb 2027')).toMatchObject({
      name: 'Example Cycle Tour', start: '2027-01-30', end: '2027-02-11',
    });
  });

  it('"Trip Price:" is not a trip name', () => {
    expect(tourActivity('Trip Price: $500\nDates: 3 - 14 Mar 2027')).toBeNull();
  });
});

describe('tourRange', () => {
  it('a printed range with no trip name; null with none', () => {
    expect(tourRange('Your itinerary\nDates: 3 Mar 2031 - 7 Mar 2031')).toEqual({ start: '2031-03-03', end: '2031-03-07' });
    expect(tourActivity('Your itinerary\nDates: 3 Mar 2031 - 7 Mar 2031')).toBeNull();
    expect(tourRange('No dates here.')).toBeNull();
  });
});
