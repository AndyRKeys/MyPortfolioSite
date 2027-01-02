// The trip pages' plan rules (#759): moments, the lead card, Later today and
// the rest, check-in, gaps, At a glance and the list's hero trip.
// Usage: node --test scripts/tests/test-trips-plan.mjs   (Node 22 or later)
//
// Every fixture is made up. In February and March London is UTC+0 and Tokyo
// UTC+9; from 28 Mar 2027 London is UTC+1.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
    LEAD_WINDOW_MIN, todayIn, buildMoments, tourDayInfo, activeTour, leadCard, countdownText, whenText, tripDay,
    laterToday, restRows, checkinOpensAt, checkinNote, findGaps, nightsBooked, glanceCounts, tripStatus, heroTrip,
    tripDayText, tripSummary, momentTime, momentTitle, leadLabel, checkinText, listGroups, statusText, listNext, listShape,
    leadPlan, leadShape, listNeedsRefresh, momentUnderWay, untilText,
} from '../../resources/js/admin/trips/plan.js';

// Made-up bookings in the API's shape, as test-trips-format.mjs
let nextId = 0;
const seg = (over = {}) => ({
    id: `s${++nextId}`, position: 0, kind: 'other', start_date: '2027-04-10', start_time: null, start_tz: 'Europe/London',
    end_date: null, end_time: null, end_tz: null, start_utc: '2027-04-09T23:00:00Z', end_utc: null,
    start_place_name: null, start_city: null, details: {}, review_flags: null, ...over,
});
const bk = (over = {}, segments = [seg()]) => {
    const segs = segments.map((s, i) => ({ ...s, position: i }));
    return { id: `b${++nextId}`, type: 'other', status: 'confirmed', title: 'Sample', reference: null, days: null, review_flags: null,
        start_date: segs[0].start_date, segments: segs, ...over };
};
const at = iso => new Date(iso);
const MIN = 60 * 1000;
const LONDON = 'Europe/London';
const TOKYO = 'Asia/Tokyo';

// A London activity, both sides timed, on one date in winter (UTC+0)
const londonActivity = (date, from, to, over = {}) => bk({ type: 'activity', title: `Activity ${from}` }, [seg({
    kind: 'activity', start_date: date, start_time: from, start_utc: `${date}T${from}:00Z`,
    end_date: date, end_time: to, end_tz: LONDON, end_utc: `${date}T${to}:00Z`, ...over,
})]);
const flightAt = (iso, over = {}) => bk({ type: 'flight', title: 'Flight out' }, [seg({
    kind: 'flight', start_date: iso.slice(0, 10), start_time: iso.slice(11, 16), start_utc: iso, details: { seat: '12A' }, ...over,
})]);

// A 13-day tour, 9–21 Apr 2027 (London, UTC+1): a joining meeting, a stay on
// days 5–7 in Riverton, a night train on day 8, a date-only farewell on day 13
const tour = bk({ type: 'tour', title: 'Northern Highlights', reference: 'TOUR1', days: [
    { offset: 4, lines: ['Morning: guided walk of the old town'] },
    { offset: 5, lines: ['Evening: optional boat trip', 'Dinner included'] },
    { offset: 12, lines: ['Farewell breakfast'] },
] }, [
    seg({ kind: 'activity', start_date: '2027-04-09', start_time: '18:00', start_utc: '2027-04-09T17:00:00Z' }),
    seg({ kind: 'stay', start_date: '2027-04-13', end_date: '2027-04-16', end_tz: LONDON, start_utc: '2027-04-12T23:00:00Z',
        end_utc: '2027-04-15T23:00:00Z', start_place_name: 'Hotel Example', start_city: 'Riverton' }),
    seg({ kind: 'transport', start_date: '2027-04-16', start_time: '22:00', start_utc: '2027-04-16T21:00:00Z',
        end_date: '2027-04-17', end_time: '08:00', end_tz: LONDON, end_utc: '2027-04-17T07:00:00Z' }),
    seg({ kind: 'activity', start_date: '2027-04-21', start_utc: '2027-04-20T23:00:00Z' }),
]);
const tourTrip = { start_date: '2027-04-08', end_date: '2027-04-22' };

// The Tokyo-shaped trip, 8–18 Feb 2027: two flight legs, a Shinjuku stay for
// the 9th and 10th, the night of the 11th open, two trains, a tour 12–17 Feb
// with a stay for its nights and a group flight, and the flight home overnight
const tokyoTrip = { start_date: '2027-02-08', end_date: '2027-02-18' };
const tokyoFlights = bk({ type: 'flight', title: 'Flights to Tokyo' }, [
    seg({ kind: 'flight', start_date: '2027-02-08', start_time: '21:30', start_tz: LONDON, start_utc: '2027-02-08T21:30:00Z',
        end_date: '2027-02-09', end_time: '18:45', end_tz: TOKYO, end_utc: '2027-02-09T09:45:00Z', details: { seat: '31K' } }),
    seg({ kind: 'flight', start_date: '2027-02-17', start_time: '22:00', start_tz: TOKYO, start_utc: '2027-02-17T13:00:00Z',
        end_date: '2027-02-18', end_time: '05:00', end_tz: LONDON, end_utc: '2027-02-18T05:00:00Z' }),
]);
const shinjuku = bk({ type: 'stay', title: 'Hotel in Shinjuku' }, [seg({ kind: 'stay', start_date: '2027-02-09', start_time: '15:00',
    start_tz: TOKYO, start_utc: '2027-02-09T06:00:00Z', end_date: '2027-02-11', end_time: '11:00', end_tz: TOKYO,
    end_utc: '2027-02-11T02:00:00Z', start_place_name: 'Hotel in Shinjuku', start_city: 'Tokyo' })]);
const trains = bk({ type: 'transport', title: 'Trains' }, [
    seg({ kind: 'transport', start_date: '2027-02-09', start_time: '19:30', start_tz: TOKYO, start_utc: '2027-02-09T10:30:00Z',
        end_date: '2027-02-09', end_time: '20:30', end_tz: TOKYO, end_utc: '2027-02-09T11:30:00Z' }),
    seg({ kind: 'transport', start_date: '2027-02-12', start_time: '09:00', start_tz: TOKYO, start_utc: '2027-02-12T00:00:00Z',
        end_date: '2027-02-12', end_time: '11:15', end_tz: TOKYO, end_utc: '2027-02-12T02:15:00Z' }),
]);
const kansaiTour = bk({ type: 'tour', title: 'Kansai tour', days: [{ offset: 1, lines: ['Temples'] }] }, [
    seg({ kind: 'stay', start_date: '2027-02-12', start_tz: TOKYO, start_utc: '2027-02-11T15:00:00Z', end_date: '2027-02-17',
        end_tz: TOKYO, end_utc: '2027-02-16T15:00:00Z', start_place_name: 'Kyoto Inn', start_city: 'Kyoto' }),
    seg({ kind: 'flight', start_date: '2027-02-15', start_time: '08:00', start_tz: TOKYO, start_utc: '2027-02-14T23:00:00Z',
        end_date: '2027-02-15', end_time: '09:30', end_tz: TOKYO, end_utc: '2027-02-15T00:30:00Z' }),
]);
const tokyoBookings = [tokyoFlights, shinjuku, trains, kansaiTour];

// ── Moments

