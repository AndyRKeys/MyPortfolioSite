/**
 * Fields read from a forwarded email in code (#731, PR #764 round 7):
 * utils/tripMailFields.js. Every email here is made up.
 */
import { describe, it, expect } from 'vitest';
import {
  forwardedSender, senderAsProvider, emailReference, airlineCodeFor, emailFlightNumber, isFlightNumber, cleanFare,
} from '../../utils/tripMailFields.js';

describe('forwardedSender', () => {
  it.each([
    ['---------- Forwarded message ---------\nFrom: Aurigny <noreply@example.com>\nDate: Mon', 'Aurigny'],
    ['From: "Booking.com" <noreply@example.com>', 'Booking.com'],
    ['From: Example Tours [hello@example.com]\nSent: today', 'Example Tours'],
    ['-------- Original Message --------\nOn Monday, 1 March 2027 at 10:00, Example Air <info@example.com> wrote:', 'Example Air'],
    ['On Mon, 1 Mar 2027, 10:00, Example Hotel <stay@example.com> wrote:\n> hi', 'Example Hotel'],
  ])('%j → %s', (text, name) => {
    expect(forwardedSender(text)).toBe(name);
  });

  it.each([
    ['From: noreply@example.com'],
    ['From: <noreply@example.com>'],
    ['Nothing forwarded here'],
    [''],
    [null],
  ])('no display name: %j', (text) => {
    expect(forwardedSender(text)).toBeNull();
  });

  it('the innermost (last) forwarded From wins', () => {
    expect(forwardedSender('From: First Co <a@example.com>\n\nFrom: Second Co <b@example.com>')).toBe('Second Co');
    expect(forwardedSender('From: Sam Example <a@example.com>\nOn Mon, 1 Mar 2027, Example Air <x@example.com> wrote:')).toBe('Example Air');
  });

  // #768 on dev: a Proton-style "On <day>, dd/mm/yy at hh:mm <name> <address> wrote:" has no comma after the time
  it.each([
    ['On Tuesday, 12/01/27 at 10:15 Example Airways <noreply@example.com> wrote:', 'Example Airways'],
    ['On Tue, 12/01/2027 at 9:05 pm Example Air <noreply@example.com> wrote:', 'Example Air'],
    ['On Tuesday, 12 January 2027 at 10:15 Example Rail <noreply@example.com> wrote:', 'Example Rail'],
    ['On Tuesday, 12/01/27 10:15 Example Tours <noreply@example.com> wrote:', 'Example Tours'],
  ])('strips the date and time before the name: %s', (text, name) => {
    expect(forwardedSender(text)).toBe(name);
  });

  it.each([
    'On Tuesday, 12/01/27 at 10:15 Flight 301 <noreply@example.com> wrote:',
    'On Tuesday, 12/01/27 at 10:15 <noreply@example.com> wrote:',
    'On Tuesday, 12/01/27 Example Airways <noreply@example.com> wrote:',
  ])('no name once the date and time are gone, digits still in it, or a date with no time: none (%s)', (text) => {
    expect(forwardedSender(text)).toBeNull();
  });
});

describe('forwardedSender keeps real names that start like a date or time (M1)', () => {
  it.each([
    ['On Mon, 1 Mar 2027, 3 Marriott Hotels <stay@example.com> wrote:', '3 Marriott Hotels'],
    ['On Mon, 1 Mar 2027, 10.30 Travel <x@example.com> wrote:', '10.30 Travel'],
    ['On Mon, 1 Mar 2027, 12 Mayfair Tours <x@example.com> wrote:', '12 Mayfair Tours'],
    ['On Tuesday, 3 March at 10:15 Example Rail <x@example.com> wrote:', 'Example Rail'],
  ])('%s → %s', (text, name) => expect(forwardedSender(text)).toBe(name));
});

