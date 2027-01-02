// Text and grouping used by the trip pages (#731).
// Usage: node --test scripts/tests/test-trips-format.mjs   (Node 22 or later)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
    dayLabel, dateRangeText, zoneLabel, placePoint, directionsLinks, tripCountText, bookingCountText, deleteTripQuestion,
    mailCheckText, mailOutcome, mailReasonText, mailReceivedText, flagText, flagsByField, flagSummaryText, flagBadgeText, zoneKey,
    outlookLink, OUTLOOK_HOSTS, segmentRowTitle, stayPlace, tourDayText,
    flagsForSegment, flagCount, shiftPreview, placeFromSegment, placeColumns, bookingChanges, linesFromText, daysFromTexts,
    mailBookingsText, MAIL_WAIT_TEXT, SEGMENT_KINDS, BOOKING_TYPES, shiftedText, routeLines, segmentError, endBeforeStart, same,
    typeGroup, shortDayLabel, gapText, leadTimeText, glanceLines, typeCountParts, typeCountText,
} from '../../resources/js/admin/trips/format.js';
import { OUTLOOK_HOSTS as SERVER_OUTLOOK_HOSTS } from '../../backend/utils/tripMailLink.js';
import { bookingDayNumber, bookingLastDate, buildDays, dayBoxes, nightsCovered } from '../../resources/js/admin/trips/days.js';

// Made-up bookings in the API's shape (#768): a booking with its segments
let nextId = 0;
const seg = (over = {}) => ({
    id: `s${++nextId}`, position: 0, kind: 'other', start_date: '2027-04-10', start_time: null, start_tz: 'Europe/London',
    end_date: null, end_time: null, end_tz: null, start_utc: '2027-04-09T23:00:00Z', end_utc: null,
    start_place_name: null, start_city: null, details: {}, review_flags: null, ...over,
});
const bk = (over = {}, segments = [seg()]) => {
    const segs = segments.map((s, i) => ({ ...s, position: i }));
    return { id: `b${++nextId}`, type: 'other', status: 'confirmed', title: 'Sample', days: null, review_flags: null,
        start_date: segs[0].start_date, segments: segs, ...over };
};
const dayOf = (days, date) => days.find(d => d.date === date);

// A 13-day tour, 9–21 Apr 2027: a joining meeting, a three-night stay on days
// 5–7, an overnight train on day 8, the farewell on day 13
const tour = bk({ type: 'tour', title: 'Northern Highlights', days: [
    { offset: 4, lines: ['Morning: guided walk of the old town', 'Afternoon: free time'] },
    { offset: 5, lines: ['Evening: optional boat trip'] },
    { offset: 7, lines: ['Night train north'] },
] }, [
    seg({ kind: 'activity', start_date: '2027-04-09', start_time: '18:00', start_utc: '2027-04-09T17:00:00Z' }),
    seg({ kind: 'stay', start_date: '2027-04-13', end_date: '2027-04-16', end_tz: 'Europe/London', start_utc: '2027-04-12T23:00:00Z',
        start_place_name: 'Hotel Example', start_city: 'Riverton' }),
    seg({ kind: 'transport', start_date: '2027-04-16', start_time: '22:00', start_utc: '2027-04-16T21:00:00Z',
        end_date: '2027-04-17', end_time: '08:00', end_tz: 'Europe/London' }),
    seg({ kind: 'activity', start_date: '2027-04-21', end_date: '2027-04-21', end_tz: 'Europe/London', start_utc: '2027-04-20T23:00:00Z' }),
]);

test('nightsCovered and bookingDayNumber follow the backend twins (#768)', () => {
    assert.deepEqual(nightsCovered({ start_date: '2027-04-12', end_date: '2027-04-14' }), ['2027-04-12', '2027-04-13']);
    assert.deepEqual(nightsCovered({ start_date: '2027-04-12', end_date: null }), ['2027-04-12']);
    assert.deepEqual(nightsCovered({ start_date: '2027-04-12', end_date: '2027-04-12' }), []);
    assert.equal(bookingDayNumber(tour, '2027-04-09'), 1);
    assert.equal(bookingDayNumber(tour, '2027-04-21'), 13);
    assert.equal(bookingDayNumber(tour, '2027-04-22'), null);
    assert.equal(bookingDayNumber(tour, '2027-04-08'), null);
    assert.equal(bookingLastDate(tour), '2027-04-21');
});

