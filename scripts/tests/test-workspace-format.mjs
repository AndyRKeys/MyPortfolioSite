// Text and grouping used by the Workspace pages (#548).
// Usage: node --test scripts/tests/test-workspace-format.mjs   (Node 22 or later)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { dueText, groupTasks, parseTags, extractLinks, countText, formatDay } from '../../resources/js/admin/workspace/task-format.js';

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
