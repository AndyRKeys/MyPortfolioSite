/**
 * Push reminders (#549 part 3): the pure parts — UK clock, the summary window
 * and the notification text. The sending is tested on real PostgreSQL in
 * tests/db/reminders.db.test.js.
 */
import { describe, it, expect } from 'vitest';
import {
  ukClock, localClock, summaryDue, listTitles, buildReminderMessage, buildSummaryMessage, buildEventMessage,
} from '../../utils/reminders.js';

const at = (iso) => new Date(iso);

describe('ukClock', () => {
  it('23:30 UTC in summer is already tomorrow in the UK', () => {
    expect(ukClock(at('2027-07-01T23:30:00Z'))).toEqual({ date: '2027-07-02', time: '00:30' });
  });

  it('spring forward: 01:00 UTC on 28 March 2027 is 02:00 BST', () => {
    expect(ukClock(at('2027-03-28T01:00:00Z'))).toEqual({ date: '2027-03-28', time: '02:00' });
  });

  it('fall back: 00:30 and 01:30 UTC on 31 October 2027 are both 01:30', () => {
    expect(ukClock(at('2027-10-31T00:30:00Z')).time).toBe('01:30');
    expect(ukClock(at('2027-10-31T01:30:00Z')).time).toBe('01:30');
  });

  it('midnight is 00:00, never 24:00', () => {
    expect(ukClock(at('2027-01-04T00:00:00Z'))).toEqual({ date: '2027-01-04', time: '00:00' });
  });
});

describe('summaryDue', () => {
  // January: UK time = UTC
  it.each([
    ['07:29', 'not-yet'],
    ['07:30', 'due'],
    ['11:29', 'due'],
    ['11:30', 'too-late'],
    ['23:59', 'too-late'],
  ])('summary at 07:30, now %s → %s', (now, want) => {
    expect(summaryDue('07:30', at(`2027-01-04T${now}:00Z`))).toBe(want);
  });

  it('the same UK day only: a 22:00 summary is not due at 01:00 the next day', () => {
    expect(summaryDue('22:00', at('2027-01-05T01:00:00Z'))).toBe('not-yet');
  });

  it('a late summary time has its window cut at midnight', () => {
    expect(summaryDue('23:00', at('2027-01-04T23:59:00Z'))).toBe('due');
  });
});

describe('localClock (#731: clock-time pushes follow the zone the owner is in)', () => {
  it('23:30 UTC on 1 June is 08:30 on 2 June in Tokyo', () => {
    expect(localClock(at('2027-06-01T23:30:00Z'), 'Asia/Tokyo')).toEqual({ date: '2027-06-02', time: '08:30' });
  });

  it('a zone behind UTC: 03:00 UTC on 2 June is 23:00 on 1 June in New York (EDT)', () => {
    expect(localClock(at('2027-06-02T03:00:00Z'), 'America/New_York')).toEqual({ date: '2027-06-01', time: '23:00' });
  });

  it('ukClock is localClock in Europe/London', () => {
    for (const iso of ['2027-07-01T23:30:00Z', '2027-03-28T01:00:00Z', '2027-10-31T01:30:00Z', '2027-01-04T00:00:00Z']) {
      expect(ukClock(at(iso))).toEqual(localClock(at(iso), 'Europe/London'));
    }
  });
});

describe('summaryDue in a zone', () => {
  it('a 07:30 summary is due at 22:30 UTC the evening before in Tokyo (UTC+9)', () => {
    expect(summaryDue('07:30', at('2027-06-01T22:29:00Z'), 'Asia/Tokyo')).toBe('not-yet');
    expect(summaryDue('07:30', at('2027-06-01T22:30:00Z'), 'Asia/Tokyo')).toBe('due');
    expect(summaryDue('07:30', at('2027-06-02T02:30:00Z'), 'Asia/Tokyo')).toBe('too-late');
  });

  it('with no zone it is UK time, as before', () => {
    expect(summaryDue('07:30', at('2027-06-01T22:30:00Z'))).toBe('too-late');
    expect(summaryDue('07:30', at('2027-06-02T06:30:00Z'))).toBe('due');
  });
});

describe('listTitles', () => {
  it('lists up to three, then says how many more', () => {
    expect(listTitles(['A'])).toBe('A');
    expect(listTitles(['A', 'B', 'C'])).toBe('A, B, C');
    expect(listTitles(['A', 'B', 'C', 'D', 'E'])).toBe('A, B, C and 2 more');
  });
});

describe('buildReminderMessage', () => {
  it('title is the task, body the details, opens the Tasks page', () => {
    expect(buildReminderMessage({ id: 'abc', title: 'Call the bank', details: '  Ask about the fee  ' })).toEqual({
      title: 'Call the bank', body: 'Ask about the fee', url: '/admin/workspace/tasks.html', tag: 'task-abc', kind: 'task-reminder',
    });
  });

  it('no details → "Due today"', () => {
    expect(buildReminderMessage({ id: 'abc', title: 'x', details: '  ' }).body).toBe('Due today');
    expect(buildReminderMessage({ id: 'abc', title: 'x', details: null }).body).toBe('Due today');
  });
});

describe('buildSummaryMessage', () => {
  it('counts and the first titles', () => {
    const m = buildSummaryMessage({ todayCount: 4, overdueCount: 1, titles: ['A', 'B', 'C', 'D'] });
    expect(m).toMatchObject({ title: 'Morning summary', url: '/admin/workspace/tasks.html', tag: 'morning-summary', kind: 'morning-summary' });
    expect(m.body.startsWith('4 tasks today, 1 overdue')).toBe(true);
    expect(m.body).toContain('A, B, C and 1 more');
  });

  it('singular, and overdue only', () => {
    expect(buildSummaryMessage({ todayCount: 1, overdueCount: 0, titles: ['A'] }).body.startsWith('1 task today')).toBe(true);
    expect(buildSummaryMessage({ todayCount: 0, overdueCount: 2, titles: ['A', 'B'] }).body.startsWith('2 overdue')).toBe(true);
  });

  it('nothing at all → null (nothing is sent)', () => {
    expect(buildSummaryMessage({ todayCount: 0, overdueCount: 0, titles: [] })).toBeNull();
  });

  it('events only → "Nothing due today" with the folded lines', () => {
    const m = buildSummaryMessage({ todayCount: 0, overdueCount: 0, titles: [], routineTitles: ['X'], overdueTitles: ['Y'] });
    expect(m.body.startsWith('Nothing due today')).toBe(true);
    expect(m.body).toContain('New from routines: X');
    expect(m.body).toContain('Overdue: Y');
  });
});

describe('buildEventMessage', () => {
  it('one notification per kind', () => {
    expect(buildEventMessage('routine-task', ['A', 'B'])).toEqual({
      title: 'New from routines', body: 'A, B', url: '/admin/workspace/tasks.html', tag: 'routine-task', kind: 'routine-task',
    });
    expect(buildEventMessage('task-overdue', ['A'])).toMatchObject({ title: 'Now overdue', tag: 'task-overdue', kind: 'task-overdue' });
  });
});
