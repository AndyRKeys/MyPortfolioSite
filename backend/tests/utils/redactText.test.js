/**
 * utils/redactText.js (#731, PR #764 round 6): what the dev-only trip mail
 * viewer (scripts/trip-mail-view.js) masks before it prints anything. Contact
 * and payment details go; names, booking references, addresses, flight and
 * hotel details stay (owner decision). All data made up.
 */
import { describe, it, expect } from 'vitest';
import { redactText } from '../../utils/redactText.js';

describe('redactText: email addresses', () => {
  it.each([
    ['plain', 'Write to sam.sample+trips@example.org today', 'Write to [email] today'],
    ['angle brackets', 'From: Sam Sample <sam@example.org>', 'From: Sam Sample [email]'],
    ['angle brackets, no dot in the domain', 'To: <owner@localhost>', 'To: [email]'],
    ['mailto', 'Contact mailto:help@example-air.test?subject=Hi now', 'Contact [email] now'],
    ['obfuscated [at] [dot]', 'Email sam [at] example [dot] com please', 'Email [email] please'],
    ['obfuscated (at) (dot)', 'sam.sample(at)example(dot)co(dot)uk', '[email]'],
    ['upper case', 'SAM@EXAMPLE.ORG', '[email]'],
  ])('%s', (_name, input, expected) => {
    expect(redactText(input)).toBe(expected);
  });
});

describe('redactText: phone numbers', () => {
  it.each([
    ['international with spaces', 'Call +44 20 7946 0000 now', 'Call [phone] now'],
    ['international with dashes', 'Tel: +971-2-123-4567.', 'Tel: [phone].'],
    ['international with (0)', '+44 (0)20 7946 0000', '[phone]'],
    ['international, no separators', '+441481700000', '[phone]'],
    ['national with brackets', '(020) 7946 0000', '[phone]'],
    ['leading 0, spaced', 'Mobile 07700 900123', 'Mobile [phone]'],
    ['leading 0 then 9 digits, unspaced', 'tel 0123456789', 'tel [phone]'],
    ['US layout with dashes', 'Desk 202-555-0143', 'Desk [phone]'],
    ['phone then a time', '+44 20 7946 0000 18:40', '[phone] 18:40'],
    ['international with an extension', '+44 20 7946 0000/1', '[phone]'],
    ['US with country code', 'Call 1-800-555-0199', 'Call [phone]'],
    ['spaced 9 digits', 'Line 123 456 789', 'Line [phone]'],
  ])('%s', (_name, input, expected) => {
    expect(redactText(input)).toBe(expected);
  });
});

describe('redactText: what it never touches', () => {
  it.each([
    ['times', 'Departs 18:40, arrives 06:05'],
    ['slash dates', 'Check-in 30/01/2027, out 02/02/2027'],
    ['ISO dates and times', '2027-01-30 and 2027-01-30T18:40'],
    ['flight numbers', 'Flight EY 12 and BA1234 and EY0012'],
    ['prices', 'Total GBP 1,234.56 or 12,345.00 or 1.234.567,00'],
    ['postcodes', 'Harbour Road, St Peter Port GY1 1AA; London SW1A 1AA'],
    ['booking references', 'Ref ZQ7KXP, hotel 88412093, PNR AB12CD, conf 5512345'],
    ['an 8-digit number with no layout', 'Confirmation 88412093'],
    ['masked card numbers', 'Paid with **** 1234 and XXXX-XXXX-XXXX-4321'],
    ['names and addresses', 'Guest: Sam Sample, 12 Rua do Exemplo, Porto'],
    ['seat, terminal, room', 'Seat 14C, Terminal 3, Room 512'],
    ['a short number range', 'Nights: 3, guests 2, 10-12 March'],
    ['a 9-digit run with no layout', 'Order 123456789'],
    ['dotted digits with no +, 00, 0 or bracket start', 'Ref 202.555.0143'],
    ['dates with a dash between', '2027-01-30 18:40 - 2027-02-02 11:00'],
    ['a price with space thousands', 'EUR 1 234,56 or 12 345 678'],
    ['a short leading-0 number', 'Gate 012, ref 0012, 75008 Paris'],
  ])('%s', (_name, input) => {
    expect(redactText(input)).toBe(input);
  });
});

