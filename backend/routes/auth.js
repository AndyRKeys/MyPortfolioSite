import { Router } from 'express';
import { v4 as uuidv4 } from 'uuid';
import jwt from 'jsonwebtoken';
import {
  generateRegistrationOptions,
  verifyRegistrationResponse,
  generateAuthenticationOptions,
  verifyAuthenticationResponse,
} from '@simplewebauthn/server';
import { pool } from '../db/pool.js';
import { authenticate } from '../middleware/authenticate.js';
import { resolveUser } from '../middleware/resolveUser.js';
import { rateLimit } from 'express-rate-limit';
import { rateLimiterOptions } from '../middleware/rateLimiter.js';
import { exemptIfServiceAccount } from '../utils/serviceKey.js';
import { sendMagicLink } from '../utils/email.js';
import { logger }   from '../utils/logger.js';
import { logAudit } from '../utils/audit.js';
import { notifyAuthFailure, notifyLogin, maskEmail, shortUserAgent } from '../utils/securityAlerts.js';
import {
  validate,
  EmailSendSchema,
  EmailVerifySchema,
  PasskeyRegisterFinishSchema,
  PasskeyLoginFinishSchema,
} from '../middleware/validate.js';
import {
  EMAIL_RATE_WINDOW_MS,   EMAIL_RATE_LIMIT,
  EMAIL_VERIFY_RATE_WINDOW_MS, EMAIL_VERIFY_RATE_LIMIT,
  PASSKEY_RATE_WINDOW_MS, PASSKEY_RATE_LIMIT,
  ACCOUNT_RATE_WINDOW_MS, ACCOUNT_RATE_LIMIT,
  WEBAUTHN_CHALLENGE_TTL, MAGIC_LINK_TTL,
} from '../utils/constants.js';

const router = Router();

// validateEnv.js requires WEBAUTHN_RP_ID, WEBAUTHN_ORIGIN, and WEBAUTHN_RP_NAME
// at startup — no fallback defaults here (#433).
const RP_NAME    = process.env.WEBAUTHN_RP_NAME;
const RP_ID      = process.env.WEBAUTHN_RP_ID;
const ORIGIN     = process.env.WEBAUTHN_ORIGIN;
const JWT_EXPIRY = process.env.JWT_EXPIRY || '1h';

// Rate limiters for sensitive auth endpoints (per IP)
// Requesting a magic link (sends mail) — kept tight.
const emailRateLimit = rateLimit(rateLimiterOptions({
  windowMs: EMAIL_RATE_WINDOW_MS,
  limit:    EMAIL_RATE_LIMIT,
  keyType:  'email',
  skip:     exemptIfServiceAccount,
  message:  'Too many login attempts. Please try again later.',
}));

// Using a magic link — its own budget, so clicks and deploy/regression probes
// of /email/verify can't lock the admin out of requesting a link (#581).
const emailVerifyRateLimit = rateLimit(rateLimiterOptions({
  windowMs: EMAIL_VERIFY_RATE_WINDOW_MS,
  limit:    EMAIL_VERIFY_RATE_LIMIT,
  keyType:  'email-verify',
  skip:     exemptIfServiceAccount,
  message:  'Too many login attempts. Please try again later.',
}));

const passkeyRateLimit = rateLimit(rateLimiterOptions({
  windowMs: PASSKEY_RATE_WINDOW_MS,
  limit:    PASSKEY_RATE_LIMIT,
  keyType:  'passkey',
  skip:     exemptIfServiceAccount,
  message:  'Too many authentication attempts. Please try again later.',
}));

// Account-management surface (/setup/status, /me, /passkeys, /passkeys/:id).
// Owner is exempt via exemptIfTrusted (which verifies the JWT inline); cap
// stops anonymous scrapers polling /setup/status and blocks JWT-fuzz on
// protected endpoints. Separate keyType from passkey/email (#445).
// The limiter precedes resolveUser in each route so CodeQL's
// js/missing-rate-limiting detector sees it before any authorization step.
const accountRateLimit = rateLimit(rateLimiterOptions({
  windowMs: ACCOUNT_RATE_WINDOW_MS,
  limit:    ACCOUNT_RATE_LIMIT,
  keyType:  'account',
}));

function signJWT(user) {
  return jwt.sign(
    { id: user.id, email: user.email, username: user.username },
    process.env.JWT_SECRET,
    { expiresIn: JWT_EXPIRY }
  );
}

// ── Setup ─────────────────────────────────────────────────────────────────────

