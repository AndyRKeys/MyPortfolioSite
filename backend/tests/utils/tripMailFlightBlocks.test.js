/**
 * utils/tripMailFlightBlocks.js (#776): an airline e-ticket's flight blocks
 * read in code, as the flights pass's fallback when the model answers no
 * legs. Made-up column layouts only: invented places, ZZ flight numbers,
 * far-future dates, no real airline, name or reference.
 */
import { describe, it, expect } from 'vitest';
import { flightBlockLegs, pdfFlightLegs } from '../../utils/tripMailFlightBlocks.js';
import { pdfBlocks } from '../../utils/tripMailPdfFocus.js';
import { flightsValue } from '../../utils/tripMailPassFlights.js';
import { pdfText } from '../../utils/tripMailPdf.js';

const RECEIVED = '2030-12-20T09:00:00Z';
const line = (text, heading = false) => ({ text, size: heading ? 1.6 : 1, heading });
const lines = (list) => list.map((l) => (typeof l === 'string' ? line(l) : l));
function pdfResult(pages) {
  const shaped = pages.map((list, i) => ({ number: i + 1, lines: lines(list) }));
  return { ok: true, pages: shaped, pageCount: pages.length, readPages: pages.length, chars: 0, cut: 0 };
}

// One flight in the column layout: the route heading, the table header, the
// times heading, the flight row, the dates row, the cities and airports. The
// places are made up; the airports line prints two big-hub codes the table
// has, so each end is an airport (a column ticket prints them under the cities)
const flightBlock = ({ route = 'Sampleton ✈ Exampleville', times = '08:05  09:20', row = 'ZZ 123  Sample 100  Economy',
  dates = 'Mon, 13 Jan 2031  1 hr 15 min  Mon, 13 Jan 2031', cities = 'Sampleton  Exampleville', airports = 'JFK  ORD' } = {}) => [
  line(route, true),
  'Flight  Aircraft  Class',
  line(times, true),
  row,
  dates,
  cities,
  airports,
  'Booking Status  CONFIRMED',
];

const NOTICES = [line('Important information', true), 'Please carry photo identification.', 'Cabin bags must fit the sizer.'];

// The legs of a made-up ticket, read against that ticket's own text
function read(pages) {
  const pdf = pdfResult(pages);
  return flightBlockLegs(pdfBlocks(pdf), { text: pdfText(pdf), receivedAt: RECEIVED });
}
const value = (pages, text) => {
  const pdf = pdfResult(pages);
  const legs = flightBlockLegs(pdfBlocks(pdf), { text: pdfText(pdf), receivedAt: RECEIVED });
  return flightsValue(JSON.stringify({ legs }), { text: text ?? pdfText(pdf), receivedAt: RECEIVED });
};