test('buildMoments: a flight is one span, a stay a start and an end', () => {
    const flight = flightAt('2027-02-12T12:00:00Z', { end_date: '2027-02-12', end_time: '14:00', end_tz: LONDON, end_utc: '2027-02-12T14:00:00Z' });
    const [span] = buildMoments([flight]);
    assert.equal(buildMoments([flight]).length, 1);
    assert.equal(span.role, 'span');
    assert.equal(span.timed, true);
    assert.equal(span.date, '2027-02-12');
    assert.equal(span.tz, LONDON);
    assert.deepEqual(span.at, at('2027-02-12T12:00:00Z'));
    assert.deepEqual(span.until, at('2027-02-12T14:00:00Z'));
    assert.equal(span.inTour, false);

    const moments = buildMoments([shinjuku]);
    assert.deepEqual(moments.map(m => [m.role, m.date, m.tz, m.timed, m.until]),
        [['start', '2027-02-09', TOKYO, true, null], ['end', '2027-02-11', TOKYO, true, null]]);
});

test('buildMoments: a car hire with no end is only a start; a date-only activity is not timed', () => {
    const car = bk({ type: 'car' }, [seg({ kind: 'car', start_date: '2027-02-12', start_time: '09:00', start_utc: '2027-02-12T09:00:00Z' })]);
    assert.deepEqual(buildMoments([car]).map(m => m.role), ['start']);
    const activity = bk({ type: 'activity' }, [seg({ kind: 'activity', start_date: '2027-02-20', start_utc: '2027-02-20T00:00:00Z' })]);
    const [m] = buildMoments([activity]);
    assert.equal(m.timed, false);
    assert.equal(m.until, null, 'no end, so never under way');
});

test('buildMoments: a tour\'s stay gives none, its flight a span in the tour; drafts give none', () => {
    const moments = buildMoments([kansaiTour]);
    assert.deepEqual(moments.map(m => [m.segment.kind, m.role, m.inTour]), [['flight', 'span', true]]);
    assert.deepEqual(buildMoments([{ ...shinjuku, status: 'draft' }]), []);
});

test('buildMoments: sorted by instant across bookings, a date-only end until the end of its date', () => {
    const moments = buildMoments(tokyoBookings);
    const times = moments.map(m => m.at.getTime());
    assert.deepEqual(times, [...times].sort((a, b) => a - b));
    const act = bk({ type: 'activity' }, [seg({ kind: 'activity', start_date: '2027-02-12', start_time: '10:00', start_utc: '2027-02-12T10:00:00Z',
        end_date: '2027-02-13', end_tz: LONDON, end_utc: '2027-02-13T00:00:00Z' })]);
    assert.deepEqual(buildMoments([act])[0].until, at('2027-02-14T00:00:00Z'));
});

// ── The lead card

test('leadCard 1: an activity under way is Now', () => {
    const { lead } = leadCard([londonActivity('2027-02-12', '10:00', '13:00')], at('2027-02-12T11:00:00Z'), '2027-02-12');
    assert.equal(lead.kind, 'now');
    assert.equal(lead.moment.segment.start_time, '10:00');
});

test('leadCard 2 and 3: a flight at +180 min leads; at +181 min on a tour day the tour leads', () => {
    const now = at('2027-04-14T08:00:00Z');
    assert.equal(LEAD_WINDOW_MIN, 180);
    const soon = flightAt('2027-04-14T11:00:00Z');
    const r180 = leadCard([tour, soon], now, '2027-04-14');
    assert.equal(r180.lead.kind, 'next');
    assert.equal(r180.lead.moment.booking, soon);
    assert.equal(r180.tourToday.day, 6, 'a next lead on a tour day brings the compact tour block');
    assert.equal(r180.tourToday.of, 13);

    const later = flightAt('2027-04-14T11:01:00Z');
    const r181 = leadCard([tour, later], now, '2027-04-14');
    assert.equal(r181.lead.kind, 'tour');
    assert.equal(r181.lead.info.day, 6);
    assert.equal(r181.tourToday, null);
    assert.equal(r181.nextTimed.booking, later);
});

test('leadCard 4 and 5: a date-only next; nothing left', () => {
    const activity = bk({ type: 'activity' }, [seg({ kind: 'activity', start_date: '2027-02-20', start_utc: '2027-02-20T00:00:00Z' })]);
    const r = leadCard([activity], at('2027-02-12T09:00:00Z'), '2027-02-12');
    assert.equal(r.lead.kind, 'next');
    assert.equal(r.lead.moment.timed, false);
    assert.equal(r.nextTimed, null);

    const gone = leadCard([flightAt('2027-02-10T09:00:00Z')], at('2027-02-12T09:00:00Z'), '2027-02-12');
    assert.deepEqual(gone, { lead: { kind: 'none' }, tourToday: null, nextTimed: null });
});

test('leadCard: a 5-night stay and a 3-day car hire picked up yesterday are never Now', () => {
    const now = at('2027-02-12T12:00:00Z');
    const stay = bk({ type: 'stay' }, [seg({ kind: 'stay', start_date: '2027-02-11', start_time: '15:00', start_utc: '2027-02-11T15:00:00Z',
        end_date: '2027-02-16', end_time: '11:00', end_tz: LONDON, end_utc: '2027-02-16T11:00:00Z' })]);
    const car = bk({ type: 'car' }, [seg({ kind: 'car', start_date: '2027-02-11', start_time: '09:00', start_utc: '2027-02-11T09:00:00Z',
        end_date: '2027-02-14', end_time: '09:00', end_tz: LONDON, end_utc: '2027-02-14T09:00:00Z' })]);
    for (const booking of [stay, car]) {
        const { lead } = leadCard([booking], now, '2027-02-12');
        assert.equal(lead.kind, 'next', booking.type);
        assert.equal(lead.moment.role, 'end', booking.type);
    }
});

// Ruling 23: a span under way for more than 24 h leads only when nothing timed starts within 3 h
const festival = () => londonActivity('2027-02-11', '10:00', '18:00', { end_date: '2027-02-14', end_utc: '2027-02-14T18:00:00Z' });
const festivalTrip = { start_date: '2027-02-10', end_date: '2027-02-16' };

test('leadCard (Ruling 23): a 3-day festival under way and a flight in 1 h: the flight leads, the festival is still listed', () => {
    const now = at('2027-02-12T12:00:00Z');
    const fest = festival();
    const flight = flightAt('2027-02-12T13:00:00Z');
    const plan = leadPlan({ trip: festivalTrip, bookings: [fest, flight], now, today: '2027-02-12', zone: LONDON });
    assert.deepEqual([plan.lead.kind, plan.lead.moment.booking], ['next', flight]);
    // The festival is the first row of Later today, under way ("Now · until Sun 14 Feb 18:00"), not a dated row in the rest
    assert.equal(plan.later[0].booking, fest);
    assert.equal(momentUnderWay(plan.later[0], now), true);
    assert.equal(untilText(plan.later[0], '2027-02-12'), 'Sun 14 Feb 18:00');
    assert.equal(plan.rest.rows.some(r => r.moment?.booking === fest), false);
});

test('untilText: the end time today, else its day too; a date-only end by its day', () => {
    const m = over => ({ segment: { end_date: '2027-02-12', end_time: '18:00', ...over } });
    assert.equal(untilText(m(), '2027-02-12'), '18:00');
    assert.equal(untilText(m({ end_time: null }), '2027-02-12'), 'end of today');
    assert.equal(untilText(m({ end_date: '2027-02-14', end_time: null }), '2027-02-12'), 'Sun 14 Feb');
});