describe('redactText: cards and accounts', () => {
  it.each([
    ['grouped with spaces', 'Card 4111 1111 1111 1111 charged', 'Card [card] charged'],
    ['grouped with dashes', '5500-0000-0000-0004', '[card]'],
    ['ungrouped 16', '4111111111111111', '[card]'],
    ['grouped, with 0-led groups', '4000 0566 5566 5556', '[card]'],
    ['amex layout', '3782 822463 10005', '[card]'],
    ['IBAN grouped', 'IBAN: GB82 WEST 1234 5698 7654 32', 'IBAN: [iban]'],
    ['IBAN ungrouped', 'GB82WEST12345698765432', '[iban]'],
  ])('%s', (_name, input, expected) => {
    expect(redactText(input)).toBe(expected);
  });
});

describe('redactText: URLs', () => {
  it.each([
    ['a query string', 'Manage: https://book.example-air.test/manage?pnr=ZQ7KXP&token=abc123 now', 'Manage: https://book.example-air.test/manage?[…] now'],
    ['a fragment', 'https://example.test/login#token=xyz', 'https://example.test/login?[…]'],
    ['no query: kept', 'See https://example.test/hotels/harbour-view.', 'See https://example.test/hotels/harbour-view.'],
    ['long digits in the path are kept', 'https://example.test/b/4111111111111111/view', 'https://example.test/b/4111111111111111/view'],
    ['an address in the path', 'https://example.test/unsub/sam@example.org', 'https://example.test/unsub/[email]'],
    ['user info', 'https://sam:secret@example.test/x', 'https://[…]@example.test/x'],
    ['in an angle-bracket link', '<https://example.test/x?id=1>', '<https://example.test/x?[…]>'],
  ])('%s', (_name, input, expected) => {
    expect(redactText(input)).toBe(expected);
  });
});

describe('redactText: other input', () => {
  it('null, undefined and numbers become text', () => {
    expect(redactText(null)).toBe('');
    expect(redactText(undefined)).toBe('');
    expect(redactText(12)).toBe('12');
  });

  it('a long mixed confirmation email', () => {
    const email = [
      'From: Example Air <no-reply@example-air.test>',
      'Dear Sam Sample,',
      'Your booking reference is ZQ7KXP.',
      'Flight EY 12 from London Heathrow (LHR) Terminal 4 to Abu Dhabi (AUH) Terminal A',
      'Departs Sat 30 Jan 2027 at 18:40, arrives Sun 31 Jan 2027 at 06:05 (GST).',
      'Passenger: Sam Sample, Seat 14C, Economy Smart.',
      'Hotel confirmation 88412093 at Harbour View Hotel, 12 Corniche Road, Abu Dhabi.',
      'Total paid: GBP 1,234.56 with Visa **** 1234 (card 4111 1111 1111 1111 on file).',
      'Refunds go to IBAN GB82 WEST 1234 5698 7654 32.',
      'Questions? Call +971-2-123-4567 or (020) 7946 0000, or email help [at] example-air [dot] test.',
      'Manage your booking: https://book.example-air.test/manage?pnr=ZQ7KXP&last=Sample&sig=abc',
      'Forwarded by sam.sample@example.org on 2027-01-02',
    ].join('\n');
    const out = redactText(email);
    for (const gone of ['no-reply@example-air.test', 'sam.sample@example.org', 'help [at]', '4111', 'GB82', '7946', '123-4567', 'sig=abc', 'last=Sample']) {
      expect(out).not.toContain(gone);
    }
    for (const kept of ['Sam Sample', 'ZQ7KXP.', 'EY 12', '(LHR)', '(AUH)', '18:40', '06:05', '30 Jan 2027', '14C', 'Economy Smart', '88412093',
      '12 Corniche Road', '1,234.56', '**** 1234', 'https://book.example-air.test/manage?[…]', '2027-01-02']) {
      expect(out).toContain(kept);
    }
    expect(out.match(/\[email\]/g)).toHaveLength(3);
    expect(out.match(/\[phone\]/g)).toHaveLength(2);
    expect(out).toContain('[card]');
    expect(out).toContain('[iban]');
  });
});

// ── Review fixes (round 6 review probes r1–r3)