test('buildDays: a tour stay shows on each of its nights with that day\'s lines (#768)', () => {
    const days = buildDays([tour]);
    for (const [date, day, lines] of [['2027-04-13', 5, 2], ['2027-04-14', 6, 1], ['2027-04-15', 7, 0]]) {
        const { stays } = dayOf(days, date);
        assert.equal(stays.length, 1, date);
        assert.deepEqual(stays[0].tourDay, { day, of: 13 }, date);
        assert.equal(stays[0].lines.length, lines, date);
        assert.equal(stays[0].segment.start_place_name, 'Hotel Example');
    }
    assert.equal(dayOf(days, '2027-04-16').stays.length, 0, 'the check-out day is not a stay night');
    assert.equal(tourDayText(tour, dayOf(days, '2027-04-13').stays[0].tourDay), 'Tour · Northern Highlights, day 5 of 13');
});

test('buildDays: a tour day with no stay night keeps its lines on their own (#768)', () => {
    const day = dayOf(buildDays([tour]), '2027-04-16');
    assert.deepEqual(day.tourLines.map(t => [t.booking.id, t.day, t.lines]), [[tour.id, 8, ['Night train north']]]);
    assert.deepEqual(day.timed.map(t => t.segment.kind), ['transport']);
});

test('buildDays: a hotel booked on its own the same night is a second block, neither flagged (#768)', () => {
    const hotel = bk({ type: 'stay', title: 'Extra night' }, [seg({ kind: 'stay', start_date: '2027-04-14', start_utc: '2027-04-13T23:00:00Z',
        end_date: '2027-04-15', end_tz: 'Europe/London', start_place_name: 'Riverton' })]);
    const { stays } = dayOf(buildDays([tour, hotel]), '2027-04-14');
    assert.deepEqual(stays.map(s => s.booking.title), ['Northern Highlights', 'Extra night']);
    for (const stay of stays) assert.deepEqual(Object.keys(stay).sort(), ['booking', 'lines', 'segment', 'tourDay']);
    assert.equal(stays[1].tourDay, null);
    assert.deepEqual(stays[1].lines, []);
});

test('buildDays: a date-only car pickup is an all-day item, not a timed one (#768)', () => {
    const car = bk({ type: 'car' }, [seg({ kind: 'car', start_date: '2027-05-02', end_date: '2027-05-05', end_tz: 'Europe/London' })]);
    const days = buildDays([car]);
    assert.deepEqual(days.map(d => d.date), ['2027-05-02']);
    assert.deepEqual(days[0].allDay.map(a => a.booking.id), [car.id]);
    assert.deepEqual([days[0].timed, days[0].stays], [[], []]);
});

test('buildDays: a flight landing 23:30 in Tokyo, then a date-only Tokyo stay from the next day (Review Focus 1)', () => {
    const flight = bk({ type: 'flight' }, [seg({ kind: 'flight', start_date: '2027-04-10', start_time: '19:00', start_tz: 'Asia/Shanghai',
        start_utc: '2027-04-10T11:00:00Z', end_date: '2027-04-10', end_time: '23:30', end_tz: 'Asia/Tokyo', end_utc: '2027-04-10T14:30:00Z' })]);
    // 00:00 Tokyo on the 11th is 15:00Z on the 10th: before nothing, after the landing
    const stay = bk({ type: 'stay' }, [seg({ kind: 'stay', start_date: '2027-04-11', start_tz: 'Asia/Tokyo', start_utc: '2027-04-10T15:00:00Z',
        end_date: '2027-04-13', end_tz: 'Asia/Tokyo' })]);
    const days = buildDays([stay, flight]);
    assert.deepEqual(days.map(d => [d.date, d.timed.length, d.stays.length]), [
        ['2027-04-10', 1, 0], ['2027-04-11', 0, 1], ['2027-04-12', 0, 1],
    ]);
    assert.equal(days[0].label, 'Sat 10 Apr 2027');
});