test('leadCard (Ruling 23) edges: exactly 24 h under way is short; a flight exactly 180 min away is within the window', () => {
    const now = at('2027-02-12T12:00:00Z');
    const exactDay = londonActivity('2027-02-12', '10:00', '10:00', { end_date: '2027-02-13', end_utc: '2027-02-13T10:00:00Z' });
    const dayAndAMinute = londonActivity('2027-02-12', '10:00', '10:01', { end_date: '2027-02-13', end_utc: '2027-02-13T10:01:00Z' });
    const flight = flightAt('2027-02-12T13:00:00Z');
    assert.equal(leadCard([exactDay, flight], now, '2027-02-12').lead.moment.booking, exactDay, 'exactly 24 h still leads');
    assert.equal(leadCard([dayAndAMinute, flight], now, '2027-02-12').lead.moment.booking, flight, '24 h 1 min gives way');
    const fest = festival();
    assert.equal(leadCard([fest, flightAt('2027-02-12T15:00:00Z')], now, '2027-02-12').lead.kind, 'next', '180 min: the flight leads');
    assert.equal(leadCard([fest, flightAt('2027-02-12T15:01:00Z')], now, '2027-02-12').lead.kind, 'now', '181 min: the festival is Now');
});

test('leadCard (Ruling 23): a 3-day festival under way with nothing within 3 h is Now', () => {
    const now = at('2027-02-12T12:00:00Z');
    const fest = festival();
    const { lead } = leadCard([fest, flightAt('2027-02-12T15:01:00Z')], now, '2027-02-12');
    assert.deepEqual([lead.kind, lead.moment.booking], ['now', fest]);
    assert.equal(leadCard([fest], now, '2027-02-12').lead.kind, 'now');
});

test('leadCard (Ruling 23): a span of 24 h or less under way still beats a flight in 1 h', () => {
    const now = at('2027-02-12T12:00:00Z');
    const day = londonActivity('2027-02-12', '10:00', '18:00', { end_date: '2027-02-13', end_utc: '2027-02-13T10:00:00Z' });
    const { lead } = leadCard([day, flightAt('2027-02-12T13:00:00Z')], now, '2027-02-12');
    assert.deepEqual([lead.kind, lead.moment.booking], ['now', day]);
});

test('leadCard (Ruling 23): on a tour day a long span under way gives way to a flight within 3 h, with the compact tour block', () => {
    const now = at('2027-04-14T08:00:00Z');
    const long = londonActivity('2027-04-13', '09:00', '18:00', { end_date: '2027-04-16', end_utc: '2027-04-16T17:00:00Z' });
    const soon = flightAt('2027-04-14T10:00:00Z');
    const r = leadCard([tour, long, soon], now, '2027-04-14');
    assert.deepEqual([r.lead.kind, r.lead.moment.booking], ['next', soon]);
    assert.equal(r.tourToday.day, 6);
});

test('leadPlan and leadShape: the same a minute on; a new lead or a new row changes it; clock text is not in it', () => {
    const bookings = [londonActivity('2027-02-12', '15:00', '16:00'), londonActivity('2027-02-12', '18:00', '19:00')];
    const shape = iso => leadShape(leadPlan({ trip: festivalTrip, bookings, now: at(iso), today: '2027-02-12', zone: LONDON }));
    assert.equal(shape('2027-02-12T09:00:00Z'), shape('2027-02-12T09:01:00Z'), 'only the countdown moved');
    assert.equal(shape('2027-02-12T12:10:00Z'), shape('2027-02-12T12:11:00Z'));
    assert.notEqual(shape('2027-02-12T14:59:00Z'), shape('2027-02-12T15:00:00Z'), 'Next becomes Now');
    assert.notEqual(shape('2027-02-12T15:59:00Z'), shape('2027-02-12T16:00:00Z'), 'it ends; the 18:00 one leads');
    const plan = leadPlan({ trip: festivalTrip, bookings, now: at('2027-02-12T09:00:00Z'), today: '2027-02-12', zone: LONDON });
    assert.deepEqual(Object.keys(plan).sort(), ['later', 'lead', 'moments', 'nextTimed', 'note', 'rest', 'tourToday']);
    assert.equal(leadShape(plan).includes('in '), false);
});

test('leadCard (Review Focus 5): a timed pick-up and a date-only drop-off are never Now', () => {
    const car = bk({ type: 'car' }, [seg({ kind: 'car', start_date: '2027-02-12', start_time: '09:00', start_utc: '2027-02-12T09:00:00Z',
        end_date: '2027-02-14', end_tz: LONDON, end_utc: '2027-02-14T00:00:00Z' })]);
    assert.deepEqual(buildMoments([car]).map(m => [m.role, m.timed]), [['start', true], ['end', false]]);
    const before = leadCard([car], at('2027-02-12T07:00:00Z'), '2027-02-12').lead;
    assert.deepEqual([before.kind, before.moment.role], ['next', 'start']);
    const during = leadCard([car], at('2027-02-13T12:00:00Z'), '2027-02-13').lead;
    assert.deepEqual([during.kind, during.moment.role, during.moment.timed], ['next', 'end', false]);
});

test('leadCard (Review Focus 1): a phone in Tokyo, a London segment under way in UTC terms', () => {
    const now = at('2027-02-12T01:00:00Z');
    const today = todayIn(TOKYO, now);
    assert.equal(today, '2027-02-12');
    const running = londonActivity('2027-02-12', '00:30', '02:00');
    const ended = londonActivity('2027-02-12', '00:00', '00:45');
    assert.equal(leadCard([ended, running], now, today).lead.moment.booking, running);
    assert.equal(leadCard([ended, running], now, today).lead.kind, 'now');
    assert.equal(leadCard([ended], now, today).lead.kind, 'none');
});

test('leadCard (Review Focus 2): the flight the evening before the trip', () => {
    const trip = { start_date: '2027-02-08', end_date: '2027-02-18' };
    const outbound = bk({ type: 'flight', title: 'Flight out' }, [seg({ kind: 'flight', start_date: '2027-02-07', start_time: '21:30',
        start_utc: '2027-02-07T21:30:00Z', end_date: '2027-02-08', end_time: '18:45', end_tz: TOKYO, end_utc: '2027-02-08T09:45:00Z',
        details: { seat: '31K' } })]);
    const now = at('2027-02-07T19:00:00Z');
    const { lead } = leadCard([outbound], now, '2027-02-07');
    assert.deepEqual([lead.kind, lead.moment.booking], ['next', outbound]);
    assert.deepEqual(tripDay(trip, '2027-02-07'), { kind: 'before', days: 1 });
    const gaps = findGaps(trip, [outbound], now, '2027-02-07');
    assert.equal(gaps.some(g => g.date === '2027-02-07'), false, 'the night before the trip is not the trip\'s');
    assert.equal(gaps.some(g => g.date === '2027-02-08'), true, 'its own nights still count');
});

test('tourDayInfo (Review Focus 3): a tour\'s last day with no stay leads with its lines', () => {
    const info = tourDayInfo(tour, '2027-04-21');
    assert.equal(info.day, 13);
    assert.equal(info.of, 13);
    assert.equal(info.town, null);
    assert.equal(info.hotel, null);
    assert.equal(info.stay, null);
    assert.deepEqual(info.lines, ['Farewell breakfast']);
});

test('Review Focus 4: a trip with only drafts has no lead, one empty gap and nothing throws', () => {
    const drafts = tokyoBookings.map(b => ({ ...b, status: 'draft' }));
    const now = at('2027-02-10T00:00:00Z');
    const card = leadCard(drafts, now, '2027-02-10');
    assert.deepEqual(card.lead, { kind: 'none' });
    assert.deepEqual(findGaps(tokyoTrip, drafts, now, '2027-02-10'), [{ kind: 'empty' }]);
    assert.equal(checkinNote(drafts, now, 1440), null);
    const glance = glanceCounts(tokyoTrip, drafts, now, 1440, '2027-02-10');
    assert.deepEqual(glance, { flights: 0, checkinOpen: 0, nights: { booked: 0, total: 10 }, transport: 0, tour: null });
    const moments = buildMoments(drafts);
    assert.deepEqual(laterToday(tokyoTrip, moments, card.lead, now, '2027-02-10', TOKYO), []);
    assert.deepEqual(restRows(drafts, moments, card.lead, [], now, '2027-02-10'), { heading: 'Rest of the trip', rows: [], after: [] });
});