describe('redactText: review fixes, kept', () => {
  it.each([
    ['a Booking.com confirmation number', 'Booking number 4312.887.123'],
    ['a Booking.com confirmation and PIN', 'Booking.com confirmation: 4312.887.123 PIN: 1234'],
    ['an e-ticket number that fails Luhn', 'Ticket 6072412345678'],
    ['a spaced e-ticket number', 'E-ticket 607 2412345678'],
    ['a 16-digit number that fails Luhn', 'Ref 4111 1111 1111 1112'],
    ['"at" with no "dot"', 'We meet at the hotel at noon'],
    ['a host with no path or query', 'Booked through Booking.com today'],
    ['dates and times', '30.01.2027 10:35-12:40 and 30-01-2027'],
    ['money', 'AED 2,300.00 and Price 1 234,56 €'],
    ['flight numbers', 'EY012 and EY 12'],
    ['sort code and account (owner decision: not a card)', 'Sort code 12-34-56 Account 12345678'],
    ['a ref starting 00', 'Ref 0012 and 00 guests'],
  ])('%s', (_name, input) => {
    expect(redactText(input)).toBe(input);
  });
});

describe('redactText: review fixes, leaks closed', () => {
  it.each([
    ['%40 for @', 'jane%40example.com', '[email]'],
    ['&#64; for @', 'Write to jane&#64;example.com', 'Write to [email]'],
    ['full-width @', 'jane＠example.com', '[email]'],
    ['spaced @ before a dotted domain', 'jane @ example.com', '[email]'],
    ['"at" and "dot" words', 'Email jane at example dot com', 'Email [email]'],
    ['"at" and "dot" words, two dots', 'jane.doe at example dot co dot uk', '[email]'],
    ['%40 inside a URL path', 'https://track.ex.com/c/jane%40example.com/abc', 'https://track.ex.com/c/[email]/abc'],
    ['www URL with a query', 'Go to www.ex.com/login?token=SECRET123 now', 'Go to www.ex.com/login?[…] now'],
    ['schemeless URL with a query', 'ex.com/reset?code=SECRET', 'ex.com/reset?[…]'],
    ['schemeless host then a query', 'example.org?token=abc', 'example.org?[…]'],
    ['00 international start', 'Call 00971 2 123 4567', 'Call [phone]'],
    ['00 international, UK', '0044 20 7946 0000', '[phone]'],
    ['bracketed 3-digit area code', '(212) 555-0199', '[phone]'],
    ['bracketed 2-digit area code', '(20) 7946 0000', '[phone]'],
    ['lower-case IBAN', 'gb82 west 1234 5698 7654 32', '[iban]'],
    ['German IBAN', 'IBAN: DE89 3704 0044 0532 0130 00', 'IBAN: [iban]'],
    ['card with expiry kept', '4111 1111 1111 1111 exp 12/29', '[card] exp 12/29'],
  ])('%s', (_name, input, expected) => {
    expect(redactText(input)).toBe(expected);
  });
});

describe('redactText: speed (bounded quantifiers)', () => {
  const timed = (s) => { const t = performance.now(); redactText(s); return performance.now() - t; };
  it.each([
    ['100k letters then @', `${'a'.repeat(100_000)}@`],
    ['100k digits', '1'.repeat(100_000)],
    ['100k zeros', '0'.repeat(100_000)],
    ['100k "a."', `${'a.'.repeat(50_000)}@`],
    ['100k "1 "', '1 '.repeat(50_000)],
    ['100k "+1 "', `+${'1 '.repeat(50_000)}`],
    ['100k letters, a dot, 100k letters, @', `${'x'.repeat(50_000)}.${'y'.repeat(50_000)}@`],
    ['100k "a [at] b"', 'a [at] b '.repeat(11_000)],
    ['100k "a at b dot "', 'a at b dot '.repeat(9_000)],
  ])('%s: under 1 s', (_name, s) => {
    expect(timed(s)).toBeLessThan(1000);
  });

  it('350k of mixed booking text: under 1 s', () => {
    const big = 'Booking ZQ7KXP jane@example.com +44 20 7946 0000 https://ex.com/a?b=c 4111 1111 1111 1111 18:40 '.repeat(2500)
      + '1'.repeat(50_000) + ' ' + 'a.'.repeat(30_000) + '@';
    expect(big.length).toBeGreaterThan(340_000);
    expect(timed(big)).toBeLessThan(1000);
  });
});