describe('emailReference', () => {
  it.each([
    ['Booking Reference: QX7RTA', 'QX7RTA'],
    ['Booking Confirmation Booking Reference: QX7RTA', 'QX7RTA'],
    ['Booking Reference:\nQX7RTA\n', 'QX7RTA'],
    ['Confirmation: 1234567890', '1234567890'],
    ['Confirmation number: 1234567890', '1234567890'],
    ['Reservation code #ZZ12345', 'ZZ12345'],
    ['Reservation no. AB12CD', 'AB12CD'],
    ['Your booking number is: 987654', '987654'],
    ['BOOKING REFERENCE: ABCDEF', 'ABCDEF'],
    ['Booking reference: QX7RTA', 'QX7RTA'],
    ['Booking code # KLMNOP', 'KLMNOP'],
    ['Confirmation code 739104', '739104'],
    ['Booking # 88412093', '88412093'],
  ])('%j → %s', (text, ref) => {
    expect(emailReference(text)).toBe(ref);
  });

  it.each([
    ['Booking confirmed'],
    ['BOOKING CONFIRMED'],
    ['Booking PIN: 4821'],
    ['PIN code: 48211'],
    ['Receipt number: 1234567'],
    ['Card number: 4111111111111111'],
    ['Booking Reference: AB'],
    // header words, not references (batch review): a letter-only value needs reference/number/code and a : or #
    ['BOOKING TOTAL GBP 250'], ['BOOKING INFORMATION'], ['RESERVATION POLICY'], ['CONFIRMATION LETTER'],
    ['Reservation HOLDER: Sam'], ['BOOKING REFERENCE ABCDEF'], ['Booking: ABCDEF'],
    // a phone: starts with 0, 10 or more digits
    ['Reservation: 01481822886'], ['Booking number: 0123456789'],
    ['Booking\nDetails'],
    [''],
    [null],
  ])('none in %j', (text) => {
    expect(emailReference(text)).toBeNull();
  });
});

describe('airlineCodeFor', () => {
  it.each([
    ['Etihad', 'EY'], ['Etihad Airways', 'EY'], ['Emirates', 'EK'], ['Qatar Airways', 'QR'], ['British Airways', 'BA'],
    ['Vietnam Airlines', 'VN'], ['THAI', 'TG'], ['Thai Airways', 'TG'], ['Aurigny', 'GR'], ['easyJet', 'U2'],
    ['Ryanair', 'FR'], ['Jet2', 'LS'], ['Jet2.com', 'LS'], ['Lao Airlines', 'QV'], ['Bangkok Airways', 'PG'],
    ['Singapore Airlines', 'SQ'], ['Cathay Pacific', 'CX'], ['KLM', 'KL'], ['Air France', 'AF'],
    ['Lufthansa', 'LH'], ['Turkish Airlines', 'TK'],
  ])('%s → %s', (name, code) => {
    expect(airlineCodeFor(name)).toBe(code);
  });

  it('AirAsia has two codes', () => {
    expect(airlineCodeFor('AirAsia')).toEqual(['FD', 'AK']);
  });

  it.each(['Example Air', '', null, 'Thai Lion Air'])('%s is unknown', (name) => {
    expect(airlineCodeFor(name)).toBeNull();
  });
});

describe('isFlightNumber', () => {
  it.each(['EY 62', 'EY62', 'GR0123', 'U2 8123', '9W 12', 'ey 62'])('%s is a flight number', (v) => {
    expect(isFlightNumber(v)).toBe(true);
  });
  it.each(['SMART', '62', 'Economy', 'EY', 'EY 12345', ''])('%s is not', (v) => {
    expect(isFlightNumber(v)).toBe(false);
  });
});

describe('emailFlightNumber', () => {
  it('the first number with the airline\'s code', () => {
    expect(emailFlightNumber('Seat 12A\nEY 62 LHR → AUH\nEY 404 AUH → BKK', 'Etihad Airways')).toBe('EY 62');
  });

  it('only digits from the model: the printed number with those digits', () => {
    expect(emailFlightNumber('EY 404 then EY62', 'Etihad', { digits: '62' })).toBe('EY62');
  });

  it('a code that is not the airline\'s does not count', () => {
    expect(emailFlightNumber('Ref AB 1234\nPhone QR 55', 'Etihad')).toBeNull();
  });

  it('AirAsia: either code', () => {
    expect(emailFlightNumber('Flight AK 881', 'AirAsia')).toBe('AK 881');
  });

  it('an unknown airline counts a code printed next to its name', () => {
    expect(emailFlightNumber('Operated by Example Air XQ 512 on time', 'Example Air')).toBe('XQ 512');
    expect(emailFlightNumber('XQ 512 far away from the name of the carrier written as Example Air', 'Example Air')).toBeNull();
  });

  it('no airline: none', () => {
    expect(emailFlightNumber('EY 62', null)).toBeNull();
  });
});

