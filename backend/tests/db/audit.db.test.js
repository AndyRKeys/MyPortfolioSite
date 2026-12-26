/**
 * Audit rows on real PostgreSQL (#683).
 *
 * audit_log.user_id is a UUID referencing users(id). The admin browser test
 * used to sign { userId: 'e2e-test' }, so every audited action it took failed
 * to insert (invalid input syntax for type uuid) and logged a warning. Now a
 * non-UUID id is stored as NULL with the id kept as detail.actor.
 */
import { describe, it, expect, beforeEach, afterAll } from 'vitest';
import request from 'supertest';
import jwt from 'jsonwebtoken';
import { createApp } from '../../app.js';
import { pool, resetWorkspace } from './helpers.js';
import { logAudit } from '../../utils/audit.js';

const app = createApp();
const as = (claims) => {
  const token = jwt.sign(claims, process.env.JWT_SECRET, { expiresIn: '5m' });
  return (method, path) => request(app)[method](path).set('Authorization', `Bearer ${token}`);
};

const rows = async () => (await pool.query(
  `SELECT al.user_id, al.action, al.detail, u.username
     FROM audit_log al LEFT JOIN users u ON u.id = al.user_id
    ORDER BY al.created_at, al.action`)).rows;

beforeEach(async () => {
  await resetWorkspace();
  await pool.query("DELETE FROM users WHERE email = 'audit-db-test@example.test'");
});
afterAll(() => pool.end());

describe('audit rows from tokens without a UUID user id', () => {
  it('the old admin browser test token ({ userId: "e2e-test" }) now writes its row', async () => {
    const api = as({ userId: 'e2e-test' });
    const res = await api('post', '/workspace/tasks').send({ title: '[E2E] audit' });
    expect(res.status).toBe(201);
    expect(await rows()).toEqual([
      { user_id: null, action: 'workspace.task.create', detail: { actor: 'e2e-test', title: '[E2E] audit' }, username: null },
    ]);
  });

  it('the admin browser test token ({ sub: "admin-e2e" }) writes its row with that actor', async () => {
    const api = as({ sub: 'admin-e2e' });
    const created = (await api('post', '/workspace/tasks').send({ title: '[E2E] audit' })).body;
    await api('delete', `/workspace/tasks/${created.id}`);
    const got = await rows();
    expect(got.map((r) => [r.action, r.user_id, r.detail.actor])).toEqual([
      ['workspace.task.create', null, 'admin-e2e'],
      ['workspace.task.delete', null, 'admin-e2e'],
    ]);
  });

  it('GET /audit returns those rows with the actor for the Activity page', async () => {
    const api = as({ sub: 'admin-e2e' });
    await api('post', '/workspace/tasks').send({ title: '[E2E] audit' });
    const res = await api('get', '/audit?limit=5');
    expect(res.status).toBe(200);
    expect(res.body).toHaveLength(1);
    expect(res.body[0]).toMatchObject({ action: 'workspace.task.create', username: null, detail: { actor: 'admin-e2e', title: '[E2E] audit' } });
  });
});

describe('audit rows from real users', () => {
  it('a UUID user id that matches a user is stored and joins to the username', async () => {
    const { rows: [user] } = await pool.query(
      "INSERT INTO users (email, username) VALUES ('audit-db-test@example.test', 'audit-db-test') RETURNING id");
    await logAudit({ user: { userId: user.id }, headers: {}, socket: {} }, 'post.create', 'post', 'p1', { title: 'Mine' });
    expect(await rows()).toEqual([
      { user_id: user.id, action: 'post.create', detail: { title: 'Mine' }, username: 'audit-db-test' },
    ]);
  });

  it('a non-UUID id passed by a login route is kept as the actor, not lost', async () => {
    await logAudit({ headers: {}, socket: {} }, 'auth.login', 'user', '42', { method: 'passkey' }, { userId: 42 });
    expect(await rows()).toEqual([
      { user_id: null, action: 'auth.login', detail: { actor: '42', method: 'passkey' }, username: null },
    ]);
  });
});