test('buildDays: timed items repeat a heading when real-time order goes back a local day', () => {
    // Tokyo 08:00 on the 15th is 23:00Z on the 14th; Hawaii 12:00 on the 14th is 22:00Z the same day:
    // in real-time order the Hawaii item comes first, then Tokyo, then Hawaii again
    const a = bk({}, [seg({ start_date: '2027-03-14', start_time: '12:00', start_tz: 'Pacific/Honolulu', start_utc: '2027-03-14T22:00:00Z' })]);
    const b = bk({}, [seg({ start_date: '2027-03-15', start_time: '08:00', start_tz: 'Asia/Tokyo', start_utc: '2027-03-14T23:00:00Z' })]);
    const c = bk({}, [seg({ start_date: '2027-03-14', start_time: '14:00', start_tz: 'Pacific/Honolulu', start_utc: '2027-03-15T00:00:00Z' })]);
    // A date-only item on the 14th goes on the first heading for that date, one on the 16th after the rest
    const d = bk({}, [seg({ start_date: '2027-03-14' })]);
    const e = bk({}, [seg({ start_date: '2027-03-16' })]);
    const days = buildDays([a, b, c, d, e]);
    assert.deepEqual(days.map(x => [x.date, x.timed.map(t => t.booking.id), x.allDay.map(t => t.booking.id)]), [
        ['2027-03-14', [a.id], [d.id]], ['2027-03-15', [b.id], []], ['2027-03-14', [c.id], []], ['2027-03-16', [], [e.id]],
    ]);
    assert.deepEqual(buildDays([]), []);
});

test('stayPlace: the town, and the hotel when it is not just the town (as the morning summary)', () => {
    assert.deepEqual(stayPlace({ start_city: 'Riverton', start_place_name: 'Hotel Example' }), { town: 'Riverton', hotel: 'Hotel Example' });
    assert.deepEqual(stayPlace({ start_city: 'Riverton', start_place_name: 'Riverton' }), { town: 'Riverton', hotel: null });
    assert.deepEqual(stayPlace({ start_city: null, start_place_name: 'Hotel Example' }), { town: 'Hotel Example', hotel: null });
    assert.deepEqual(stayPlace({ start_city: ' ', start_place_name: null }), { town: null, hotel: null });
});

test('segmentRowTitle: the booking title, with the segment label when it has several (#768)', () => {
    const one = bk({ title: 'Flight to Lisbon' });
    assert.equal(segmentRowTitle(one, one.segments[0]), 'Flight to Lisbon');
    const two = bk({ title: 'Flight to Lisbon' }, [
        seg({ kind: 'flight', details: { departure_airport: 'LGW', arrival_airport: 'LIS' } }),
        seg({ kind: 'transport', start_place_name: 'Example Station' }),
    ]);
    two.segments.push({ ...seg(), position: 2 });
    assert.equal(segmentRowTitle(two, two.segments[0]), 'Flight to Lisbon · LGW → LIS');
    assert.equal(segmentRowTitle(two, two.segments[1]), 'Flight to Lisbon · Example Station');
    assert.equal(segmentRowTitle(two, two.segments[2]), 'Flight to Lisbon · part 3');
    assert.equal(tourDayText(bk({ type: 'other', title: 'Walk' }), { day: 2, of: 3 }), 'Walk, day 2 of 3');
});

test('dayLabel and dateRangeText never move a date to another day', () => {
    assert.equal(dayLabel('2027-01-01'), 'Fri 1 Jan 2027');
    assert.equal(dateRangeText('2027-03-14', '2027-03-14'), '14 Mar 2027');
    assert.equal(dateRangeText('2027-03-14', '2027-03-20'), '14–20 Mar 2027');
    assert.equal(dateRangeText('2027-03-28', '2027-04-03'), '28 Mar – 3 Apr 2027');
    assert.equal(dateRangeText('2027-12-30', '2028-01-02'), '30 Dec 2027 – 2 Jan 2028');
});

test('zoneLabel names the city and its abbreviation at that moment', () => {
    assert.equal(zoneLabel('America/New_York', '2027-01-15T12:00:00Z'), 'New York GMT-5');
    assert.equal(zoneLabel('Europe/London', '2027-07-01T12:00:00Z'), 'London BST');
    assert.equal(zoneLabel('UTC', '2027-07-01T12:00:00Z'), 'UTC');
    assert.equal(zoneLabel('Not/A_Zone'), 'A Zone');
});

test('placePoint needs both coordinates; directions never go to Google', () => {
    assert.deepEqual(placePoint({ start_lat: 51.47, start_lng: -0.45 }, 'start'), [51.47, -0.45]);
    assert.equal(placePoint({ start_lat: 51.47, start_lng: null }, 'start'), null);
    assert.equal(placePoint({ end_lat: 0, end_lng: 0 }, 'end')?.length, 2);
    assert.deepEqual(directionsLinks([51.47, -0.45]), [
        { label: 'Directions', href: 'geo:51.47,-0.45?q=51.47,-0.45' },
        { label: 'OpenStreetMap', href: 'https://www.openstreetmap.org/directions?route=%3B51.47%2C-0.45' },
    ]);
});