// ── Countdown and when

test('countdownText: minutes, hours, this week and later', () => {
    const now = at('2027-03-16T08:00:00Z');   // a Tuesday
    assert.equal(countdownText(new Date(now.getTime() + 40 * MIN), now, LONDON), 'in 40 min');
    assert.equal(countdownText(new Date(now.getTime() + 100 * MIN), now, LONDON), 'in 1 h 40 min');
    assert.equal(countdownText(new Date(now.getTime() + 120 * MIN), now, LONDON), 'in 2 h');
    assert.equal(countdownText(at('2027-03-17T10:03:00Z'), now, LONDON), 'Tomorrow 10:03');
    assert.equal(countdownText(at('2027-03-19T10:03:00Z'), now, LONDON), 'Fri 10:03');
    assert.equal(countdownText(new Date(now.getTime() + 23 * 24 * 60 * MIN), now, LONDON), 'in 23 days');
    assert.equal(countdownText(at('2027-03-17T10:03:00Z'), now, TOKYO), 'Tomorrow 19:03', 'the day and clock of the zone given');
    // 7 days less an hour: next Tuesday, never "Tue 07:00" on a Tuesday
    assert.equal(countdownText(at('2027-03-23T07:00:00Z'), now, LONDON), 'in 7 days');
    assert.equal(countdownText(at('2027-03-22T07:00:00Z'), now, LONDON), 'Mon 07:00');
});

test('whenText: date-only moments read Today, Tomorrow or the short day; timed ones count down', () => {
    const now = at('2027-03-16T08:00:00Z');
    const dateOnly = date => buildMoments([bk({}, [seg({ start_date: date, start_utc: `${date}T00:00:00Z` })])])[0];
    assert.equal(whenText(dateOnly('2027-03-16'), now, LONDON), 'Today');
    assert.equal(whenText(dateOnly('2027-03-17'), now, LONDON), 'Tomorrow');
    assert.equal(whenText(dateOnly('2027-03-19'), now, LONDON), 'Fri 19 Mar');
    assert.equal(whenText(buildMoments([flightAt('2027-03-16T08:40:00Z')])[0], now, LONDON), 'in 40 min');
});

// ── Days

test('tripDay: during, before and after', () => {
    const trip = { start_date: '2027-02-08', end_date: '2027-02-18' };
    assert.deepEqual(tripDay(trip, '2027-02-12'), { kind: 'during', n: 5, m: 11 });
    assert.deepEqual(tripDay(trip, '2027-02-05'), { kind: 'before', days: 3 });
    assert.deepEqual(tripDay(trip, '2027-02-19'), { kind: 'after' });
});

test('tourDayInfo: day 6 of 13 with the town, hotel and lines of that night', () => {
    const info = tourDayInfo(tour, '2027-04-14');
    assert.equal(info.booking, tour);
    assert.deepEqual([info.day, info.of, info.town, info.hotel], [6, 13, 'Riverton', 'Hotel Example']);
    assert.equal(info.stay, tour.segments[1]);
    assert.deepEqual(info.lines, ['Evening: optional boat trip', 'Dinner included']);
    assert.equal(tourDayInfo(tour, '2027-04-22'), null);
    assert.equal(tourDayInfo(null, '2027-04-14'), null);
});

test('activeTour: a confirmed booking with day lines on that date, the one with a stay first', () => {
    assert.equal(activeTour([tour], '2027-04-14'), tour);
    assert.equal(activeTour([tour], '2027-04-22'), null);
    assert.equal(activeTour([{ ...tour, status: 'draft' }], '2027-04-14'), null);
    const lined = bk({ type: 'activity', title: 'Course', start_date: '2027-04-01', days: [{ offset: 0, lines: ['Lesson'] }] },
        [seg({ kind: 'activity', start_date: '2027-04-01', end_date: '2027-04-30', end_tz: LONDON })]);
    assert.equal(activeTour([lined, tour], '2027-04-14'), tour, 'tour has a stay that night');
    assert.equal(activeTour([lined, tour], '2027-04-10'), lined, 'no stay either night: the earlier start');
});

// ── Later today and the rest

test('laterToday and restRows outside a tour: nothing repeats', () => {
    const trip = { start_date: '2027-03-01', end_date: '2027-03-05' };
    const a = londonActivity('2027-03-02', '10:00', '11:00');
    const b = londonActivity('2027-03-02', '15:00', '16:00');
    const c = londonActivity('2027-03-03', '10:00', '11:00');
    const stay = bk({ type: 'stay' }, [seg({ kind: 'stay', start_date: '2027-03-02', start_time: '16:00', start_utc: '2027-03-02T16:00:00Z',
        end_date: '2027-03-04', end_time: '10:00', end_tz: LONDON, end_utc: '2027-03-04T10:00:00Z' })]);
    const bookings = [a, b, c, stay];
    const now = at('2027-03-02T08:00:00Z');
    const today = '2027-03-02';
    const moments = buildMoments(bookings);
    const { lead } = leadCard(bookings, now, today);
    assert.equal(lead.moment.booking, a);
    const later = laterToday(trip, moments, lead, now, today, LONDON);
    assert.deepEqual(later.map(m => [m.booking.id, m.role]), [[b.id, 'span'], [stay.id, 'start']]);
    const rest = restRows(bookings, moments, lead, later, now, today);
    assert.equal(rest.heading, 'Rest of the trip');
    assert.deepEqual(rest.after, []);
    assert.deepEqual(rest.rows.map(r => [r.kind, r.moment.booking.id, r.moment.role]), [['moment', c.id, 'span'], ['moment', stay.id, 'end']]);
    // Moments built again (a fresh list, as the page's refresh does) still don't repeat
    const again = restRows(bookings, buildMoments(bookings), lead, later, now, today);
    assert.equal(again.rows.length, 2);
    assert.deepEqual(laterToday({ start_date: '2027-03-03', end_date: '2027-03-05' }, moments, lead, now, today, LONDON), [],
        'hidden before the trip starts');
});

test('restRows during a tour: a row per remaining day, a car hire in its day, the flight home after', () => {
    const car = bk({ type: 'car', title: 'Car for a day' }, [seg({ kind: 'car', start_date: '2027-04-15', start_time: '09:00',
        start_utc: '2027-04-15T08:00:00Z', end_date: '2027-04-15', end_time: '18:00', end_tz: LONDON, end_utc: '2027-04-15T17:00:00Z' })]);
    const home = flightAt('2027-04-22T10:00:00Z', { start_date: '2027-04-22', start_time: '11:00' });
    const museum = bk({ type: 'activity', title: 'Museum' }, [seg({ kind: 'activity', start_date: '2027-04-16', start_time: '09:00',
        start_utc: '2027-04-16T08:00:00Z' })]);
    const bookings = [tour, car, home, museum];
    const now = at('2027-04-14T08:00:00Z');
    const today = '2027-04-14';
    const moments = buildMoments(bookings);
    const { lead } = leadCard(bookings, now, today);
    assert.equal(lead.kind, 'tour');
    const later = laterToday(tourTrip, moments, lead, now, today, LONDON);
    assert.deepEqual(later, []);
    const rest = restRows(bookings, moments, lead, later, now, today);
    assert.equal(rest.heading, 'Rest of the tour');
    assert.ok(rest.rows.every(r => r.kind === 'tour-day'));
    assert.deepEqual(rest.rows.map(r => r.day), [7, 8, 9, 10, 11, 12, 13]);
    const day7 = rest.rows[0];
    assert.deepEqual([day7.date, day7.town, day7.hotel, day7.firstLine], ['2027-04-15', 'Riverton', 'Hotel Example', null]);
    assert.deepEqual(day7.items.map(m => [m.booking.id, m.role]), [[car.id, 'start'], [car.id, 'end']]);
    assert.deepEqual(rest.rows[1].items.map(m => m.booking.id), [tour.id, museum.id],
        'the tour\'s own travel (22:00) first, then a separate booking (09:00)');
    assert.equal(rest.rows[6].firstLine, 'Farewell breakfast');
    assert.deepEqual(rest.after.map(m => m.booking), [home]);
});

