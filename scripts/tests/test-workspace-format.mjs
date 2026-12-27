// Text and grouping used by the Workspace pages (#548, #552).
// Usage: node --test scripts/tests/test-workspace-format.mjs   (Node 22 or later)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { dueText, dayText, groupTasks, parseTags, extractLinks, countText, formatDay, reminderText } from '../../resources/js/admin/workspace/task-format.js';
import { intervalText, nextDueText, leadText, routineCountText, routineReminderText } from '../../resources/js/admin/workspace/routine-format.js';

test('dueText says when a task is due', () => {
  assert.equal(dueText({ due_state: 'overdue', days_overdue: 1 }), '1 day overdue');
  assert.equal(dueText({ due_state: 'overdue', days_overdue: 2 }), '2 days overdue');
  assert.equal(dueText({ due_state: 'today' }), 'Due today');
  assert.equal(dueText({ due_state: 'later', due_date: '2027-01-08' }), 'Fri 8 Jan 2027');
  assert.equal(dueText({ due_state: 'none', due_date: null }), '');
});

test('formatDay uses the UK date', () => {
  assert.equal(formatDay('2026-07-01T23:30:00Z'), '2 Jul 2026');
});

test('groupTasks orders the groups and leaves out empty ones', () => {
  const tasks = [
    { id: 1, due_state: 'none', done: true }, { id: 2, due_state: 'none', done: false },
    { id: 3, due_state: 'later', done: false }, { id: 4, due_state: 'overdue', done: false },
    { id: 5, due_state: 'today', done: false }, { id: 6, due_state: 'overdue', done: false },
  ];
  assert.deepEqual(groupTasks(tasks).map((g) => [g.heading, g.tasks.map((t) => t.id)]),
    [['Overdue', [4, 6]], ['Today', [5]], ['Later', [3]], ['No date', [2]], ['Done', [1]]]);
  assert.deepEqual(groupTasks([tasks[4]]).map((g) => g.key), ['today']);
  assert.deepEqual(groupTasks([]), []);
});

test('parseTags tidies what was typed', () => {
  assert.deepEqual(parseTags('Server, server ,, '), ['Server']);
  assert.deepEqual(parseTags('home lab, site'), ['home lab', 'site']);
  assert.deepEqual(parseTags(''), []);
});

test('extractLinks finds only web links', () => {
  assert.deepEqual(extractLinks('see https://a.test/x. and javascript:alert(1)'), ['https://a.test/x']);
  assert.deepEqual(extractLinks('(http://a.test/b?c=1&d=2), https://a.test/x https://a.test/x'), ['http://a.test/b?c=1&d=2', 'https://a.test/x']);
  assert.deepEqual(extractLinks('https://'), []);
  assert.deepEqual(extractLinks(null), []);
});

test('countText describes the open tasks', () => {
  assert.equal(countText({ open: 5, overdue: 1 }), '5 open tasks, 1 overdue');
  assert.equal(countText({ open: 1, overdue: 0 }), '1 open task');
  assert.equal(countText({ open: 0, overdue: 0 }), 'No open tasks');
});

// ── Snippets and bookmarks (#551)
const { safeHttpUrl, linkHost, groupByTag, languagesOf, byLanguage } = await import('../../resources/js/admin/workspace/item-format.js');

test('safeHttpUrl keeps http and https links and refuses everything else', () => {
  assert.equal(safeHttpUrl('https://example.com/a?b=1#c'), 'https://example.com/a?b=1#c');
  assert.equal(safeHttpUrl('HTTP://192.168.1.1:8080/'), 'http://192.168.1.1:8080/');
  for (const bad of ['javascript:alert(1)', ' JavaScript:alert(1)', 'java\tscript:alert(1)', 'data:text/html,x',
    'vbscript:x', 'file:///etc/passwd', 'ftp://example.com', '//example.com', '/admin/', 'example.com', '', null, undefined, 42]) {
    assert.equal(safeHttpUrl(bad), null, String(bad));
  }
});

test('linkHost shows where a link goes', () => {
  assert.equal(linkHost('https://www.example.com/a/b'), 'www.example.com');
  assert.equal(linkHost('http://192.168.1.1:8080/'), '192.168.1.1:8080');
  assert.equal(linkHost('javascript:alert(1)'), '');
});

test('groupByTag lists an item under each of its tags, by tag name, untagged last', () => {
  const items = [
    { id: 1, tags: [{ id: 'b', name: 'site' }, { id: 'a', name: 'Server' }] },
    { id: 2, tags: [] },
    { id: 3, tags: [{ id: 'b', name: 'site' }] },
  ];
  assert.deepEqual(groupByTag(items).map((g) => [g.heading, g.items.map((i) => i.id)]),
    [['Server', [1]], ['site', [1, 3]], ['No tag', [2]]]);
  assert.deepEqual(groupByTag([]), []);
});

test('languagesOf lists each language once, sorted; byLanguage filters', () => {
  const items = [{ language: 'sql' }, { language: null }, { language: 'bash' }, { language: 'sql' }];
  assert.deepEqual(languagesOf(items), ['bash', 'sql']);
  assert.equal(byLanguage(items, 'sql').length, 2);
  assert.equal(byLanguage(items, '').length, 4);
});

// ── Routines (#552)

test('intervalText says how often a routine comes round', () => {
  assert.equal(intervalText({ interval_unit: 'day', interval_count: 1 }), 'Every day');
  assert.equal(intervalText({ interval_unit: 'week', interval_count: 2 }), 'Every 2 weeks');
  assert.equal(intervalText({ interval_unit: 'month', interval_count: 3 }), 'Every 3 months');
  assert.equal(intervalText({ interval_unit: 'day', interval_count: 60 }), 'Every 60 days');
});

test('nextDueText and dayText give the weekday and UK date', () => {
  assert.equal(dayText('2027-01-08'), 'Fri 8 Jan 2027');
  assert.equal(nextDueText({ next_due: '2027-02-28' }), 'Next due Sun 28 Feb 2027');
});

test('leadText is empty without lead days', () => {
  assert.equal(leadText({ lead_days: 0 }), '');
  assert.equal(leadText({ lead_days: 1 }), 'Task made 1 day early');
  assert.equal(leadText({ lead_days: 7 }), 'Task made 7 days early');
});

test('routineCountText counts routines for the Workspace page', () => {
  assert.equal(routineCountText({ active: 0, paused: 0 }), 'No routines yet');
  assert.equal(routineCountText({ active: 1, paused: 0 }), '1 routine');
  assert.equal(routineCountText({ active: 2, paused: 1 }), '3 routines, 1 paused');
});

test('reminderText shows a reminder only when the task has a date to send it on (#549)', () => {
    assert.equal(reminderText({ reminder_time: '09:15', due_date: '2027-01-08' }), 'Reminder 09:15');
    assert.equal(reminderText({ reminder_time: '09:15', due_date: null }), '');
    assert.equal(reminderText({ reminder_time: null, due_date: '2027-01-08' }), '');
});

test('routineReminderText (#549)', () => {
    assert.equal(routineReminderText({ reminder_time: '07:00' }), 'Reminder 07:00');
    assert.equal(routineReminderText({ reminder_time: null }), '');
});