test('counts for the dashboard, a trip row and the delete question', () => {
    const trips = [{ end_date: '2027-03-01' }, { end_date: '2027-03-10' }, { end_date: '2027-04-01' }];
    assert.equal(tripCountText(trips, [{}], '2027-03-10'), '2 upcoming · 1 to check');
    assert.equal(bookingCountText({ booking_count: 3, draft_count: 1 }), '3 bookings · 1 to check');
    assert.equal(bookingCountText({ booking_count: 1, draft_count: 0 }), '1 booking');
    assert.equal(bookingCountText({ booking_count: 0, draft_count: 0 }), 'No bookings yet');
    assert.equal(deleteTripQuestion({ name: 'Lisbon', booking_count: 2, draft_count: 1 }),
        'Delete "Lisbon" and its 3 bookings? This can\'t be undone.');
    assert.equal(deleteTripQuestion({ name: 'Lisbon', booking_count: 0, draft_count: 0 }),
        'Delete "Lisbon"? It has no bookings. This can\'t be undone.');
});

test('mailCheckText says what Check now found, or why it could not look', () => {
    const counts = (over) => ({ result: 'ok', checked: 0, imported: 0, rejected: 0, unreadable: 0, duplicate: 0, ...over });
    assert.equal(mailCheckText(counts({ checked: 2, imported: 1, unreadable: 1 })), 'Checked 2: 1 imported, 1 unreadable');
    assert.equal(mailCheckText(counts({ checked: 3, duplicate: 2, rejected: 1 })), 'Checked 3: 2 duplicate, 1 rejected');
    assert.equal(mailCheckText(counts({})), 'Checked: no new emails');
    assert.equal(mailCheckText(counts({ result: 'not-configured' })), "Mail isn't set up yet");
    assert.equal(mailCheckText(counts({ result: 'failed' })), "The check failed. Try again in a few minutes");
    assert.equal(mailCheckText(counts({ result: 'failed', checked: 2, imported: 1 })), 'Checked 2: 1 imported. The check failed. Try again in a few minutes');
});

test('MAIL_WAIT_TEXT: Check now and Read again warn that PDFs and tours take minutes (#776)', () => {
    assert.equal(MAIL_WAIT_TEXT, 'Checking… this can take a few minutes for PDFs and tours');
});

test('mailOutcome labels each log outcome with an activity-badge tone; requeued shows as Queued', () => {
    assert.deepEqual(mailOutcome('imported'), { label: 'Imported', tone: 'success' });
    assert.deepEqual(mailOutcome('unreadable'), { label: 'Unreadable', tone: 'warn' });
    assert.deepEqual(mailOutcome('duplicate'), { label: 'Duplicate', tone: 'info' });
    assert.deepEqual(mailOutcome('rejected'), { label: 'Rejected', tone: 'danger' });
    assert.deepEqual(mailOutcome('requeued'), { label: 'Queued', tone: 'info' });
    assert.deepEqual(mailOutcome('something-new'), { label: 'something-new', tone: 'info' });
});

test('mailReasonText and mailReceivedText', () => {
    assert.equal(mailReasonText('not-owner'), 'not an allowed sender');
    assert.equal(mailReasonText('auth-failed'), "didn't pass Outlook's sender check");
    assert.equal(mailReasonText('insert-refused'), 'insert-refused');
    assert.equal(mailReasonText(null), '');
    // Local time in the given zone (the browser's own on the page)
    assert.equal(mailReceivedText('2027-07-01T09:05:00Z', 'Europe/London'), '1 Jul 2027, 10:05');
    assert.equal(mailReceivedText('2027-01-15T09:05:00Z', 'Europe/London'), '15 Jan 2027, 09:05');
    assert.equal(mailReceivedText(null), '');
});

