/**
 * logAudit (#154, #683): which user id and actor reach the INSERT.
 *
 * audit_log.user_id is a UUID that must match a user. A token whose user id
 * isn't a UUID (the admin browser test used to sign { userId: 'e2e-test' })
 * must still give a row: user_id NULL, the id kept as detail.actor, and a
 * debug line, never a failed insert and a warning. Real PostgreSQL: see
 * tests/db/audit.db.test.js.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const mockQuery = vi.hoisted(() => vi.fn());
vi.mock('../../db/pool.js', () => ({ pool: { query: mockQuery } }));
const log = vi.hoisted(() => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }));
vi.mock('../../utils/logger.js', () => ({ logger: log }));

const { logAudit } = await import('../../utils/audit.js');

const USER_UUID = '3f2b8c1e-9a4d-4e6f-8b7a-1c2d3e4f5a6b';
const reqFor = (user) => ({ user, headers: {}, socket: { remoteAddress: '10.0.0.9' } });

// The values logAudit sent to the INSERT
function inserted() {
  expect(mockQuery).toHaveBeenCalledTimes(1);
  const [userId, action, entityType, entityId, detail, ip] = mockQuery.mock.calls[0][1];
  return { userId, action, entityType, entityId, detail: detail === null ? null : JSON.parse(detail), ip };
}

beforeEach(() => {
  mockQuery.mockReset().mockResolvedValue({ rowCount: 1 });
  Object.values(log).forEach((f) => f.mockReset());
});

describe('logAudit user id and actor', () => {
  it('stores a UUID user id as user_id, with no actor', async () => {
    await logAudit(reqFor({ userId: USER_UUID }), 'post.create', 'post', 7, { title: 'Hi' });
    expect(inserted()).toEqual({
      userId: USER_UUID, action: 'post.create', entityType: 'post', entityId: '7', detail: { title: 'Hi' }, ip: '10.0.0.9',
    });
    expect(log.debug).not.toHaveBeenCalled();
  });

  it('accepts an upper-case UUID', async () => {
    await logAudit(reqFor({ userId: USER_UUID.toUpperCase() }), 'post.create');
    expect(inserted().userId).toBe(USER_UUID.toUpperCase());
  });

  it('stores NULL for a non-UUID user id and keeps it as detail.actor', async () => {
    await logAudit(reqFor({ userId: 'e2e-test' }), 'workspace.task.create', 'task', 'abc', { title: '[E2E] task' });
    const row = inserted();
    expect(row.userId).toBeNull();
    expect(row.detail).toEqual({ actor: 'e2e-test', title: '[E2E] task' });
  });

  it('logs the non-UUID user id at debug, and no warning', async () => {
    await logAudit(reqFor({ userId: 'e2e-test' }), 'post.delete', 'post', 3);
    expect(log.debug).toHaveBeenCalledTimes(1);
    const [fields, msg] = log.debug.mock.calls[0];
    expect(msg).toMatch(/^\[audit\] user id is not a UUID — stored as detail\.actor/);
    expect(fields).toMatchObject({ action: 'post.delete', actor: 'e2e-test' });
    expect(log.warn).not.toHaveBeenCalled();
  });

  it('records a non-UUID id passed in opts (login routes) the same way', async () => {
    await logAudit(reqFor(undefined), 'auth.login', 'user', 42, { method: 'passkey' }, { userId: 42 });
    const row = inserted();
    expect(row.userId).toBeNull();
    expect(row.detail).toEqual({ actor: '42', method: 'passkey' });
  });

  it('records sub as the actor when there is no user id (service and test tokens)', async () => {
    await logAudit(reqFor({ sub: 'admin-e2e' }), 'post.create', 'post', 1, { title: 'x' });
    const row = inserted();
    expect(row.userId).toBeNull();
    expect(row.detail).toEqual({ actor: 'admin-e2e', title: 'x' });
    expect(log.debug).not.toHaveBeenCalled();
  });

  it('prefers sub over a non-UUID user id as the actor', async () => {
    await logAudit(reqFor({ sub: 'admin-e2e', userId: 'e2e-test' }), 'post.create');
    const row = inserted();
    expect(row.userId).toBeNull();
    expect(row.detail).toEqual({ actor: 'admin-e2e' });
  });

  it('writes no actor and NULL user_id when there is no user at all', async () => {
    await logAudit(reqFor(undefined), 'auth.login_failed', null, null, null);
    expect(inserted()).toMatchObject({ userId: null, detail: null });
  });

  it('still warns, without throwing, when the insert itself fails', async () => {
    mockQuery.mockRejectedValueOnce(new Error('connection refused'));
    await expect(logAudit(reqFor({ userId: USER_UUID }), 'post.create')).resolves.toBeNull(); // no id (#684)
    expect(log.warn).toHaveBeenCalledWith(expect.objectContaining({ action: 'post.create' }), '[audit] Failed to write audit log row');
  });
});
