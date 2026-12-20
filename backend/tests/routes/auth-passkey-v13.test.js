/**
 * Passkey routes against the @simplewebauthn/server v13 API (#556).
 *
 * The library is mocked with v13-shaped results, so these tests pin down
 * two contracts:
 *   - registration reads registrationInfo.credential.{id,publicKey,counter}
 *     and stores them in the same base64url format as before (existing
 *     passkeys keep working);
 *   - login passes `credential: { id, publicKey, counter, transports }`,
 *     not v7's `authenticator: { credentialID, credentialPublicKey, … }`.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import request from 'supertest';
import jwt from 'jsonwebtoken';

const { mockQuery, swa } = vi.hoisted(() => ({
  mockQuery: vi.fn(),
  swa: {
    generateRegistrationOptions:   vi.fn(),
    verifyRegistrationResponse:    vi.fn(),
    generateAuthenticationOptions: vi.fn(),
    verifyAuthenticationResponse:  vi.fn(),
  },
}));

vi.mock('../../db/pool.js', () => ({ pool: { query: mockQuery } }));
vi.mock('@simplewebauthn/server', () => swa);
vi.mock('nodemailer', () => ({
  default: { createTransport: vi.fn(() => ({ sendMail: vi.fn() })) },
}));

process.env.JWT_SECRET = 'test-secret-test-secret-test-secret-32';

const { createApp } = await import('../../app.js');
const app = createApp();

const USER_ID   = '11111111-1111-1111-1111-111111111111';
const CRED_ID   = 'AQIDBAUGBwgJCgsMDQ4PEA';                 // base64url string, as v13 returns it
const PUB_BYTES = new Uint8Array([0xa5, 0x01, 0x02, 0x03, 0x26]);
const PUB_B64U  = Buffer.from(PUB_BYTES).toString('base64url');

function authHeader() {
  return `Bearer ${jwt.sign({ id: USER_ID, email: 'a@example.com', username: 'a' }, process.env.JWT_SECRET)}`;
}

/** Route pool.query by SQL text so call order doesn't matter. */
function routeQueries(map) {
  mockQuery.mockImplementation(async (sql) => {
    for (const [needle, result] of map) {
      if (sql.includes(needle)) return typeof result === 'function' ? result() : result;
    }
    return { rows: [] };
  });
}

beforeEach(() => {
  mockQuery.mockReset();
  Object.values(swa).forEach(fn => fn.mockReset());
});

// ── Registration ──────────────────────────────────────────────────────────────

describe('POST /auth/passkey/register/finish — v13 registrationInfo.credential (#556)', () => {
  it('stores credential.id as-is and publicKey base64url-encoded', async () => {
    routeQueries([
      ['FROM webauthn_challenges', { rows: [{ challenge: 'chal' }] }],
    ]);
    swa.verifyRegistrationResponse.mockResolvedValue({
      verified: true,
      registrationInfo: {
        credential: { id: CRED_ID, publicKey: PUB_BYTES, counter: 0, transports: ['internal', 'hybrid'] },
        credentialDeviceType: 'multiDevice',
        credentialBackedUp:   true,
      },
    });

    const res = await request(app)
      .post('/auth/passkey/register/finish')
      .set('Authorization', authHeader())
      .send({ response: { id: CRED_ID, response: {} }, session_key: 'sk', passkey_name: 'Pixel' });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ verified: true });

    const insert = mockQuery.mock.calls.find(([sql]) => sql.includes('INSERT INTO passkeys'));
    expect(insert).toBeDefined();
    const [, params] = insert;
    expect(params[0]).toBe(USER_ID);
    expect(params[1]).toBe(CRED_ID);
    expect(params[2]).toBe(PUB_B64U);
    expect(params[3]).toBe(0);
    expect(params[4]).toBe('multiDevice');
    expect(params[5]).toBe(true);
    expect(params[6]).toEqual(['internal', 'hybrid']);
    expect(params[7]).toBe('Pixel');
  });

  it('returns 400 and stores nothing when verification fails', async () => {
    routeQueries([['FROM webauthn_challenges', { rows: [{ challenge: 'chal' }] }]]);
    swa.verifyRegistrationResponse.mockResolvedValue({ verified: false });

    const res = await request(app)
      .post('/auth/passkey/register/finish')
      .set('Authorization', authHeader())
      .send({ response: { id: CRED_ID, response: {} }, session_key: 'sk' });

    expect(res.status).toBe(400);
    expect(mockQuery.mock.calls.some(([sql]) => sql.includes('INSERT INTO passkeys'))).toBe(false);
  });
});

// ── Authentication ────────────────────────────────────────────────────────────

describe('POST /auth/passkey/login/finish — v13 credential argument (#556)', () => {
  const storedPasskey = {
    credential_id: CRED_ID,
    public_key:    PUB_B64U,
    counter:       '7',              // BIGINT comes back from pg as a string
    transports:    ['internal'],
    user_id:       USER_ID,
    email:         'a@example.com',
    username:      'a',
  };

  it('passes `credential` (not v7 `authenticator`) and saves the new counter', async () => {
    routeQueries([
      ['FROM webauthn_challenges', { rows: [{ challenge: 'chal' }] }],
      ['FROM passkeys p JOIN users', { rows: [storedPasskey] }],
    ]);
    swa.verifyAuthenticationResponse.mockResolvedValue({
      verified: true,
      authenticationInfo: { credentialID: CRED_ID, newCounter: 8 },
    });

    const res = await request(app)
      .post('/auth/passkey/login/finish')
      .send({ response: { id: CRED_ID, response: {} }, session_key: 'sk' });

    expect(res.status).toBe(200);
    expect(res.body.token).toEqual(expect.any(String));

    const [opts] = swa.verifyAuthenticationResponse.mock.calls[0];
    expect(opts).not.toHaveProperty('authenticator');
    expect(opts.credential.id).toBe(CRED_ID);
    expect(opts.credential.publicKey).toBeInstanceOf(Uint8Array);
    expect(Array.from(opts.credential.publicKey)).toEqual(Array.from(PUB_BYTES));
    expect(opts.credential.counter).toBe(7);
    expect(opts.credential.transports).toEqual(['internal']);

    const update = mockQuery.mock.calls.find(([sql]) => sql.includes('UPDATE passkeys SET counter'));
    expect(update[1]).toEqual([8, CRED_ID]);
  });

  it('returns 401 and keeps the counter when verification fails', async () => {
    routeQueries([
      ['FROM webauthn_challenges', { rows: [{ challenge: 'chal' }] }],
      ['FROM passkeys p JOIN users', { rows: [storedPasskey] }],
    ]);
    swa.verifyAuthenticationResponse.mockResolvedValue({ verified: false });

    const res = await request(app)
      .post('/auth/passkey/login/finish')
      .send({ response: { id: CRED_ID, response: {} }, session_key: 'sk' });

    expect(res.status).toBe(401);
    expect(mockQuery.mock.calls.some(([sql]) => sql.includes('UPDATE passkeys SET counter'))).toBe(false);
  });
});