test('review flags: reason texts, grouped by field, summary and badge counts (#731)', () => {
    assert.equal(flagText('zone-fallback'), 'Time zone not found: check the times');
    assert.equal(flagText('dropped'), "Couldn't read this: please fill it in");
    assert.equal(flagText('from-the-future'), 'Check this');
    assert.equal(flagText('time-unknown'), 'No time found: this is when the email arrived');
    assert.equal(flagText('date-check'), 'Check the date: the weekday or year may be wrong');
    assert.equal(flagText('code-mismatch'), 'The model read a different airport: check it');
    assert.equal(flagText('code-from-city'), 'Airport guessed from the city: check it');
    assert.equal(flagText('flightno-email'), 'Flight number read from the email: check it');
    // #768: partly read bookings are kept, their guesses labelled
    assert.equal(flagText('date-missing'), 'Date missing: set it');
    assert.equal(flagText('type-guessed'), 'Type guessed from the segments: check it');
    assert.equal(flagText('model-unchecked'), 'Read by the model but not checked: check it');
    assert.equal(flagText('layout-read'), "Read from the ticket's layout: check it");
    const flags = [
        { field: 'start_tz', reason: 'zone-country' }, { field: 'title', reason: 'title-subject' },
        { field: 'start_tz', reason: 'zone-model' }, { field: 'start_tz', reason: 'zone-country' },
    ];
    assert.deepEqual([...flagsByField(flags)], [['start_tz', ['zone-country', 'zone-model']], ['title', ['title-subject']]]);
    assert.deepEqual([...flagsByField(null)], []);
    assert.equal(flagSummaryText(0), '');
    assert.equal(flagSummaryText(1), '1 thing to check');
    assert.equal(flagSummaryText(3), '3 things to check');
    assert.equal(flagBadgeText({ review_flags: flags }), '2 to check');
    assert.equal(flagBadgeText({ review_flags: [] }), '');
    assert.equal(flagBadgeText({}), '');
    assert.equal(flagBadgeText({ review_flags: null, segments: [{ review_flags: flags }, { review_flags: null }] }), '2 to check');
    assert.equal(flagBadgeText({ review_flags: [flags[1]], segments: [{ review_flags: [flags[1]] }] }), '2 to check');
});

test('zoneKey: one zone in any spelling compares equal, as the server stores it (#731)', () => {
    assert.equal(zoneKey(' europe/london '), zoneKey('Europe/London'));
    assert.equal(zoneKey('Asia/Saigon'), zoneKey('Asia/Ho_Chi_Minh'));
    assert.notEqual(zoneKey('Europe/London'), zoneKey('Europe/Paris'));
    // not a zone: compared as typed, so a change still shows
    assert.equal(zoneKey(' Not/AZone '), 'Not/AZone');
    assert.equal(zoneKey(''), '');
});

test('outlookLink: only Outlook\'s own https links, checked again on the page (#767 pulled into #764)', () => {
    for (const host of ['outlook.live.com', 'outlook.office.com', 'outlook.office365.com', 'outlook.office365.us']) {
        assert.equal(outlookLink(`https://${host}/owa/?ItemID=AAMk%2Bsample`), `https://${host}/owa/?ItemID=AAMk%2Bsample`);
    }
    for (const bad of [null, undefined, '', 42, 'javascript:alert(1)', 'http://outlook.live.com/owa/', 'https://evil.example/owa/',
        'https://outlook.live.com.evil.example/', 'https://x.outlook.live.com/', 'https://outlook.live.com@evil.example/',
        'https://u:p@outlook.live.com/', 'https://outlook.live.com:8443/', 'outlook.live.com/owa', `https://outlook.live.com/${'a'.repeat(2048)}`]) {
        assert.equal(outlookLink(bad), null, String(bad).slice(0, 60));
    }
});

test('the page\'s Outlook host list is the same as the server\'s (review M-4)', () => {
    assert.deepEqual([...OUTLOOK_HOSTS].sort(), [...SERVER_OUTLOOK_HOSTS].sort());
});

// ── The booking editor's pure parts (#768 Task 10)

test('flagsForSegment and flagCount: flags split between the booking and two segments', () => {
    const a = seg({ review_flags: [{ field: 'start_tz', reason: 'zone-fallback' }, { field: 'start_tz', reason: 'zone-model' }] });
    const b = seg({ review_flags: [{ field: 'details.seat', reason: 'dropped' }, { field: 'end_date', reason: 'date-check' }] });
    const booking = bk({ review_flags: [{ field: 'title', reason: 'title-subject' }] }, [a, b]);
    assert.deepEqual(flagsForSegment(booking, a.id).map(f => f.reason), ['zone-fallback', 'zone-model']);
    assert.deepEqual(flagsForSegment(booking, b.id).map(f => f.field), ['details.seat', 'end_date']);
    assert.deepEqual(flagsForSegment(booking, 'no-such-id'), []);
    assert.deepEqual(flagsForSegment(bk({}, [seg({ review_flags: null })]), 'x'), []);
    // fields, not reasons: start_tz once, plus title, seat and end date
    assert.equal(flagCount(booking), 4);
    assert.equal(flagCount(bk()), 0);
    assert.equal(flagCount(null), 0);
    assert.equal(flagBadgeText(booking), '4 to check');
});

