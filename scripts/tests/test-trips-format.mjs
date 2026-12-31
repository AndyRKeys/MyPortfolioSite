// Text and grouping used by the trip pages (#731).
// Usage: node --test scripts/tests/test-trips-format.mjs   (Node 22 or later)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
    dayLabel, dateRangeText, zoneLabel, placePoint, directionsLinks, tripCountText, bookingCountText, deleteTripQuestion,
    mailCheckText, mailOutcome, mailReasonText, mailReceivedText, flagText, flagsByField, flagSummaryText, flagBadgeText, zoneKey,
    outlookLink, OUTLOOK_HOSTS,
} from '../../resources/js/admin/trips/format.js';
import { OUTLOOK_HOSTS as SERVER_OUTLOOK_HOSTS } from '../../backend/utils/tripMailLink.js';
import { groupByLocalDay } from '../../resources/js/admin/trips/timeline.js';

const booking = (id, start_local, extra = {}) => ({ id, start_local, start_tz: 'Europe/London', ...extra });

test('groupByLocalDay puts each booking under its own local start date', () => {
    const stay = booking('stay', '2027-03-13T15:00');
    const flight = booking('flight', '2027-03-14T22:00', { end_local: '2027-03-15T01:10', end_tz: 'America/New_York' });
    const dinner = booking('dinner', '2027-03-14T23:30');
    assert.deepEqual(groupByLocalDay([stay, flight, dinner]).map(g => [g.date, g.label, g.bookings.map(b => b.id)]), [
        ['2027-03-13', 'Sat 13 Mar 2027', ['stay']],
        ['2027-03-14', 'Sun 14 Mar 2027', ['flight', 'dinner']],
    ]);
    assert.deepEqual(groupByLocalDay([]), []);
});

test('groupByLocalDay repeats a day when real-time order goes back a local day', () => {
    // Tokyo 08:00 on the 15th is 23:00Z on the 14th; Hawaii 12:00 on the 14th is 22:00Z the same day:
    // sorted by start_utc, the Hawaii booking comes first, then Tokyo, then Hawaii again
    const groups = groupByLocalDay([
        booking('a', '2027-03-14T12:00', { start_tz: 'Pacific/Honolulu' }),
        booking('b', '2027-03-15T08:00', { start_tz: 'Asia/Tokyo' }),
        booking('c', '2027-03-14T14:00', { start_tz: 'Pacific/Honolulu' }),
    ]);
    assert.deepEqual(groups.map(g => g.date), ['2027-03-14', '2027-03-15', '2027-03-14']);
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