test('laterToday and restRows: a date-only moment today is in Later today under a timed lead, never repeated', () => {
    const trip = { start_date: '2027-03-01', end_date: '2027-03-05' };
    const flight = flightAt('2027-03-02T10:00:00Z');
    const market = bk({ type: 'activity', title: 'Market' }, [seg({ kind: 'activity', start_date: '2027-03-02', start_utc: '2027-03-02T00:00:00Z' })]);
    const bookings = [flight, market];
    const now = at('2027-03-02T08:00:00Z');
    const today = '2027-03-02';
    const moments = buildMoments(bookings);
    const { lead } = leadCard(bookings, now, today);
    assert.equal(lead.moment.booking, flight);
    const later = laterToday(trip, moments, lead, now, today, LONDON);
    assert.deepEqual(later.map(m => m.booking), [market]);
    const rest = restRows(bookings, moments, lead, later, now, today);
    assert.deepEqual(rest.rows, []);
});

test('restRows during a tour: the tour\'s own date-only item today is never a plain row', () => {
    const today = '2027-04-21';   // day 13: the date-only farewell
    const now = at('2027-04-21T08:00:00Z');
    const onward = flightAt('2027-04-21T09:00:00Z');
    for (const bookings of [[tour], [tour, onward]]) {
        const moments = buildMoments(bookings);
        const { lead } = leadCard(bookings, now, today);
        const later = laterToday(tourTrip, moments, lead, now, today, LONDON);
        assert.deepEqual(later.map(m => m.segment), [tour.segments[3]], lead.kind);
        for (const l of [later, []]) {
            const rest = restRows(bookings, moments, lead, l, now, today);
            assert.equal(rest.heading, 'Rest of the tour');
            assert.equal(rest.rows.some(r => r.kind === 'moment' && r.moment.booking === tour), false, lead.kind);
        }
    }
});

test('restRows with two tours to come: only the next one gets day rows', () => {
    const trip = { start_date: '2027-03-01', end_date: '2027-03-20' };
    const tourOf = (title, from, to) => bk({ type: 'tour', title }, [
        seg({ kind: 'activity', start_date: from, start_utc: `${from}T00:00:00Z` }),
        seg({ kind: 'activity', start_date: to, start_utc: `${to}T00:00:00Z` }),
    ]);
    const second = tourOf('Second tour', '2027-03-14', '2027-03-15');
    const first = tourOf('First tour', '2027-03-10', '2027-03-12');
    const bookings = [second, first];
    const now = at('2027-03-02T08:00:00Z');
    const today = '2027-03-02';
    const moments = buildMoments(bookings);
    const { lead } = leadCard(bookings, now, today);
    const rest = restRows(bookings, moments, lead, laterToday(trip, moments, lead, now, today, LONDON), now, today);
    assert.equal(rest.heading, 'Rest of the trip');
    assert.deepEqual(rest.rows.map(r => r.kind === 'tour-day' ? `${r.booking.title} ${r.date}` : `moment ${r.moment.booking.title} ${r.moment.date}`), [
        'First tour 2027-03-10', 'First tour 2027-03-11', 'First tour 2027-03-12', 'moment Second tour 2027-03-14', 'moment Second tour 2027-03-15',
    ], 'the second tour\'s moments stay plain rows');
});

test('restRows before a tour: its days are rows under Rest of the trip', () => {
    const now = at('2027-02-10T00:00:00Z');
    const today = '2027-02-10';
    const moments = buildMoments(tokyoBookings);
    const { lead } = leadCard(tokyoBookings, now, today);
    const later = laterToday(tokyoTrip, moments, lead, now, today, TOKYO);
    const rest = restRows(tokyoBookings, moments, lead, later, now, today);
    assert.equal(rest.heading, 'Rest of the trip');
    assert.deepEqual(rest.rows.filter(r => r.kind === 'tour-day').map(r => r.date),
        ['2027-02-12', '2027-02-13', '2027-02-14', '2027-02-15', '2027-02-16', '2027-02-17']);
    const day15 = rest.rows.find(r => r.date === '2027-02-15');
    assert.deepEqual(day15.items.map(m => m.segment.kind), ['flight']);
    assert.equal(rest.rows.some(r => r.kind === 'moment' && r.moment.inTour), false);
});

// ── Gaps

const gapTrip = { start_date: '2027-02-08', end_date: '2027-02-10' };   // nights of the 8th and 9th
const gapNow = at('2027-02-01T00:00:00Z');
const nightGaps = bookings => findGaps(gapTrip, bookings, gapNow, '2027-02-01').filter(g => g.kind === 'night').map(g => g.date);
const stayOn = (from, to, over = {}) => bk({ type: 'stay' }, [seg({ kind: 'stay', start_date: from, start_utc: `${from}T00:00:00Z`,
    end_date: to, end_tz: to ? LONDON : null, end_utc: to ? `${to}T00:00:00Z` : null, ...over })]);

test('findGaps: an overnight flight covers its night; a same-day flight covers none', () => {
    const overnight = flightAt('2027-02-08T21:30:00Z', { end_date: '2027-02-09', end_time: '18:45', end_tz: TOKYO, end_utc: '2027-02-09T09:45:00Z' });
    assert.deepEqual(nightGaps([overnight, stayOn('2027-02-09', '2027-02-10')]), []);
    const sameDay = flightAt('2027-02-08T09:00:00Z', { end_date: '2027-02-08', end_time: '20:00', end_tz: LONDON, end_utc: '2027-02-08T20:00:00Z' });
    assert.deepEqual(nightGaps([sameDay, stayOn('2027-02-09', '2027-02-10')]), ['2027-02-08']);
});

test('findGaps: a stay with no end covers its start night; tour stays cover theirs', () => {
    assert.deepEqual(nightGaps([stayOn('2027-02-08', null)]), ['2027-02-09']);
    const groupTour = bk({ type: 'tour', title: 'Group tour' }, [seg({ kind: 'stay', start_date: '2027-02-08', start_utc: '2027-02-08T00:00:00Z',
        end_date: '2027-02-10', end_tz: LONDON, end_utc: '2027-02-10T00:00:00Z' })]);
    assert.deepEqual(findGaps(gapTrip, [groupTour], gapNow, '2027-02-01'), []);
});

test('findGaps: seats for flights still to come, never a tour\'s or a departed one\'s', () => {
    const stays = stayOn('2027-02-08', '2027-02-10');
    const open = flightAt('2027-02-08T09:00:00Z', { details: {} });
    assert.deepEqual(findGaps(gapTrip, [stays, open], gapNow, '2027-02-01'), [{ kind: 'seat', booking: open, segment: open.segments[0] }]);
    const tourFlight = { ...open, type: 'tour' };
    assert.deepEqual(findGaps(gapTrip, [stays, tourFlight], gapNow, '2027-02-01'), []);
    assert.deepEqual(findGaps(gapTrip, [stays, open], at('2027-02-08T10:00:00Z'), '2027-02-08'), [], 'departed');
    const blank = flightAt('2027-02-08T09:00:00Z', { details: { seat: '  ' } });
    assert.equal(findGaps(gapTrip, [stays, blank], gapNow, '2027-02-01').length, 1, 'a blank seat is no seat');
});