test('shiftPreview: the new first and last dates, across a month and a year end', () => {
    const booking = bk({}, [
        seg({ start_date: '2027-01-28' }),
        seg({ kind: 'stay', start_date: '2027-01-29', end_date: '2027-02-02', end_tz: 'Europe/London' }),
        seg({ start_date: '2027-01-31' }),
    ]);
    assert.deepEqual(shiftPreview(booking, 3), { first: '2027-01-31', last: '2027-02-05' });
    assert.deepEqual(shiftPreview(booking, -28), { first: '2026-12-31', last: '2027-01-05' });
    assert.deepEqual(shiftPreview(bk({}, [seg({ start_date: '2028-02-28' })]), 1), { first: '2028-02-29', last: '2028-02-29' });
    assert.equal(shiftedText('Sample', 3), 'Moved "Sample" 3 days later.');
    assert.equal(shiftedText('Sample', -1), 'Moved "Sample" 1 day earlier.');
});

test('placeFromSegment and placeColumns: the flat place columns and a request place, both ways', () => {
    const s = seg({ start_place_name: 'Hotel Example', start_address: '1 Sample Street', start_city: 'Riverton', start_country: 'Examplestan',
        start_lat: 51.5, start_lng: -0.12, end_place_name: null, end_address: null, end_city: null, end_country: null, end_lat: null, end_lng: null });
    const place = placeFromSegment(s, 'start');
    assert.deepEqual(place, { name: 'Hotel Example', address: '1 Sample Street', city: 'Riverton', country: 'Examplestan', lat: 51.5, lng: -0.12 });
    assert.equal(placeFromSegment(s, 'end'), null);
    // an untouched place round-trips unchanged
    const columns = placeColumns('start', place);
    for (const [key, value] of Object.entries(columns)) assert.equal(value, s[key], key);
    assert.deepEqual(placeColumns('end', null), { end_place_name: null, end_address: null, end_city: null, end_country: null, end_lat: null, end_lng: null });
    // a database numeric as text is a number; a half point is no point
    assert.deepEqual(placeFromSegment({ start_lat: '10.5', start_lng: '20' }, 'start'),
        { name: null, address: null, city: null, country: null, lat: 10.5, lng: 20 });
    assert.equal(placeFromSegment({ start_lat: 10 }, 'start'), null);
});

test('bookingChanges: only changed booking fields; the whole segment list when any segment changed', () => {
    const segments = [{ id: 's1', kind: 'flight', start_date: '2027-04-10', start_time: '09:00' }, { kind: 'stay', start_date: '2027-04-10' }];
    const before = { type: 'flight', title: 'A', provider: null, reference: 'R1', notes: null, days: null, segments };
    assert.deepEqual(bookingChanges(before, structuredClone(before)), {});
    assert.deepEqual(bookingChanges(before, { ...before, title: 'B', notes: 'n' }), { title: 'B', notes: 'n' });
    const moved = [segments[1], segments[0]];
    assert.deepEqual(bookingChanges(before, { ...before, segments: moved }), { segments: moved });
    const edited = [{ ...segments[0], start_time: null }, segments[1]];
    assert.deepEqual(bookingChanges(before, { ...before, segments: edited }), { segments: edited });
    const days = [{ offset: 0, lines: ['Arrive'] }];
    assert.deepEqual(bookingChanges(before, { ...before, days }), { days });
    assert.deepEqual(bookingChanges({ ...before, days }, { ...before, days: null }), { days: null });
});

test('linesFromText and daysFromTexts: one line per item, blank lines and days left out', () => {
    assert.deepEqual(linesFromText('  Morning walk \n\n Afternoon: free  \r\n'), ['Morning walk', 'Afternoon: free']);
    assert.deepEqual(linesFromText(''), []);
    assert.deepEqual(daysFromTexts([[2, 'Boat trip'], [0, 'Arrive\nDinner'], [1, '  ']]),
        [{ offset: 0, lines: ['Arrive', 'Dinner'] }, { offset: 2, lines: ['Boat trip'] }]);
    assert.equal(daysFromTexts([[0, ''], [1, '\n']]), null);
});