router.get('/setup/status', accountRateLimit, resolveUser, async (req, res, next) => {
  try {
    const result = await pool.query('SELECT COUNT(*) FROM users');
    res.json({ has_users: parseInt(result.rows[0].count) > 0 });
  } catch (err) {
    logger.error({ err }, '[auth] setup/status DB error');
    next(err);
  }
});

// Bootstrap via magic link (#282). POST /auth/setup is retired — account creation
// now happens automatically on first magic-link send. The setup page redirects
// to /login/ and this endpoint returns 410 Gone so any direct POSTs fail clearly.
router.post('/setup', (req, res) => {
  logger.info('[auth/setup] Deprecated endpoint called — returning 410');
  res.status(410).json({
    error: 'Setup endpoint retired. Visit /login/ to sign in with a magic link.',
  });
});

// ── Current user ──────────────────────────────────────────────────────────────

router.get('/me', accountRateLimit, resolveUser, authenticate, async (req, res, next) => {
  try {
    const result = await pool.query(
      'SELECT id, email, username, created_at FROM users WHERE id = $1',
      [req.user.id]
    );
    if (!result.rows.length) return res.status(404).json({ error: 'User not found' });
    res.json(result.rows[0]);
  } catch (err) {
    logger.error({ err }, '[auth] /me DB error');
    next(err);
  }
});

// ── Passkey registration ───────────────────────────────────────────────────────

router.post('/passkey/register/start', passkeyRateLimit, authenticate, async (req, res, next) => {
  try {
    const userId = req.user.id;

    const userResult = await pool.query('SELECT * FROM users WHERE id = $1', [userId]);
    if (!userResult.rows.length) return res.status(404).json({ error: 'User not found' });
    const user = userResult.rows[0];

    const existingPasskeys = await pool.query(
      'SELECT credential_id, transports FROM passkeys WHERE user_id = $1',
      [userId]
    );

    const options = await generateRegistrationOptions({
      rpName:    RP_NAME,
      rpID:      RP_ID,
      userID:    Buffer.from(userId),
      userName:  user.email,
      userDisplayName: user.username,
      attestationType: 'none',
      excludeCredentials: existingPasskeys.rows.map(pk => ({
        id:         pk.credential_id,
        type:       'public-key',
        transports: pk.transports,
      })),
      authenticatorSelection: {
        residentKey:      'preferred',
        userVerification: 'preferred',
      },
    });

    const sessionKey = uuidv4();
    await pool.query(
      `INSERT INTO webauthn_challenges (session_key, challenge, user_id, expires_at)
       VALUES ($1, $2, $3, NOW() + $4::interval)`,
      [sessionKey, options.challenge, userId, WEBAUTHN_CHALLENGE_TTL]
    );

    res.json({ options, session_key: sessionKey });
  } catch (err) {
    logger.error({ err }, '[auth] passkey register start failed');
    next(err);
  }
});