test('findGaps: drafts ignored, under one night no night rule, ended trips none', () => {
    const activity = londonActivity('2027-02-08', '10:00', '11:00');
    assert.deepEqual(nightGaps([activity, { ...stayOn('2027-02-08', '2027-02-10'), status: 'draft' }]), ['2027-02-08', '2027-02-09']);
    assert.deepEqual(findGaps({ start_date: '2027-02-08', end_date: '2027-02-08' }, [activity], gapNow, '2027-02-01'), []);
    assert.deepEqual(findGaps(gapTrip, [activity], at('2027-02-11T00:00:00Z'), '2027-02-11'), []);
    assert.deepEqual(findGaps(gapTrip, [], gapNow, '2027-02-01'), [{ kind: 'empty' }]);
});

test('findGaps: during a trip, a night before today is never a gap', () => {
    const trip = { start_date: '2027-02-08', end_date: '2027-02-18' };
    const stays = [stayOn('2027-02-08', '2027-02-09'), stayOn('2027-02-10', '2027-02-14'), stayOn('2027-02-15', '2027-02-18')];
    assert.deepEqual(findGaps(trip, stays, at('2027-02-12T09:00:00Z'), '2027-02-12'), [{ kind: 'night', date: '2027-02-14' }]);
    assert.deepEqual(findGaps(trip, stays, gapNow, '2027-02-01').map(g => g.date), ['2027-02-09', '2027-02-14'], 'before the trip: every night');
});

test('nightsBooked and findGaps on the Tokyo trip: one open night, the 11th', () => {
    assert.deepEqual(nightsBooked(tokyoTrip, tokyoBookings), { booked: 9, total: 10 });
    const gaps = findGaps(tokyoTrip, tokyoBookings, at('2027-02-01T00:00:00Z'), '2027-02-01');
    assert.deepEqual(gaps.filter(g => g.kind === 'night'), [{ kind: 'night', date: '2027-02-11' }]);
    assert.deepEqual(gaps.filter(g => g.kind === 'seat').map(g => g.segment), [tokyoFlights.segments[1]], 'the way home; not the tour flight');
});

// ── Check-in

test('checkinOpensAt: checkin_opens in the departure zone, else departure minus the lead', () => {
    const s = seg({ kind: 'flight', start_time: '08:00', start_utc: '2027-03-21T08:00:00Z' });
    assert.deepEqual(checkinOpensAt(s, 1440), at('2027-03-20T08:00:00Z'));
    assert.deepEqual(checkinOpensAt(s, undefined), at('2027-03-20T08:00:00Z'));
    assert.deepEqual(checkinOpensAt(s, 120), at('2027-03-21T06:00:00Z'));
    const tokyo = { ...s, start_tz: TOKYO, details: { checkin_opens: '2027-03-20T10:00' } };
    assert.deepEqual(checkinOpensAt(tokyo, 1440), at('2027-03-20T01:00:00Z'));
    const summer = { ...s, details: { checkin_opens: '2027-04-20T10:00' } };
    assert.deepEqual(checkinOpensAt(summer, 1440), at('2027-04-20T09:00:00Z'), 'London summer time');
    for (const bad of ['2027-03-20 10:00', '2027-02-30T10:00', '2027-03-20T24:00', '2027-02-32T10:00', '2027-13-01T10:00', '2027-00-10T10:00', 'soon']) {
        assert.deepEqual(checkinOpensAt({ ...s, details: { checkin_opens: bad } }, 1440), at('2027-03-20T08:00:00Z'), bad);
    }
});

test('checkinNote: the next flight still to leave, within 7 days of opening', () => {
    const now = at('2027-03-16T08:00:00Z');
    const inFive = flightAt('2027-03-21T08:00:00Z');
    const note = checkinNote([inFive], now, 1440);
    assert.deepEqual(note, { segment: inFive.segments[0], booking: inFive, opensAt: at('2027-03-20T08:00:00Z'), open: false });
    assert.deepEqual(checkinNote([inFive], now, undefined), note);
    const opened = flightAt('2027-03-21T08:00:00Z', { details: { checkin_opens: '2027-03-15T10:00' } });
    assert.equal(checkinNote([opened], now, 1440).open, true);
    assert.equal(checkinNote([flightAt('2027-03-16T07:00:00Z')], now, 1440), null, 'departed');
    assert.equal(checkinNote([flightAt('2027-03-25T08:00:00Z')], now, 1440), null, 'opens in 8 days');
    assert.equal(checkinNote([{ ...inFive, status: 'draft' }], now, 1440), null);
});

// ── At a glance

test('glanceCounts on the Tokyo trip: flights, check-in, nights, transport and the tour', () => {
    const now = at('2027-02-13T03:00:00Z');
    const g = glanceCounts(tokyoTrip, tokyoBookings, now, 1440, '2027-02-13');
    assert.equal(g.flights, 3);
    assert.equal(g.transport, 2);
    assert.deepEqual(g.nights, { booked: 9, total: 10 });
    assert.equal(g.checkinOpen, 0);
    assert.deepEqual(g.tour, { booking: kansaiTour, day: 2, of: 6 });
    assert.equal(glanceCounts(tokyoTrip, tokyoBookings, at('2027-02-14T23:30:00Z'), 1440, '2027-02-15').checkinOpen, 0, 'tour flight departed; home opens on the 16th');
    assert.equal(glanceCounts(tokyoTrip, tokyoBookings, at('2027-02-16T14:00:00Z'), 1440, '2027-02-16').checkinOpen, 1);
    assert.deepEqual(glanceCounts(tokyoTrip, tokyoBookings, at('2027-02-01T00:00:00Z'), 1440, '2027-02-01').tour, { booking: kansaiTour });
});

// ── The trips list

test('tripStatus and heroTrip: in progress first, the sooner next segment; else the earliest upcoming', () => {
    const today = '2027-02-12';
    const now = at('2027-02-12T09:00:00Z');
    const trip = (id, start, end, next) => ({ id, start_date: start, end_date: end, next_segment: next ? { start_utc: next } : null });
    const long = trip('long', '2027-02-01', '2027-02-20', '2027-02-12T15:00:00Z');
    const short = trip('short', '2027-02-10', '2027-02-15', '2027-02-12T10:00:00Z');
    const quiet = trip('quiet', '2027-02-11', '2027-02-13', null);
    const soon = trip('soon', '2027-03-01', '2027-03-05', '2027-03-01T10:00:00Z');
    const later = trip('later', '2027-04-01', '2027-04-05', null);
    const past = trip('past', '2027-01-01', '2027-01-05', null);
    assert.deepEqual([long, soon, past].map(t => tripStatus(t, today)), ['in-progress', 'upcoming', 'ended']);
    assert.equal(tripStatus(trip('x', today, today), today), 'in-progress');
    assert.equal(heroTrip([quiet, long, short, soon], today, now), short);
    assert.equal(heroTrip([quiet, soon], today, now), quiet);
    assert.equal(heroTrip([past, later, soon], today, now), soon);
    assert.equal(heroTrip([past], today, now), null);
    assert.equal(heroTrip([], today, now), null);
});