test('dayBoxes: day 1 to the last date, and any saved day past it (#768)', () => {
    const boxes = dayBoxes({ first: '2027-01-30', last: '2027-02-01' }, null);
    assert.deepEqual(boxes.map(b => [b.offset, b.date, b.day]), [[0, '2027-01-30', 1], [1, '2027-01-31', 2], [2, '2027-02-01', 3]]);
    const longer = dayBoxes({ first: '2027-01-30', last: '2027-01-30' }, [{ offset: 3, lines: ['Kept'] }]);
    assert.deepEqual(longer.map(b => b.offset), [0, 1, 2, 3]);
    assert.deepEqual(dayBoxes(null, null), []);
});

test('mailBookingsText: the count only when an email saved more than one booking', () => {
    assert.equal(mailBookingsText(3), '3 bookings');
    for (const n of [null, undefined, 0, 1]) assert.equal(mailBookingsText(n), '');
});

test('SEGMENT_KINDS: every booking type but tour, in the same order', () => {
    assert.deepEqual(SEGMENT_KINDS, Object.keys(BOOKING_TYPES).filter(t => t !== 'tour'));
    assert.deepEqual(SEGMENT_KINDS, ['flight', 'transport', 'stay', 'car', 'activity', 'other']);
});

test('routeLines: one dashed line per segment with both points, never joining segments (owner, #768)', () => {
    const flight = seg({ kind: 'flight', start_lat: 51.47, start_lng: -0.45, end_lat: 40.64, end_lng: -73.78 });
    const back = seg({ kind: 'flight', start_lat: 40.64, start_lng: -73.78, end_lat: 51.47, end_lng: -0.45 });
    const hotel = seg({ kind: 'stay', start_lat: 40.75, start_lng: -73.98 });
    const sameSpot = seg({ kind: 'car', start_lat: 1, start_lng: 2, end_lat: 1, end_lng: 2 });
    assert.deepEqual(routeLines([bk({}, [flight, hotel, back]), bk({}, [sameSpot])]), [
        [[51.47, -0.45], [40.64, -73.78]],
        [[40.64, -73.78], [51.47, -0.45]],
    ]);
    assert.deepEqual(routeLines([bk({}, [hotel])]), []);
    assert.deepEqual(routeLines([]), []);
});

test('segmentError: a 400 naming a segment, its 0-based index and field (Task 10 fix 1)', () => {
    assert.deepEqual(segmentError('segments.1.end_time: Must be a time, as HH:MM'), { index: 1, field: 'end_time', text: 'Must be a time, as HH:MM' });
    assert.deepEqual(segmentError('title: Title is required; segments.0.details.seat: Must be 200 characters or fewer'),
        { index: 0, field: 'details.seat', text: 'Must be 200 characters or fewer' });
    assert.deepEqual(segmentError('segments.2.start_place.name: Must be 200 characters or fewer').field, 'start_place.name');
    for (const other of ["The end can't be before the start", 'segments: A booking needs at least one segment', 'title: x', '', null, undefined]) {
        assert.equal(segmentError(other), null, String(other));
    }
});

test('endBeforeStart: a timed end before a timed start in the same zone only (Task 10 fix 1)', () => {
    const item = { start_date: '2027-04-10', start_time: '10:00', start_tz: 'Europe/London', end_date: '2027-04-10', end_time: '09:00', end_tz: 'europe/london' };
    assert.equal(endBeforeStart(item), true);
    assert.equal(endBeforeStart({ ...item, end_date: '2027-04-11' }), false);
    assert.equal(endBeforeStart({ ...item, end_time: '10:00' }), false);
    assert.equal(endBeforeStart({ ...item, end_tz: 'America/New_York' }), false, 'other zones: the server decides');
    assert.equal(endBeforeStart({ ...item, end_time: null }), false);
    assert.equal(endBeforeStart({ ...item, start_time: null }), false);
});

test('same: request values compared, null and undefined as one', () => {
    assert.equal(same({ a: [1] }, { a: [1] }), true);
    assert.equal(same(null, undefined), true);
    assert.equal(same('a', 'b'), false);
});

// ── The trip page's lead card, gaps and At a glance (#759)