// ── "name at domain.tld" (only the @ written as a word; found in real forwarded To: names)

describe('redactText: "local at domain.tld"', () => {
  it.each([
    ['in a forwarded To: display name', 'To: Sam - sam.sample at example.com <sam.sample@example.com>', 'To: Sam - [email] [email]'],
    ['upper-case AT', 'SAM.SAMPLE AT EXAMPLE.CO.UK', '[email]'],
    ['a digit in the local part', 'sam2 at example.org', '[email]'],
    ['an underscore', 'sam_sample at mail.example.net', '[email]'],
    ['a hyphen', 'sam-sample at example.io', '[email]'],
    ['(at) with a real dot', 'sam.sample (at) example.com', '[email]'],
    ['[at] with a real dot', 'sam.sample [at] example.com', '[email]'],
  ])('%s', (_name, input, expected) => {
    expect(redactText(input)).toBe(expected);
  });

  it.each([
    ['meet at a gate', 'meet at gate 5'],
    ['a time', 'arrive at 10.30'],
    ['no local part before at', 'Booked at Booking.com'],
    ['a plain word before at', 'stay at Hotel.com'],
    ['a terminal', 'check in at T2.'],
    ['a word then a dotted brand', 'Breakfast at Example.com included'],
    ['a number before at', 'Room 12 at Hotel.com'],
    ['a letters-only local part (the chosen boundary: kept, like prose)', 'sam at example.com'],
  ])('keeps %s', (_name, input) => {
    expect(redactText(input)).toBe(input);
  });

  it('stays fast on 100k of "a.b at "', () => {
    const t = performance.now();
    redactText('a.b at '.repeat(15_000));
    expect(performance.now() - t).toBeLessThan(1000);
  });
});

describe('redactText: letters-only "name at <mail provider>"', () => {
  it.each([
    ['To: Sam - sam at gmail.com <x>', 'To: Sam - [email] <x>'],
    ['samsample AT Outlook.com', '[email]'],
    ['reach jo at yahoo.co.uk today', 'reach [email] today'],
    ['sam at proton.me', '[email]'],
  ])('%s', (input, expected) => {
    expect(redactText(input)).toBe(expected);
  });

  it.each([
    'stay at Hotel.com', 'meet at gate 5', 'at Booking.com', 'arrive at 10.30', 'book at expedia.com',
  ])('prose stays: %s', (text) => {
    expect(redactText(text)).toBe(text);
  });

  it('a long run stays fast', () => {
    const t = performance.now();
    redactText('ab at '.repeat(20000) + 'gmail');
    expect(performance.now() - t).toBeLessThan(1000);
  });
});

describe('redactText: prose with "at" kept, addresses still masked (batch review)', () => {
  it.each([
    'stay at Sky.Garden tonight', 'we met at Live.Nation', 'Dinner at me.com', 'drinks at Mac.Bar', 'see you at Mail.Rooms',
    'pay at pm.example', 'Flight EY-12 at Abu.Dhabi', 'see p.12 at example.org',
  ])('kept: %s', (text) => {
    expect(redactText(text)).toBe(text);
  });

  it.each([
    ['Sam.Smith at Hotel.com', '[email]'],
    ['sam at gmail.com', '[email]'],
    ['sam_sample at mail.example.net', '[email]'],
    ['sam.sample2 at example.com', '[email]'],
  ])('masked: %s', (input, expected) => {
    expect(redactText(input)).toBe(expected);
  });
});

describe('redactText: digits after a dot in a real address (batch review follow-up)', () => {
  it.each([
    ['john.1990 at example.com', '[email]'],
    ['sam-2024 at example.org', '[email]'],
    ['contact sam.smith.85 at example.co.uk', 'contact [email]'],
  ])('%s', (input, expected) => {
    expect(redactText(input)).toBe(expected);
  });

  it.each(['Flight EY-12 at Abu.Dhabi', 'see p.12 at example.org'])('prose stays: %s', (text) => {
    expect(redactText(text)).toBe(text);
  });
});
