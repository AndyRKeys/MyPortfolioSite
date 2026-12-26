/**
 * Workspace routines (#552): the next due date after a task is done, and the
 * daily job's time from WORKSPACE_ROUTINE_SCHEDULE. No database.
 */
import { describe, it, expect } from 'vitest';
import { addInterval, nextDueAfter, routineSchedule, DEFAULT_ROUTINES_TIME } from '../../utils/routineSchedule.js';

describe('addInterval', () => {
  it.each([
    ['2027-01-01', 'day', 1, '2027-01-02'],
    ['2027-01-31', 'day', 1, '2027-02-01'],
    ['2027-12-31', 'day', 1, '2028-01-01'],
    ['2028-02-28', 'day', 1, '2028-02-29'],   // leap year
    ['2027-02-28', 'day', 1, '2027-03-01'],
    ['2027-01-01', 'day', 60, '2027-03-02'],
    ['2027-03-27', 'day', 2, '2027-03-29'],   // across the clocks going forward
    ['2027-10-30', 'day', 1, '2027-10-31'],   // and back
  ])('%s + %i %s(s)… %s', (date, unit, count, want) => {
    expect(addInterval(date, unit, count)).toBe(want);
  });

  it.each([
    ['2027-01-01', 1, '2027-01-08'],
    ['2027-12-29', 1, '2028-01-05'],
    ['2027-01-01', 2, '2027-01-15'],
    ['2028-02-26', 1, '2028-03-04'],
  ])('%s + %i week(s) is %s', (date, count, want) => {
    expect(addInterval(date, 'week', count)).toBe(want);
  });

  it.each([
    ['2027-01-15', 1, '2027-02-15'],
    ['2027-01-31', 1, '2027-02-28'],   // clamps to the end of February
    ['2028-01-31', 1, '2028-02-29'],   // a leap year's February
    ['2027-03-31', 1, '2027-04-30'],
    ['2027-08-31', 1, '2027-09-30'],
    ['2027-11-30', 3, '2028-02-29'],
    ['2027-12-31', 2, '2028-02-29'],
    ['2027-10-15', 3, '2028-01-15'],   // across a year
    ['2027-01-31', 12, '2028-01-31'],
    ['2027-05-31', 25, '2029-06-30'],
    ['2028-02-29', 12, '2029-02-28'],
  ])('%s + %i month(s) is %s', (date, count, want) => {
    expect(addInterval(date, 'month', count)).toBe(want);
  });

  it('counts from the date it is given, so the day of the month stays where it was clamped', () => {
    // 31 Jan → 28 Feb → 28 Mar: each step is from the previous due date
    expect(addInterval(addInterval('2027-01-31', 'month', 1), 'month', 1)).toBe('2027-03-28');
  });

  it.each([
    ['not a date', 'day', 1],
    ['2027-02-30', 'day', 1],
    ['2027-01-01', 'year', 1],
    ['2027-01-01', 'day', 0],
    ['2027-01-01', 'day', -1],
    ['2027-01-01', 'day', 1.5],
  ])('refuses %s + %s × %s', (date, unit, count) => {
    expect(() => addInterval(date, unit, count)).toThrow();
  });
});

describe('nextDueAfter (the task was done)', () => {
  it('moves one interval on from the due date when done on time or early', () => {
    expect(nextDueAfter('2027-01-08', 'week', 1, '2027-01-08')).toBe('2027-01-15');
    expect(nextDueAfter('2027-01-08', 'week', 1, '2027-01-02')).toBe('2027-01-15');   // made early (lead days), done early
    expect(nextDueAfter('2027-01-31', 'month', 1, '2027-01-31')).toBe('2027-02-28');
  });

  it('counts from the due date, not the day it was done', () => {
    // A monthly chore due on the 1st but done on the 20th is next due on the 1st
    expect(nextDueAfter('2027-01-01', 'month', 1, '2027-01-20')).toBe('2027-02-01');
    expect(nextDueAfter('2027-01-01', 'day', 60, '2027-02-10')).toBe('2027-03-02');
  });

  it('skips due dates that have already gone by, keeping to the schedule', () => {
    expect(nextDueAfter('2027-01-01', 'day', 1, '2027-01-05')).toBe('2027-01-06');
    expect(nextDueAfter('2027-01-01', 'week', 2, '2027-02-01')).toBe('2027-02-12');
    expect(nextDueAfter('2027-01-31', 'month', 1, '2027-04-15')).toBe('2027-04-28');
  });

  it('refuses a bad today', () => {
    expect(() => nextDueAfter('2027-01-01', 'day', 1, 'soon')).toThrow();
  });
});

describe('routineSchedule (WORKSPACE_ROUTINE_SCHEDULE)', () => {
  it('runs at the default time when unset or empty', () => {
    expect(routineSchedule(undefined)).toEqual({ enabled: true, time: DEFAULT_ROUTINES_TIME, cron: '5 0 * * *', source: 'default' });
    expect(routineSchedule('  ')).toMatchObject({ enabled: true, time: '00:05', source: 'default' });
  });

  it('reads a once-a-day cron in UK time', () => {
    expect(routineSchedule('30 6 * * *')).toEqual({ enabled: true, time: '06:30', cron: '30 6 * * *', source: 'env' });
    expect(routineSchedule(' 0 0 * * * ')).toMatchObject({ time: '00:00', cron: '0 0 * * *' });
  });

  it('switches the daily job off for "off"', () => {
    expect(routineSchedule('off')).toMatchObject({ enabled: false, source: 'off' });
    expect(routineSchedule('OFF')).toMatchObject({ enabled: false });
  });

  it.each(['*/5 * * * *', '0 6 * * 1', '60 6 * * *', '0 24 * * *', 'daily', '0 6'])(
    'falls back to the default time for %j, and says it was invalid', (raw) => {
      expect(routineSchedule(raw)).toMatchObject({ enabled: true, time: DEFAULT_ROUTINES_TIME, source: 'invalid' });
    });
});