test('listGroups: the hero apart, the rest to come by start, past trips newest first', () => {
    const today = '2027-02-12';
    const trip = (id, start, end, next) => ({ id, start_date: start, end_date: end, next_segment: next ? { start_utc: next } : null });
    const now1 = trip('now1', '2027-02-10', '2027-02-15', '2027-02-12T10:00:00Z');
    const now2 = trip('now2', '2027-02-01', '2027-02-20', null);
    const soon = trip('soon', '2027-03-01', '2027-03-05');
    const later = trip('later', '2027-04-01', '2027-04-05');
    const old = trip('old', '2026-06-01', '2026-06-05');
    const recent = trip('recent', '2027-01-01', '2027-01-05');
    const yesterday = trip('yesterday', '2027-02-08', '2027-02-11');
    const g = listGroups([later, old, now2, soon, recent, now1, yesterday], today);
    assert.equal(g.hero, now1);
    assert.deepEqual(g.coming.map(t => t.id), ['now2', 'soon', 'later']);
    assert.deepEqual(g.past.map(t => t.id), ['yesterday', 'recent', 'old']);
    // The wide grid's cards: the hero with the rest, by start date
    assert.deepEqual(g.cards.map(t => t.id), ['now2', 'now1', 'soon', 'later']);
    // With nothing in progress, the next trip is the hero and leaves the grid
    const h = listGroups([later, soon, old], today);
    assert.equal(h.hero, soon);
    assert.deepEqual(h.coming.map(t => t.id), ['later']);
    assert.deepEqual(h.cards.map(t => t.id), ['soon', 'later']);
    assert.deepEqual(listGroups([old], today), { hero: null, coming: [], cards: [], past: [old] });
    assert.deepEqual(listGroups([], today), { hero: null, coming: [], cards: [], past: [] });
});

test('listShape: the same through a day; changes when a trip starts or ends, or the hero moves', () => {
    const trip = (id, start, end, next) => ({ id, start_date: start, end_date: end, next_segment: next ? { start_utc: next } : null });
    const a = trip('a', '2027-02-10', '2027-02-15', '2027-02-12T10:00:00Z');
    const b = trip('b', '2027-02-13', '2027-02-20');
    const c = trip('c', '2027-01-01', '2027-01-05');
    const trips = [a, b, c];
    const on = today => listShape(listGroups(trips, today), today);
    assert.equal(on('2027-02-12'), on('2027-02-12'));
    assert.notEqual(on('2027-02-12'), on('2027-02-13'));   // b starts: its pill changes
    assert.notEqual(on('2027-02-15'), on('2027-02-16'));   // a ends: hero and past change
    // Day 2 to day 3 of a, nothing else moving: the same shape (its text is updated in place)
    assert.equal(on('2027-02-11'), on('2027-02-12'));
});

test('statusText: the pill\'s words for each status', () => {
    assert.deepEqual(['in-progress', 'upcoming', 'ended'].map(statusText), ['In progress', 'Upcoming', 'Ended']);
});

test('listNext: a timed next counts down in its zone; date-only reads All day; none says why', () => {
    const next = over => ({ booking_id: 'b1', booking_type: 'transport', booking_title: 'Train to Kyoto', kind: 'transport',
        start_date: '2027-02-12', start_time: '10:03', start_tz: TOKYO, end_date: '2027-02-12', end_time: '12:18', end_tz: TOKYO,
        start_place_name: 'Tokyo Station', start_utc: '2027-02-12T01:03:00Z', end_utc: '2027-02-12T03:18:00Z', ...over });
    const trip = (n, over = {}) => ({ booking_count: 3, next_segment: n, ...over });
    assert.deepEqual(listNext(trip(next()), at('2027-02-11T23:23:00Z'), LONDON),
        { when: 'Next · in 1 h 40 min', time: '10:03', title: 'Train to Kyoto', place: 'Tokyo Station', kind: 'transport' });
    // Under way: Now, until its end time
    assert.equal(listNext(trip(next()), at('2027-02-12T02:00:00Z'), LONDON).when, 'Now · until 12:18');
    // Its end passed (the list not fetched again yet): never still Now
    assert.equal(listNext(trip(next()), at('2027-02-12T03:30:00Z'), LONDON).when, 'Ended · 12:18');
    // A stay or car whose start passed is never Now (anti-goal); a span with no end is not under way
    const checkin = next({ kind: 'stay', booking_type: 'stay', start_time: '15:00', start_utc: '2027-02-12T06:00:00Z',
        end_date: '2027-02-15', end_time: '11:00', end_utc: '2027-02-15T02:00:00Z' });
    assert.equal(listNext(trip(checkin), at('2027-02-12T07:00:00Z'), LONDON).when, 'Started · 15:00');
    assert.equal(listNext(trip(next({ kind: 'car', booking_type: 'car' })), at('2027-02-12T02:00:00Z'), LONDON).when, 'Started · 10:03');
    assert.equal(listNext(trip(next({ end_time: null, end_date: null, end_utc: null })), at('2027-02-12T02:00:00Z'), LONDON).when,
        'Started · 10:03');
    // A week or more away
    assert.equal(listNext(trip(next()), at('2027-01-20T01:03:00Z'), LONDON).when, 'Next · in 23 days');
    // Date-only: no clock, no countdown; Today / Tomorrow / the day, against today in the zone given
    const allDay = next({ kind: 'activity', booking_title: 'Museum day', start_time: null, start_place_name: null,
        start_date: '2027-02-13', start_utc: '2027-02-12T15:00:00Z' });
    assert.deepEqual(listNext(trip(allDay), at('2027-02-12T09:00:00Z'), LONDON),
        { when: 'Next · Tomorrow', time: 'All day', title: 'Museum day', place: null, kind: 'activity' });
    assert.equal(listNext(trip(allDay), at('2027-02-13T09:00:00Z'), LONDON).when, 'Next · Today');
    assert.equal(listNext(trip(allDay), at('2027-02-01T09:00:00Z'), LONDON).when, 'Next · Sat 13 Feb');
    // Nothing next: no confirmed bookings, or none left
    assert.deepEqual(listNext(trip(null, { booking_count: 0 }), at('2027-02-12T09:00:00Z'), LONDON), { empty: 'Nothing booked yet' });
    assert.deepEqual(listNext(trip(null), at('2027-02-12T09:00:00Z'), LONDON), { empty: 'Nothing else booked' });
    assert.deepEqual(listNext({ next_segment: null }, at('2027-02-12T09:00:00Z'), LONDON), { empty: 'Nothing booked yet' });
});

test('todayIn: the date in the zone given', () => {
    const now = at('2027-02-11T20:00:00Z');
    assert.equal(todayIn(LONDON, now), '2027-02-11');
    assert.equal(todayIn(TOKYO, now), '2027-02-12');
    assert.equal(todayIn('America/Los_Angeles', at('2027-02-12T05:00:00Z')), '2027-02-11');
});

// ── Words for the lead card and its rows (#759)

test('tripDayText: Day N of M during, In N days before, Ended after', () => {
    assert.equal(tripDayText(tokyoTrip, '2027-02-12'), 'Day 5 of 11');
    assert.equal(tripDayText(tokyoTrip, '2027-02-05'), 'In 3 days');
    assert.equal(tripDayText(tokyoTrip, '2027-02-07'), 'In 1 day');
    assert.equal(tripDayText(tokyoTrip, '2027-02-19'), 'Ended');
});

test('momentTime and momentTitle: a stay\'s check-in and check-out, a span by its row title', () => {
    const [checkIn, checkOut] = buildMoments([shinjuku]);
    assert.equal(momentTime(checkIn), '15:00');
    assert.equal(momentTime(checkOut), '11:00');
    assert.equal(momentTitle(checkIn), 'Check-in: Hotel in Shinjuku');
    assert.equal(momentTitle(checkOut), 'Check-out: Hotel in Shinjuku');
    const [leg] = buildMoments([trains]);
    assert.equal(momentTitle(leg), 'Trains · part 1');
    assert.equal(momentTime(leg), '19:30');
    const [farewell] = buildMoments([bk({ type: 'activity', title: 'Farewell' }, [seg({ kind: 'activity', start_date: '2027-04-21' })])]);
    assert.equal(momentTime(farewell), null);
    assert.equal(momentTitle(farewell), 'Farewell');
});