router.post('/passkey/register/finish', passkeyRateLimit, authenticate, validate(PasskeyRegisterFinishSchema), async (req, res, next) => {
  try {
    const { response, session_key: sessionKey, passkey_name: passkeyName } = req.body;

    const challengeRow = await pool.query(
      `SELECT * FROM webauthn_challenges
       WHERE session_key = $1 AND user_id = $2 AND expires_at > NOW()`,
      [sessionKey, req.user.id]
    );
    if (!challengeRow.rows.length) {
      return res.status(400).json({ error: 'Invalid or expired challenge' });
    }
    await pool.query('DELETE FROM webauthn_challenges WHERE session_key = $1', [sessionKey]);

    const verification = await verifyRegistrationResponse({
      response,
      expectedChallenge: challengeRow.rows[0].challenge,
      expectedOrigin:    ORIGIN,
      expectedRPID:      RP_ID,
    });

    if (!verification.verified || !verification.registrationInfo) {
      return res.status(400).json({ error: 'Verification failed' });
    }

    // @simplewebauthn/server v13 (#556): credential data lives under
    // registrationInfo.credential. credential.id is already a base64url
    // string — the same encoding we always stored — and publicKey is a
    // Uint8Array that we store base64url-encoded, exactly as before.
    const { credential, credentialDeviceType, credentialBackedUp } = verification.registrationInfo;
    logger.info({ userId: req.user.id, deviceType: credentialDeviceType, backedUp: credentialBackedUp },
      '[auth] passkey registered');

    await pool.query(
      `INSERT INTO passkeys (user_id, credential_id, public_key, counter, device_type, backed_up, transports, name)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [
        req.user.id,
        credential.id,
        Buffer.from(credential.publicKey).toString('base64url'),
        credential.counter,
        credentialDeviceType,
        credentialBackedUp,
        credential.transports ?? response.response?.transports ?? [],
        passkeyName || 'My passkey',
      ]
    );

    res.json({ verified: true });
  } catch (err) {
    logger.error({ err }, '[auth] passkey register finish failed');
    next(err);
  }
});

// ── Passkey authentication ────────────────────────────────────────────────────

router.post('/passkey/login/start', passkeyRateLimit, async (req, res, next) => {
  try {
    const { email } = req.body;
    let allowCredentials = [];

    if (email) {
      const userResult = await pool.query('SELECT id FROM users WHERE email = $1', [
        email.toLowerCase().trim(),
      ]);
      if (userResult.rows.length) {
        const passkeys = await pool.query(
          'SELECT credential_id, transports FROM passkeys WHERE user_id = $1',
          [userResult.rows[0].id]
        );
        allowCredentials = passkeys.rows.map(pk => ({
          id:         pk.credential_id,
          type:       'public-key',
          transports: pk.transports,
        }));
      }
    }

    const options = await generateAuthenticationOptions({
      rpID: RP_ID,
      allowCredentials,
      userVerification: 'preferred',
    });

    const sessionKey = uuidv4();
    await pool.query(
      `INSERT INTO webauthn_challenges (session_key, challenge, expires_at)
       VALUES ($1, $2, NOW() + $3::interval)`,
      [sessionKey, options.challenge, WEBAUTHN_CHALLENGE_TTL]
    );

    res.json({ options, session_key: sessionKey });
  } catch (err) {
    logger.error({ err }, '[auth] passkey login start failed');
    next(err);
  }
});

router.post('/passkey/login/finish', passkeyRateLimit, validate(PasskeyLoginFinishSchema), async (req, res, next) => {
  try {
    const { response, session_key: sessionKey } = req.body;

    const challengeRow = await pool.query(
      'SELECT * FROM webauthn_challenges WHERE session_key = $1 AND expires_at > NOW()',
      [sessionKey]
    );
    if (!challengeRow.rows.length) {
      await logAudit(req, 'auth.login_failed', null, null, { method: 'passkey', reason: 'invalid_challenge' });
      notifyAuthFailure(req, { event: 'auth.login_failed', method: 'passkey', reason: 'invalid_challenge' });
      return res.status(400).json({ error: 'Invalid or expired challenge' });
    }
    await pool.query('DELETE FROM webauthn_challenges WHERE session_key = $1', [sessionKey]);

    const credentialId = Buffer.from(response.id, 'base64url').toString('base64url');

    const passkeyRow = await pool.query(
      `SELECT p.*, u.id AS user_id, u.email, u.username
       FROM passkeys p JOIN users u ON p.user_id = u.id
       WHERE p.credential_id = $1`,
      [credentialId]
    );
    if (!passkeyRow.rows.length) {
      await logAudit(req, 'auth.login_failed', null, null, { method: 'passkey', reason: 'unknown_credential' });
      notifyAuthFailure(req, { event: 'auth.login_failed', method: 'passkey', reason: 'unknown_credential' });
      return res.status(400).json({ error: 'Unknown credential' });
    }

    const passkey = passkeyRow.rows[0];

    const verification = await verifyAuthenticationResponse({
      response,
      expectedChallenge:  challengeRow.rows[0].challenge,
      expectedOrigin:     ORIGIN,
      expectedRPID:       RP_ID,
      // v13 (#556): `credential` replaces v7's `authenticator`; id is the
      // stored base64url string, publicKey the decoded bytes.
      credential: {
        id:         passkey.credential_id,
        publicKey:  new Uint8Array(Buffer.from(passkey.public_key, 'base64url')),
        counter:    Number(passkey.counter),
        transports: passkey.transports ?? undefined,
      },
    });

    if (!verification.verified) {
      await logAudit(req, 'auth.login_failed', null, null, { method: 'passkey', reason: 'verification_failed' });
      notifyAuthFailure(req, { event: 'auth.login_failed', method: 'passkey', reason: 'verification_failed' });
      return res.status(401).json({ error: 'Authentication failed' });
    }

    await pool.query('UPDATE passkeys SET counter = $1 WHERE credential_id = $2', [
      verification.authenticationInfo.newCounter,
      passkey.credential_id,
    ]);

    const token = signJWT({ id: passkey.user_id, email: passkey.email, username: passkey.username });
    // browser: for the login alert's "seen before" check (#684)
    const auditId = await logAudit(req, 'auth.login', 'user', passkey.user_id,
      { method: 'passkey', browser: shortUserAgent(req.headers['user-agent']) }, { userId: passkey.user_id });
    notifyLogin(req, { userId: passkey.user_id, method: 'passkey', auditId });
    res.json({ token, user: { id: passkey.user_id, email: passkey.email, username: passkey.username } });
  } catch (err) {
    logger.error({ err }, '[auth] passkey login finish failed');
    next(err);
  }
});

// ── Email magic link ──────────────────────────────────────────────────────────

router.post('/email/send', emailRateLimit, validate(EmailSendSchema), async (req, res, next) => {
  try {
    const { email } = req.body;
    const normalizedEmail = email.toLowerCase().trim();
    const normalizedAdmin = (process.env.ADMIN_EMAIL || '').toLowerCase().trim();

    // Never log raw emails (PII) — only lengths/match so the admin-gate is
    // diagnosable without leaking the address.
    logger.info(
      {
        adminConfigured: Boolean(normalizedAdmin),
        submittedLen: normalizedEmail.length,
        adminLen: normalizedAdmin.length,
        match: normalizedEmail === normalizedAdmin,
      },
      '[auth/email/send] Request received'
    );

    // Gate magic link to admin email only — prevents email bombing/enumeration
    if (normalizedEmail !== normalizedAdmin) {
      logger.info('[auth/email/send] Gate blocked — submitted email does not match ADMIN_EMAIL');
      // Alerted with a masked email only (#684). The owner reviews the full
      // address in the Activity log (#549 decision): the audit row also keeps it
      // in email_full. Logs and every alert channel stay masked.
      const masked = maskEmail(normalizedEmail);
      await logAudit(req, 'auth.login_blocked', null, null, {
        method: 'email_magic_link', reason: 'not_admin_email', email: masked, email_full: normalizedEmail.slice(0, 254),
      });
      notifyAuthFailure(req, { event: 'auth.login_blocked', method: 'email_magic_link', reason: 'not_admin_email', email: masked });
      return res.json({ sent: true });
    }

    logger.info('[auth/email/send] Gate passed — looking up user in DB');

    // Find or create the admin user. Magic links are gated to ADMIN_EMAIL above,
    // so auto-creating here is safe and allows bootstrapping a fresh DB (e.g. dev
    // environment) without needing to go through /setup/ first.
    const upsertResult = await pool.query(
      `INSERT INTO users (email, username)
       VALUES ($1, $2)
       ON CONFLICT (email) DO UPDATE SET email = EXCLUDED.email
       RETURNING id, (xmax = 0) AS created`,
      [normalizedEmail, normalizedEmail.split('@')[0]]
    );
    const userId = upsertResult.rows[0].id;
    const wasCreated = upsertResult.rows[0].created;

    logger.info({ wasCreated }, '[auth/email/send] User resolved');

    const token = uuidv4();
    await pool.query(
      `INSERT INTO email_tokens (user_id, token, expires_at)
       VALUES ($1, crypt($2, gen_salt('bf')), NOW() + $3::interval)`,
      [userId, token, MAGIC_LINK_TTL]
    );
    logger.info('[auth/email/send] Token inserted — attempting email send');
    await sendMagicLink(normalizedEmail, token).catch(err => {
      logger.error(
        { err },
        '[auth/email/send] Failed to send magic link — check OUTLOOK_*/SMTP_* in .env'
      );
    });

    // Deliberate anti-enumeration: always same response regardless of whether email exists
    res.json({ sent: true });
  } catch (err) {
    logger.error({ err }, '[auth/email/send] Unexpected error');
    next(err);
  }
});

// Retired (#566): GET put the bearer token in the URL, where nginx access
// logs record it. Kept only to answer stale clients with a clear pointer.
router.get('/email/verify', emailVerifyRateLimit, (req, res) => {
  logger.info({ tokenPresent: Boolean(req.query.token) }, '[auth/email/verify] GET rejected — retired (#566)');
  res.status(410).json({ error: 'This login link format is retired. Request a new link.' });
});

router.post('/email/verify', emailVerifyRateLimit, validate(EmailVerifySchema), async (req, res, next) => {
  try {
    const { token } = req.body;
    // Never log the raw token — it is a bearer credential.
    logger.info({ tokenPresent: true }, '[auth/email/verify] Request received');

    // Find AND consume the token in ONE statement (#566). Previously a SELECT
    // then a separate UPDATE let two concurrent requests both pass the lookup
    // and both get a JWT. Here the UPDATE re-checks `used = FALSE` on the row
    // it locks: if a concurrent request consumed it first, Postgres re-evaluates
    // the condition after that commit and this statement returns no row.
    //
    // The candidates CTE filters to unused, unexpired, bcrypt-shaped rows
    // BEFORE calling crypt(): pgcrypto's crypt() raises a hard "invalid salt"
    // error on a non-bcrypt value, so one legacy plaintext row would otherwise
    // break verification for every token (#134).
    const result = await pool.query(
      `WITH candidates AS (
         SELECT et.id, et.token
         FROM email_tokens et
         WHERE et.used = FALSE
           AND et.expires_at > NOW()
           AND et.token LIKE '$2%'
       ),
       claimed AS (
         UPDATE email_tokens et
            SET used = TRUE
           FROM candidates c
          WHERE et.id = c.id
            AND c.token = crypt($1, c.token)
            AND et.used = FALSE
            AND et.expires_at > NOW()
         RETURNING et.id, et.user_id
       )
       SELECT cl.id, cl.user_id, u.email, u.username
       FROM claimed cl
       JOIN users u ON cl.user_id = u.id`,
      [token]
    );

    if (!result.rows.length) {
      // Diagnostic breakdown so a failed login is explainable from logs
      // alone: distinguishes "no valid candidates" (expired/used/none) from
      // "candidates exist but none match" (wrong/forged token, or lost a
      // race to a concurrent request), and surfaces legacy non-bcrypt rows
      // that should have been purged on boot.
      const diag = await pool.query(
        `SELECT
           count(*)                                                          AS total,
           count(*) FILTER (WHERE token NOT LIKE '$2%')                       AS legacy_plaintext,
           count(*) FILTER (WHERE used = TRUE)                                AS used,
           count(*) FILTER (WHERE expires_at <= NOW())                        AS expired,
           count(*) FILTER (WHERE used = FALSE AND expires_at > NOW()
                                  AND token LIKE '$2%')                       AS valid_candidates
         FROM email_tokens`
      );
      const d = diag.rows[0];
      logger.warn(
        {
          total: Number(d.total),
          valid_candidates: Number(d.valid_candidates),
          expired: Number(d.expired),
          used: Number(d.used),
          legacy_plaintext: Number(d.legacy_plaintext),
        },
        '[auth/email/verify] No match (wrong, expired or already-used token)'
      );
      if (Number(d.legacy_plaintext) > 0) {
        logger.warn(
          { legacy_plaintext: Number(d.legacy_plaintext) },
          '[auth/email/verify] Legacy non-bcrypt row(s) present — boot cleanup may not have run (#134)'
        );
      }
      await logAudit(req, 'auth.login_failed', null, null, { method: 'email_magic_link', reason: 'invalid_token' });
      notifyAuthFailure(req, { event: 'auth.login_failed', method: 'email_magic_link', reason: 'invalid_token' });
      return res.status(400).json({ error: 'Invalid or expired link' });
    }

    const row = result.rows[0];
    logger.info({ userId: row.user_id }, '[auth/email/verify] Match — token consumed atomically; issuing JWT');

    const jwtToken = signJWT({ id: row.user_id, email: row.email, username: row.username });
    const auditId = await logAudit(req, 'auth.login', 'user', row.user_id,
      { method: 'email_magic_link', browser: shortUserAgent(req.headers['user-agent']) }, { userId: row.user_id });
    notifyLogin(req, { userId: row.user_id, method: 'email_magic_link', auditId });
    res.json({ token: jwtToken, user: { id: row.user_id, email: row.email, username: row.username } });
  } catch (err) {
    // Log the failure reason (not the token) so crypt/DB errors are diagnosable.
    logger.error({ err }, '[auth/email/verify] Verification failed');
    next(err);
  }
});

// ── Passkey management ────────────────────────────────────────────────────────

router.get('/passkeys', accountRateLimit, resolveUser, authenticate, async (req, res, next) => {
  try {
    const result = await pool.query(
      `SELECT id, name, device_type, backed_up, created_at
       FROM passkeys WHERE user_id = $1 ORDER BY created_at DESC`,
      [req.user.id]
    );
    res.json(result.rows);
  } catch (err) {
    logger.error({ err }, '[auth] list passkeys DB error');
    next(err);
  }
});

router.delete('/passkeys/:id', accountRateLimit, resolveUser, authenticate, async (req, res, next) => {
  try {
    const result = await pool.query(
      'DELETE FROM passkeys WHERE id = $1 AND user_id = $2 RETURNING id',
      [req.params.id, req.user.id]
    );
    if (!result.rows.length) return res.status(404).json({ error: 'Passkey not found' });
    res.json({ deleted: true });
  } catch (err) {
    logger.error({ err }, '[auth] delete passkey DB error');
    next(err);
  }
});

export default router;