describe('flightBlockLegs', () => {
  it('the column layout: one leg with its number, cities, date and times, each end\'s airport from its column', () => {
    expect(read([NOTICES, flightBlock()])).toEqual([
      { flight_number: 'ZZ 123', from: 'Sampleton', to: 'Exampleville', date: '2031-01-13', departs: '08:05', arrives: '09:20',
        departure_airport: 'JFK', departure_airport_from: 'printed', arrival_airport: 'ORD', arrival_airport_from: 'printed',
        from_city: 'Sampleton', to_city: 'Exampleville' },
    ]);
  });

  it('goes through flightsValue as a model answer would: one dated, timed flight segment', () => {
    const r = value([NOTICES, flightBlock()]);
    expect(r.outcome).toBe('ok');
    expect(r.value.bookings[0].segments).toEqual([{
      kind: 'flight',
      start_local: '2031-01-13T08:05',
      end_local: '2031-01-13T09:20',
      start_place: { name: 'Sampleton' },
      end_place: { name: 'Exampleville' },
      details: { flight_number: 'ZZ 123' },
    }]);
  });

  it('the route and times headings with no table header between: the same leg', () => {
    const block = flightBlock().filter((l) => l !== 'Flight  Aircraft  Class');
    expect(read([block])).toHaveLength(1);
  });

  it('a printed arrival date other than the departure date is honoured, not the earlier-time guess', () => {
    const late = flightBlock({ times: '08:00  10:30', dates: 'Mon, 13 Jan 2031  26 hr 30 min  Tue, 14 Jan 2031' });
    expect(read([late])[0]).toMatchObject({ date: '2031-01-13', arrival_date: '2031-01-14', departs: '08:00', arrives: '10:30' });
    const [segment] = value([late]).value.bookings[0].segments;
    expect(segment.start_local).toBe('2031-01-13T08:00');
    expect(segment.end_local).toBe('2031-01-14T10:30');
  });

  it('an overnight leg with only its departure date printed: arrival the next day by the times', () => {
    const night = flightBlock({ times: '22:40  06:10', dates: 'Mon, 13 Jan 2031  7 hr 30 min' });
    expect(read([night])[0].arrival_date).toBeUndefined();
    const [segment] = value([night]).value.bookings[0].segments;
    expect(segment.end_local).toBe('2031-01-14T06:10');
  });

  it('a two-leg ticket (a block per leg): two legs in order', () => {
    const back = flightBlock({ route: 'Exampleville ✈ Sampleton', times: '17:45  19:00', row: 'ZZ 124  Sample 100  Economy',
      dates: 'Mon, 20 Jan 2031  1 hr 15 min  Mon, 20 Jan 2031', cities: 'Exampleville  Sampleton', airports: 'ORD  JFK' });
    const legs = read([NOTICES, [...flightBlock(), ...back]]);
    expect(legs.map((l) => [l.flight_number, l.from, l.to, l.date, l.departs])).toEqual([
      ['ZZ 123', 'Sampleton', 'Exampleville', '2031-01-13', '08:05'],
      ['ZZ 124', 'Exampleville', 'Sampleton', '2031-01-20', '17:45'],
    ]);
  });

  it('two legs in one block (no headings): each route read with its own times, number and date', () => {
    const plain = (block) => block.map((l) => (typeof l === 'string' ? l : l.text));
    const back = flightBlock({ route: 'Exampleville → Sampleton', times: '17:45  19:00', row: 'ZZ 124  Sample 100  Economy',
      dates: 'Mon, 20 Jan 2031  1 hr 15 min  Mon, 20 Jan 2031', cities: 'Exampleville  Sampleton', airports: 'ORD  JFK' });
    const legs = read([[line('Your flights', true), ...plain(flightBlock()), ...plain(back)]]);
    expect(legs.map((l) => [l.flight_number, l.date])).toEqual([['ZZ 123', '2031-01-13'], ['ZZ 124', '2031-01-20']]);
  });

  it('the same block printed twice gives one leg', () => {
    expect(read([flightBlock(), flightBlock()])).toHaveLength(1);
  });

  it('a block without a flight number gives no leg', () => {
    expect(read([flightBlock({ row: 'Sample 100  Economy' })])).toEqual([]);
  });

  it('a block without two clock times gives no leg', () => {
    expect(read([flightBlock({ times: '08:05' })])).toEqual([]);
    expect(read([flightBlock({ times: '08:05  09:20  10:00' })])).toEqual([]);
  });

  it('a block without a printed date gives no leg', () => {
    expect(read([flightBlock({ dates: '1 hr 15 min' })])).toEqual([]);
  });

  it('a date not printed in the checks\' text gives no leg', () => {
    const pdf = pdfResult([flightBlock()]);
    expect(flightBlockLegs(pdfBlocks(pdf), { text: 'nothing here', receivedAt: RECEIVED })).toEqual([]);
  });

  it('a route line alone is not enough: no times, number or date, no leg', () => {
    expect(read([[line('Sampleton ✈ Exampleville', true), 'A lovely place to visit.']])).toEqual([]);
  });

  it('a dash between places is not a route line', () => {
    expect(read([flightBlock({ route: 'Sampleton - Exampleville' })])).toEqual([]);
  });

  it('a block with two routes and one flight number is skipped, never guessed', () => {
    const block = [line('Sampleton ✈ Exampleville', true), line('Exampleville ✈ Testford', true), ...flightBlock().slice(1)];
    expect(read([block])).toEqual([]);
  });

  it('a transfer voucher with an arrow, two times and the guest\'s flight number gives no leg', () => {
    expect(read([[line('Sampleton Airport → Lantern Hotel', true), 'Pick-up 08:30  Drop-off 09:15', 'Flight ZZ 123 arriving',
      'Mon, 13 Jan 2031']])).toEqual([]);
  });

  it('a train ticket with an arrow, two times and a number of a flight number\'s shape gives no leg', () => {
    expect(read([[line('Sampleton → Exampleville', true), 'Train  Carriage  Seat', line('08:05  09:20', true), 'ES 9014  Carriage 4  Seat 21',
      'Mon, 13 Jan 2031', 'Sampleton Central  Exampleville Station']])).toEqual([]);
    // even under a plane route, a platform or station says rail
    expect(read([flightBlock({ cities: 'Platform 4  Exampleville' })])).toEqual([]);
  });

  it('a hotel check-in and check-out block gives no leg', () => {
    expect(read([[line('Sampleton → Lantern Hotel', true), 'Check-in  Check-out', line('15:00  11:00', true), 'ZZ 123  Double room',
      'Mon, 13 Jan 2031  2 nights  Wed, 15 Jan 2031']])).toEqual([]);
  });

  it('an arrow route with no word flight in its section gives no leg; a plane route needs none', () => {
    const arrow = flightBlock({ route: 'Sampleton → Exampleville' }).filter((l) => l !== 'Flight  Aircraft  Class');
    expect(read([arrow])).toEqual([]);
    expect(read([flightBlock({ route: 'Sampleton → Exampleville' })])).toHaveLength(1);
    expect(read([flightBlock().filter((l) => l !== 'Flight  Aircraft  Class')])).toHaveLength(1);
  });

  it('a connection route (two arrows under one number) is not read', () => {
    expect(read([flightBlock({ route: 'Sampleton ✈ Exampleville ✈ Testford' })])).toEqual([]);
  });

  it('a car-hire voucher with an arrow between airports and the guest\'s flight gives no leg', () => {
    expect(read([[line('Sampleton Airport → Exampleville Airport', true), 'Collect 10:00  Return 17:00', 'Arriving flight ZZ 123',
      'Mon, 13 Jan 2031']])).toEqual([]);
    expect(read([[line('Car hire', true), 'Sampleton Airport → Exampleville Airport', '10:00  17:00', 'Your flight: ZZ 123',
      'Mon, 13 Jan 2031']])).toEqual([]);
  });

  it('a tour day with flight in its prose gives no leg (day blocks are never read)', () => {
    expect(read([[line('Day 3  Sampleton → Exampleville', true), '09:00 to 13:00 drive', 'Guests on flight ZZ 123 meet in the lobby.',
      'Mon, 13 Jan 2031']])).toEqual([]);
    // the same day with a clean times line and a labelled number: still a day, never read
    expect(read([[line('Day 3  Sampleton ✈ Exampleville', true), '09:00  13:00', 'Flight ZZ 123', 'Mon, 13 Jan 2031']])).toEqual([]);
  });

  it('times with words on their line are never the times line', () => {
    expect(read([flightBlock({ times: 'Departs 08:05  Arrives 09:20' })])).toEqual([]);
    expect(read([flightBlock({ times: '08:05 – 09:20' })])).toHaveLength(1);
    expect(read([flightBlock({ times: '08:05 → 09:20' })])).toHaveLength(1);
  });

  it('flight in prose is no flight context under an arrow; a header or a label is', () => {
    const arrow = (row) => flightBlock({ route: 'Sampleton → Exampleville', row }).filter((l) => l !== 'Flight  Aircraft  Class');
    expect(read([arrow('ZZ 123  Sample 100  Economy').concat('Your flight departs on time.')])).toEqual([]);
    expect(read([arrow('Flight: ZZ 123  Sample 100')])).toHaveLength(1);
    expect(read([arrow('Flight No. ZZ 123')])).toHaveLength(1);
  });

  it('a plane ticket printing bag drop-off still gives its leg', () => {
    expect(read([[...flightBlock(), 'Bag drop-off closes 45 min before departure']])).toHaveLength(1);
  });

  it('the re-review\'s transfers and car hire with a Flight column or label give no leg', () => {
    // a transfer table: airport to resort
    expect(read([[line('Sampleton Airport → Lantern Resort', true), 'Flight  Meet  Depart', '08:30  09:15', 'ZZ 123  Arrivals hall',
      'Mon, 13 Jan 2031']])).toEqual([]);
    // a coach transfer, the same layout
    expect(read([[line('Sampleton Airport → Lantern Resort', true), 'Flight  Coach  Arrives', '08:30  10:15', 'ZZ 123  Coach 4',
      'Mon, 13 Jan 2031']])).toEqual([]);
    // a transfer with a label
    expect(read([[line('Sampleton Airport → Lantern Resort', true), 'Flight: ZZ 123', 'Meeting point  Arrivals hall', '08:30  09:15',
      'Mon, 13 Jan 2031']])).toEqual([]);
    // a car hire as a table, between two airports
    expect(read([[line('JFK → ORD', true), 'Flight  Collect  Return', '10:00  17:00', 'ZZ 123  Group B', 'Mon, 13 Jan 2031']])).toEqual([]);
  });

  it('an airport-to-hotel route with a clean flight layout gives no leg: the hotel end is no airport', () => {
    const block = flightBlock({ route: 'Sampleton ✈ Lantern Plaza', cities: 'Sampleton  Lantern Plaza', airports: 'JFK  Lantern Plaza' });
    expect(read([block])).toEqual([]);
  });

  it('a title like Airport transfer above the route is seen: no leg', () => {
    expect(read([[line('Airport transfer', true), ...flightBlock()]])).toEqual([]);
  });

  it('a route end with no airport in the table, code, name or column gives no leg', () => {
    expect(read([flightBlock({ airports: 'Sampleton Field  Exampleville Airport' })])).toEqual([]);
    // a made-up code the table doesn't have is no airport either
    expect(read([flightBlock({ route: 'Sampleton (ZQA) ✈ Exampleville (ZQB)', airports: 'Sampleton Field  Exampleville Airport' })])).toEqual([]);
  });

  it('a city with several airports in the table, its airport\'s name printed below: a leg', () => {
    const legs = read([flightBlock({ route: 'New York ✈ Chicago', cities: 'New York  Chicago',
      airports: 'John F Kennedy International Airport  Chicago O\'Hare International Airport' })]);
    expect(legs).toHaveLength(1);
    expect([legs[0].from, legs[0].to]).toEqual(['New York', 'Chicago']);
    // made-up cities, the airports' full names in their columns: a leg
    expect(read([flightBlock({ airports: 'John F Kennedy International Airport  Chicago O\'Hare International Airport' })])).toHaveLength(1);
  });

  it('a plane route over a bag-drop, lounge or check-in table gives no leg', () => {
    const notice = (header, times) => [line('Sampleton ✈ Exampleville', true), header, times, 'ZZ 123  Desk 14', 'Mon, 13 Jan 2031', 'JFK  ORD'];
    expect(read([notice('Bag drop  Opens  Closes', '06:00  07:20')])).toEqual([]);
    expect(read([notice('Lounge  Opens  Closes', '05:30  07:45')])).toEqual([]);
    expect(read([notice('Online check-in', '06:00  07:20')])).toEqual([]);
  });

  it('a times header naming departure but another thing\'s times (lounge, bag drop, check-in, parking) gives no leg', () => {
    const notice = (header, times) => [line('Sampleton ✈ Exampleville', true), header, times, 'ZZ 123  Desk 14', 'Mon, 13 Jan 2031', 'JFK  ORD'];
    expect(read([notice('Departure lounge  Opens  Closes', '05:30  07:45')])).toEqual([]);
    expect(read([notice('Bag drop at departure  Opens  Closes', '06:00  07:20')])).toEqual([]);
    expect(read([notice('Check-in for departure  Opens  Closes', '06:00  07:20')])).toEqual([]);
    expect(read([notice('Parking from departure  In  Out', '05:00  22:00')])).toEqual([]);
    expect(read([notice('Departure gate  Boarding  Closes', '07:35  07:50')])).toEqual([]);
    // a real flight header naming departure still reads
    expect(read([notice('Scheduled departure  Scheduled arrival', '08:05  09:20')])).toHaveLength(1);
  });

  it('a route whose two ends are the same airport (an inter-terminal transfer) gives no leg', () => {
    expect(read([[line('JFK ✈ JFK', true), 'Flight  Depart  Arrive', '08:30  08:50', 'ZZ 123  Seat 4', 'Mon, 13 Jan 2031']])).toEqual([]);
    expect(read([flightBlock({ route: 'Sampleton ✈ Exampleville', airports: 'JFK  JFK' })])).toEqual([]);
    expect(read([flightBlock({ route: 'Heathrow ✈ London Heathrow', cities: 'London  London', airports: 'Heathrow  Heathrow' })])).toEqual([]);
    // one city's two airports, told apart by their column: a leg
    const legs = read([flightBlock({ route: 'London ✈ London', cities: 'London  London', airports: 'LHR  LGW' })]);
    expect(legs).toHaveLength(1);
  });

  it('a plane route whose two times sit far from the flight number gives no leg', () => {
    expect(read([[line('Sampleton ✈ Exampleville', true), 'ZZ 123  Sample 100', 'Mon, 13 Jan 2031', 'JFK  ORD', 'Gate  B12',
      'Seat  14A', 'Desk 14', '05:30  07:45']])).toEqual([]);
  });

  it('a boarding pass: the departure times two lines under the flight row', () => {
    expect(read([[line('Sampleton ✈ Exampleville', true), 'Flight  Date  Seat', 'ZZ 123  Mon, 13 Jan 2031  14A',
      'Boarding 07:35  Gate closes 07:50', 'Departs  Arrives', '08:05  09:20', 'JFK  ORD']])).toEqual([
      { flight_number: 'ZZ 123', from: 'Sampleton', to: 'Exampleville', date: '2031-01-13', departs: '08:05', arrives: '09:20',
        departure_airport: 'JFK', departure_airport_from: 'printed', arrival_airport: 'ORD', arrival_airport_from: 'printed',
        from_city: 'Sampleton', to_city: 'Exampleville' },
    ]);
  });

  it('an itinerary summary with three plane routes: three legs in order', () => {
    const leg = (route, times, number, date) => [route, times, `${number}  Economy`, date, 'JFK  ORD'];
    const legs = read([[line('Your itinerary', true),
      ...leg('Sampleton ✈ Exampleville', '08:05  09:20', 'ZZ 123', 'Mon, 13 Jan 2031'),
      ...leg('Exampleville ✈ Testford', '11:00  12:10', 'ZZ 125', 'Mon, 13 Jan 2031'),
      ...leg('Testford ✈ Sampleton', '17:45  19:00', 'ZZ 127', 'Mon, 20 Jan 2031')]]);
    expect(legs.map((l) => [l.flight_number, l.departs])).toEqual([['ZZ 123', '08:05'], ['ZZ 125', '11:00'], ['ZZ 127', '17:45']]);
  });

  it('a return flight heading is no stop word: the leg is read', () => {
    expect(read([[line('Return flight', true), ...flightBlock()]])).toHaveLength(1);
  });

  it('a flight number after "Flight" is read', () => {
    expect(read([flightBlock({ row: 'Flight ZZ 123  Sample 100' })])[0].flight_number).toBe('ZZ 123');
  });

  it('airport codes only when printed next to the city', () => {
    const coded = read([flightBlock({ route: 'Sampleton (ZQA) ✈ Exampleville' })])[0];
    expect([coded.from, coded.to]).toEqual(['ZQA', 'Exampleville']);
    const byCity = read([flightBlock({ cities: 'Sampleton  Exampleville (ZQB)' })])[0];
    expect([byCity.from, byCity.to]).toEqual(['Sampleton', 'ZQB']);
  });

  // ── Each end's airport, city and zone (task 9): made-up column tickets between big hubs with
  // several airports each; the code is a code printed at that end, else an airport name in that
  // end's column, else the city's only airport, else none (never one of several guessed)
  const hubBlock = (over = {}) => flightBlock({ route: 'Milan ✈ Tokyo', row: 'XQ 481  Sample 300  Economy', cities: 'Milan  Tokyo',
    airports: 'Malpensa International Airport  Terminal 1  Narita International Airport  Terminal 2', ...over });

  it('both cities with several airports, their names printed below in the columns: each end\'s code and city', () => {
    expect(read([NOTICES, hubBlock()])).toEqual([{
      flight_number: 'XQ 481', from: 'Milan', to: 'Tokyo', date: '2031-01-13', departs: '08:05', arrives: '09:20',
      departure_airport: 'MXP', departure_airport_from: 'name', arrival_airport: 'NRT', arrival_airport_from: 'name', from_city: 'Milan', to_city: 'Tokyo',
    }]);
    // two cells, the names alone: the same codes
    const two = read([hubBlock({ airports: 'Malpensa International Airport  Narita International Airport' })])[0];
    expect([two.departure_airport, two.arrival_airport]).toEqual(['MXP', 'NRT']);
  });

  it('one end with a printed code and one with only a printed name: both resolve', () => {
    const [leg] = read([hubBlock({ route: 'Chicago (ORD) ✈ Milan', cities: 'Chicago  Milan', airports: 'Terminal 5  Linate Airport' })]);
    expect(leg).toMatchObject({ from: 'ORD', to: 'Milan', departure_airport: 'ORD', arrival_airport: 'LIN', from_city: 'Chicago', to_city: 'Milan' });
  });

  it('a city with several airports and no name printed: no code, the city kept', () => {
    const [leg] = read([hubBlock({ route: 'Tokyo ✈ Milan', cities: 'Tokyo  Milan', airports: 'Terminal 2  Terminal 1' })]);
    expect(leg).toMatchObject({ from: 'Tokyo', to: 'Milan', from_city: 'Tokyo', to_city: 'Milan' });
    expect(leg.departure_airport).toBeUndefined();
    expect(leg.arrival_airport).toBeUndefined();
  });

  // fix round 1: a name is checked against its end's city; labelled rows read by their label
  const withRows = (rows, over = {}) => {
    const block = hubBlock({ airports: rows[0], ...over });
    const at = block.indexOf(rows[0]);
    return [...block.slice(0, at + 1), ...rows.slice(1), ...block.slice(at + 1)];
  };
  const codes = (leg) => [leg.departure_airport, leg.arrival_airport];

  it('labelled rows (Departure / Arrival) give each end its own airport, whatever the column', () => {
    const [leg] = read([withRows(['Departure  Malpensa International Airport', 'Arrival  Narita International Airport'])]);
    expect(codes(leg)).toEqual(['MXP', 'NRT']);
    const [other] = read([withRows(['Departure  London Heathrow Terminal 5', 'Arrival  JFK Terminal 4'],
      { route: 'London ✈ New York', cities: 'London  New York' })]);
    expect(codes(other)).toEqual(['LHR', 'JFK']);
    expect([other.from_city, other.to_city]).toEqual(['London', 'New York']);
  });

  it('swapped columns: each name goes to the end whose city owns it', () => {
    const [leg] = read([hubBlock({ airports: 'Narita International Airport  Malpensa International Airport' })]);
    expect(codes(leg)).toEqual(['MXP', 'NRT']);
  });

  it('a row naming one airport: it goes to its own city\'s end; the other end keeps only its city', () => {
    const [leg] = read([hubBlock({ airports: 'Narita International Airport  Terminal 2' })]);
    expect(codes(leg)).toEqual([undefined, 'NRT']);
    expect(leg.from_city).toBe('Milan');
  });

  it('a name belonging to neither city is ignored, never given to an end', () => {
    const [leg] = read([hubBlock({ airports: 'John F Kennedy International Airport  Terminal 2' })]);
    expect(codes(leg)).toEqual([undefined, undefined]);
    expect([leg.from_city, leg.to_city]).toEqual(['Milan', 'Tokyo']);
  });

  it('made-up cities keep the column rule, but one airport is never given to both ends', () => {
    // made-up cities: the departure row's JFK, never the arrival row's JFK again; the next column row's does
    const block = flightBlock({ airports: 'Departure  JFK' });
    const at = block.indexOf('Departure  JFK');
    const [leg] = read([[...block.slice(0, at + 1), 'Arrival  JFK', 'ORD  LGA', ...block.slice(at + 1)]]);
    expect(codes(leg)).toEqual(['JFK', 'LGA']);
  });

  it('where each code came from: the city\'s only airport and a short name are marked', () => {
    const [leg] = read([withRows(['Arrival  Don Muang'], { route: 'Dubrovnik ✈ Bangkok', cities: 'Dubrovnik  Bangkok' })]);
    expect(leg).toMatchObject({ departure_airport: 'DBV', departure_airport_from: 'city', arrival_airport: 'DMK', arrival_airport_from: 'alias' });
  });

  it('flightsValue for block legs: the codes, the airports as places and the cities', () => {
    const pdf = pdfResult([hubBlock({ route: 'Tokyo ✈ Milan', cities: 'Tokyo  Milan', airports: 'Terminal 2  Linate Airport' })]);
    const legs = flightBlockLegs(pdfBlocks(pdf), { text: pdfText(pdf), receivedAt: RECEIVED });
    const [segment] = flightsValue(JSON.stringify({ legs }), { text: pdfText(pdf), receivedAt: RECEIVED, fromBlocks: true }).value.bookings[0].segments;
    expect(segment.start_place).toEqual({ name: 'Tokyo', city: 'Tokyo' });
    expect(segment.end_place).toEqual({ name: 'LIN', city: 'Milan' });
    expect(segment.details).toEqual({ flight_number: 'XQ 481', arrival_airport: 'LIN', arrival_airport_from: 'name' });
    // a model's answer never brings its own airport or city fields in
    const [model] = flightsValue(JSON.stringify({ legs }), { text: pdfText(pdf), receivedAt: RECEIVED }).value.bookings[0].segments;
    expect(model.end_place).toEqual({ name: 'Milan' });
    expect(model.details).toEqual({ flight_number: 'XQ 481' });
  });

  it('a flight number the checks\' text doesn\'t print as a whole is dropped by flightsValue', () => {
    const r = value([flightBlock()], 'Mon, 13 Jan 2031 ZZ 1234 08:05 09:20');
    expect(r.outcome).toBe('ok');
    expect(r.value.bookings[0].segments[0].details).toEqual({});
  });

  it('no blocks, no legs', () => {
    expect(flightBlockLegs([], { text: '', receivedAt: RECEIVED })).toEqual([]);
    expect(flightBlockLegs(undefined, {})).toEqual([]);
  });
});

describe('pdfFlightLegs', () => {
  it('reads every PDF on its own blocks, legs in PDF order', () => {
    const one = pdfResult([flightBlock()]);
    const two = pdfResult([flightBlock({ route: 'Exampleville ✈ Sampleton', times: '17:45  19:00', row: 'ZZ 124  Sample 100  Economy',
      dates: 'Mon, 20 Jan 2031  1 hr 15 min  Mon, 20 Jan 2031', cities: 'Exampleville  Sampleton', airports: 'ORD  JFK' })]);
    const text = `${pdfText(one)}\n\n${pdfText(two)}`;
    expect(pdfFlightLegs([one, two], { text, receivedAt: RECEIVED }).map((l) => l.flight_number)).toEqual(['ZZ 123', 'ZZ 124']);
    expect(pdfFlightLegs([], { text, receivedAt: RECEIVED })).toEqual([]);
  });
});