test('leadLabel: Now until its end, Next with its when in its own zone, the tour day, none', () => {
    const activity = londonActivity('2027-02-12', '10:00', '13:00');
    const nowCard = leadCard([activity], at('2027-02-12T11:00:00Z'), '2027-02-12');
    assert.equal(leadLabel(nowCard.lead, at('2027-02-12T11:00:00Z'), LONDON), 'Now · until 13:00');
    const next = leadCard([activity], at('2027-02-12T08:20:00Z'), '2027-02-12');
    assert.equal(leadLabel(next.lead, at('2027-02-12T08:20:00Z'), LONDON), 'Next · in 1 h 40 min');
    // Three days ahead: the weekday and clock of the Tokyo departure, whatever the browser's zone
    const tokyoNow = at('2027-02-14T12:00:00Z');
    const kyoto = bk({ type: 'transport', title: 'Train' }, [seg({ kind: 'transport', start_date: '2027-02-17', start_time: '10:03',
        start_tz: TOKYO, start_utc: '2027-02-17T01:03:00Z' })]);
    assert.equal(leadLabel(leadCard([kyoto], tokyoNow, '2027-02-14').lead, tokyoNow, LONDON), 'Next · Wed 10:03');
    const dateOnly = bk({ type: 'activity' }, [seg({ kind: 'activity', start_date: '2027-02-13', start_utc: '2027-02-13T00:00:00Z' })]);
    const tomorrow = at('2027-02-12T12:00:00Z');
    assert.equal(leadLabel(leadCard([dateOnly], tomorrow, '2027-02-12').lead, tomorrow, LONDON), 'Next · Tomorrow');
    // A date-only end under way: until its end date
    const overnight = londonActivity('2027-02-12', '10:00', '13:00', { end_date: '2027-02-14', end_time: null, end_utc: '2027-02-14T00:00:00Z' });
    const during = at('2027-02-13T09:00:00Z');
    assert.equal(leadLabel(leadCard([overnight], during, '2027-02-13').lead, during, LONDON), 'Now · until Sun 14 Feb');
    const day6 = leadCard([tour], at('2027-04-14T12:00:00Z'), '2027-04-14');
    assert.equal(day6.lead.kind, 'tour');
    assert.equal(leadLabel(day6.lead, at('2027-04-14T12:00:00Z'), LONDON), 'Today · Tour day 6 of 13');
    assert.equal(leadLabel({ kind: 'none' }, tomorrow, LONDON), null);
});

test('checkinText: open, or when it opens with the departure zone named', () => {
    // Departs Mon 22 Mar 06:55 Tokyo; check-in opens 24 h before, Sun 21 Mar 06:55 Tokyo
    const home = bk({ type: 'flight', title: 'Flight home' }, [seg({ kind: 'flight', start_date: '2027-03-22', start_time: '06:55',
        start_tz: TOKYO, start_utc: '2027-03-21T21:55:00Z' })]);
    const text = now => checkinText(checkinNote([home], now, 1440), now);
    assert.equal(text(at('2027-03-16T08:00:00Z')), 'Check-in for Flight home opens Sun 06:55 Tokyo GMT+9.');
    assert.equal(text(at('2027-03-19T20:00:00Z')), 'Check-in for Flight home opens tomorrow 06:55 Tokyo GMT+9.');
    assert.equal(text(at('2027-03-20T12:00:00Z')), 'Check-in for Flight home opens in 9 h 55 min, at 06:55 Tokyo GMT+9.');
    assert.equal(text(at('2027-03-21T12:00:00Z')), 'Check-in is open for Flight home.');
});

test('tripSummary: the wide header\'s days, bookings and zone; the phone\'s day and zone, the zone the owner is in now', () => {
    const draft = bk({ status: 'draft' }, [seg({ start_date: '2027-02-08', start_tz: TOKYO, start_utc: '2027-02-07T15:00:00Z' })]);
    const all = [trains, tokyoFlights, draft, shinjuku, kansaiTour];
    // Day 5, after landing at Haneda: the last segment started is a Tokyo train
    assert.deepEqual(tripSummary(tokyoTrip, all, '2027-02-12', at('2027-02-12T03:00:00Z')),
        { wide: '11 days · 4 bookings · Tokyo GMT+9', phone: 'Day 5 of 11 · Times in Tokyo GMT+9' });
    // Under way on the outbound flight: its end zone
    assert.equal(tripSummary(tokyoTrip, all, '2027-02-09', at('2027-02-09T01:00:00Z')).phone, 'Day 2 of 11 · Times in Tokyo GMT+9');
    // Before the outbound flight departs: its start zone, London (a draft never counts)
    assert.deepEqual(tripSummary(tokyoTrip, all, '2027-02-05', at('2027-02-05T12:00:00Z')),
        { wide: '11 days · 4 bookings · London GMT', phone: 'In 3 days · Times in London GMT' });
    assert.deepEqual(tripSummary(tokyoTrip, [shinjuku], '2027-02-05', at('2027-02-05T12:00:00Z')),
        { wide: '11 days · 1 booking · Tokyo GMT+9', phone: 'In 3 days · Times in Tokyo GMT+9' });
    assert.deepEqual(tripSummary({ start_date: '2027-02-08', end_date: '2027-02-08' }, [draft], '2027-02-09', at('2027-02-09T12:00:00Z')),
        { wide: '1 day · 0 bookings', phone: 'Ended' });
});

test('listNeedsRefresh: why the list is asked again, once a shown next segment is no longer what the server would pick', () => {
    const seg2 = over => ({ kind: 'transport', start_time: '10:03', end_time: '12:18',
        start_utc: '2027-02-12T01:03:00Z', end_utc: '2027-02-12T03:18:00Z', ...over });
    const trips = n => [{ id: 'a', next_segment: null }, { id: 'b', next_segment: n }];
    assert.equal(listNeedsRefresh(trips(seg2()), at('2027-02-12T01:00:00Z')), null, 'still to start');
    assert.equal(listNeedsRefresh(trips(seg2()), at('2027-02-12T02:00:00Z')), null, 'under way, as the server sent it');
    assert.equal(listNeedsRefresh(trips(seg2()), at('2027-02-12T03:18:00Z')), 'passed', 'it ended');
    assert.equal(listNeedsRefresh(trips(seg2({ kind: 'stay' })), at('2027-02-12T01:03:00Z')), 'passed', 'a check-in passed');
    assert.equal(listNeedsRefresh(trips(seg2({ end_time: null })), at('2027-02-12T02:00:00Z')), 'passed', 'no timed end: never under way');
    assert.equal(listNeedsRefresh(trips(seg2({ start_time: null })), at('2027-02-12T02:00:00Z')), 'passed', 'a date-only start passed');
    // A span under way for more than 24 h: something timed may come within 3 h, so it is asked again, but rarely
    const long = seg2({ end_utc: '2027-02-14T03:18:00Z' });
    assert.equal(listNeedsRefresh(trips(long), at('2027-02-12T02:00:00Z')), 'long-span');
    // Exactly 24 h is still short: as the server sent it
    assert.equal(listNeedsRefresh(trips(seg2({ end_utc: '2027-02-13T01:03:00Z' })), at('2027-02-12T02:00:00Z')), null, 'exactly 24 h');
    // A passed segment on another trip wins over a long span: ask soon
    assert.equal(listNeedsRefresh([{ id: 'a', next_segment: long }, { id: 'b', next_segment: seg2() }], at('2027-02-12T03:18:00Z')), 'passed');
    assert.equal(listNeedsRefresh([], at('2027-02-12T02:00:00Z')), null);
});