test('typeCountParts and typeCountText: confirmed counts by type, in the editor\'s order, zeros skipped', () => {
    const counts = { flight: 2, transport: 0, stay: 1, car: 0, activity: 0, tour: 1, other: 0 };
    assert.deepEqual(typeCountParts(counts), [
        { type: 'flight', n: 2, text: '2 Flight' },
        { type: 'stay', n: 1, text: '1 Stay' },
        { type: 'tour', n: 1, text: '1 Tour' },
    ]);
    assert.equal(typeCountText(counts), '2 Flight · 1 Stay · 1 Tour');
    assert.equal(typeCountText({ car: 1, other: 3 }), '1 Car hire · 3 Other');
    assert.deepEqual(typeCountParts({ flight: 0 }), []);
    assert.equal(typeCountText(undefined), '');
});

test('typeGroup: blue for travel, orange for stays and tours, grey for the rest', () => {
    assert.deepEqual(['flight', 'transport', 'stay', 'tour', 'car', 'activity', 'other', 'nonsense', undefined].map(typeGroup),
        ['travel', 'travel', 'stay', 'stay', 'other', 'other', 'other', 'other', 'other']);
});

test('shortDayLabel: weekday, day and month without the year', () => {
    assert.equal(shortDayLabel('2099-05-13'), 'Wed 13 May');
    assert.equal(shortDayLabel('2027-02-11'), 'Thu 11 Feb');
});

test('gapText: each notice as one sentence', () => {
    assert.equal(gapText({ kind: 'night', date: '2027-02-11' }), 'No stay booked for the night of Thu 11 Feb');
    assert.equal(gapText({ kind: 'empty' }), 'Nothing booked yet');
    const one = seg({ kind: 'flight', details: { departure_airport: 'LHR', arrival_airport: 'HND' } });
    const single = bk({ type: 'flight', title: 'Flight home' }, [one]);
    assert.equal(gapText({ kind: 'seat', booking: single, segment: single.segments[0] }), 'Flight home has no seat yet');
    const legs = bk({ type: 'flight', title: 'Flights out' }, [
        seg({ kind: 'flight', details: { departure_airport: 'LHR', arrival_airport: 'DOH' } }),
        seg({ kind: 'flight', details: { departure_airport: 'DOH', arrival_airport: 'HND' } }),
    ]);
    assert.equal(gapText({ kind: 'seat', booking: legs, segment: legs.segments[1] }), 'Flights out · DOH → HND has no seat yet');
    // A flight beside a transfer: one flight segment, so no leg
    const mixed = bk({ type: 'flight', title: 'Flight and transfer' }, [one, seg({ kind: 'transport' })]);
    assert.equal(gapText({ kind: 'seat', booking: mixed, segment: mixed.segments[0] }), 'Flight and transfer has no seat yet');
});

test('leadTimeText: minutes, hours and whole days', () => {
    assert.deepEqual([5, 45, 60, 90, 180, 1440, 2880, 1500, 10080].map(leadTimeText),
        ['5 min', '45 min', '1 h', '1 h 30 min', '3 h', '1 day', '2 days', '25 h', '7 days']);
});

test('glanceLines: counts as label and value, the tour, the reminders when known', () => {
    const tour = bk({ type: 'tour', title: 'Highlands' }, [seg({ start_date: '2027-04-09' }), seg({ start_date: '2027-04-12', end_date: '2027-04-21' })]);
    const counts = { flights: 3, checkinOpen: 1, nights: { booked: 9, total: 10 }, transport: 2, tour: { booking: tour, day: 6, of: 13 } };
    const settings = { tripFlightLeadMin: 180, tripOtherLeadMin: 60, tripCheckinLeadMin: 1440 };
    const text = lines => lines.map(l => `${l.label}: ${l.value}`);
    assert.deepEqual(text(glanceLines(counts, settings)), [
        'Flights: 3 · check-in open for 1',
        'Nights booked: 9 of 10',
        'Transport: 2',
        'Tour: Highlands · day 6 of 13',
        'Reminders: 3 h before flights · 1 h before others · check-in 1 day before',
    ]);
    // Settings unread: no reminders line; a tour not under way shows its dates
    assert.deepEqual(text(glanceLines({ ...counts, checkinOpen: 0, transport: 0, tour: { booking: tour } }, null)), [
        'Flights: 3',
        'Nights booked: 9 of 10',
        'Tour: 9–21 Apr 2027',
    ]);
    assert.deepEqual(glanceLines({ flights: 0, checkinOpen: 0, nights: { booked: 0, total: 0 }, transport: 0, tour: null }, null), []);
});