describe('cleanFare', () => {
  it.each(['Non-stop', 'Nonstop', 'Non stop', 'Direct', 'Non-Refundable', 'Refundable', 'Free Change', '1 stop', '2 stops', 'non-refundable'])(
    '%s is dropped', (v) => expect(cleanFare(v)).toBeNull(),
  );
  it.each(['Economy flex', 'SMART', 'Saver', 'Business'])('%s is kept', (v) => expect(cleanFare(v)).toBe(v));
  // #768 on dev: routing words are never a fare, however written
  it.each(['Non\u2011stop', 'NON-STOP', 'Nonstop flight', 'Direct flight', '7h 05m Non-stop', 'Non-stop · 1 stop', '0 stops'])(
    '%s is dropped', (v) => expect(cleanFare(v)).toBeNull(),
  );
  it.each(['via AUH', 'Non-stop via DOH', '1 stop via AUH'])('%s is dropped (M5)', (v) => expect(cleanFare(v)).toBeNull());
  it.each([['Economy · Non-stop', 'Economy'], ['Non-stop, Economy Saver', 'Economy Saver'], ['Economy Saver via AUH', 'Economy Saver'],
    ['Saver via LHR and AUH', 'Saver'], ['Economy via DOH, SIN and BKK', 'Economy'],
    // only airport-table codes after the first: a fare word in capitals stays
    ['Economy via DXB and ECO class', 'Economy and ECO class']])('%s keeps only the fare: %s', (v, out) => {
    expect(cleanFare(v)).toBe(out);
  });
});

describe('long input stays fast', () => {
  it('hostile runs of "On ", "From:" and labels each read in under half a second', () => {
    const runs = ['On Monday, '.repeat(20_000), 'From: x '.repeat(20_000), 'Booking reference '.repeat(20_000), 'EY '.repeat(50_000)];
    for (const text of runs) {
      const t0 = Date.now();
      forwardedSender(text);
      emailReference(text);
      emailFlightNumber(text, 'Example Air');
      expect(Date.now() - t0).toBeLessThan(500);
    }
  });
});

describe('emailFlightNumber: postcodes, prices and look-alikes (batch review)', () => {
  it.each([
    ['Jet2.com Ltd, Leeds Bradford Airport, Leeds LS19 7TU', 'Jet2'],
    ['Hotel, Bath BA1 1AA\nYour flight', 'British Airways'],
    ['Jetstar Terminal T3 10:35', 'Jetstar'],
    ['Jetstar AU 120.00', 'Jetstar'],
    ['Hotel Jetstar Room A1 204', 'Jetstar'],
    ['Jetstar seat 12A row 3', 'Jetstar'],
    ['EY 12:30 boarding', 'Etihad'],
    ['EY 1,200 miles', 'Etihad'],
  ])('%j (%s) gives nothing', (text, airline) => {
    expect(emailFlightNumber(text, airline)).toBeNull();
  });

  it('a real number before a postcode still reads', () => {
    expect(emailFlightNumber('BA 117 London\nBath BA1 1AA', 'British Airways')).toBe('BA 117');
  });

  it('an unknown airline: two letters, no space unless the name is right before it', () => {
    expect(emailFlightNumber('Example Air flight JQ501 on time', 'Example Air')).toBe('JQ501');
    expect(emailFlightNumber('Example Air JQ 501', 'Example Air')).toBe('JQ 501');
    expect(emailFlightNumber('Example Air, flight JQ 501', 'Example Air')).toBeNull();
    expect(emailFlightNumber('Example Air flight 3K501', 'Example Air')).toBeNull();
  });
});

describe('senderAsProvider (batch review)', () => {
  it.each(['Booking.com', 'Aurigny', 'Jet2.com', 'Example Air', 'Example Airways', 'Example Airlines', 'Example Travel', 'Example Tours',
    'Example Hotel', 'Example Hotels Group', 'Example Resort', 'Example Hostel', 'Example Rail', 'Example Ferries', 'Example Holidays',
    'Expedia', 'Example Booking Team'])('%s is a brand', (name) => {
    expect(senderAsProvider(name)).toBe(name);
  });
  it.each(['Sam Example', 'Jo Smith', 'Mary Ann Example', '', null])('%s is not', (name) => {
    expect(senderAsProvider(name)).toBeNull();
  });
});

describe('emailReference: a # after the colon (revalidation on dev)', () => {
  it.each([
    ['Booking number: #1234567', '1234567'],
    ['Booking reference: # QX7RTA', 'QX7RTA'],
  ])('%s', (text, ref) => {
    expect(emailReference(text)).toBe(ref);
  });
});
