/**
 * Priority 1 — validate() middleware unit tests.
 * Tests run against the real Zod schemas; no DB or HTTP server needed.
 */
import { describe, it, expect } from 'vitest';
import {
  validate,
  ContactSchema,
  CreatePostSchema,
  UpdatePostSchema,
  CreateTravelSchema,
  UpdateTravelSchema,
  EmailSendSchema,
  PasskeyRegisterFinishSchema,
  PasskeyLoginFinishSchema,
  PushSettingsSchema,
  CreateTaskSchema,
  UpdateTaskSchema,
  CreateRoutineSchema,
  ReviewFlagsSchema,
  UpdateBookingSchema,
  REVIEW_REASONS,
  flagFitsType,
} from '../../middleware/validate.js';

// Helper: run validate() middleware synchronously against a mock req.body
function runValidate(schema, body) {
  const req  = { body };
  const res  = {
    _status: null,
    _json:   null,
    status(code) { this._status = code; return this; },
    json(data)   { this._json   = data; return this; },
  };
  let nextCalled = false;
  validate(schema)(req, res, () => { nextCalled = true; });
  return { req, res, nextCalled };
}

// ── ContactSchema ─────────────────────────────────────────────────────────────

describe('ContactSchema', () => {
  it('accepts valid input', () => {
    const { nextCalled } = runValidate(ContactSchema, {
      name: 'Alice', email: 'alice@example.com', message: 'Hello',
    });
    expect(nextCalled).toBe(true);
  });

  it('rejects missing name', () => {
    const { res, nextCalled } = runValidate(ContactSchema, {
      email: 'alice@example.com', message: 'Hello',
    });
    expect(nextCalled).toBe(false);
    expect(res._status).toBe(400);
    expect(res._json.error).toMatch(/name/i);
  });

  it('rejects invalid email', () => {
    const { res, nextCalled } = runValidate(ContactSchema, {
      name: 'Alice', email: 'not-an-email', message: 'Hello',
    });
    expect(nextCalled).toBe(false);
    expect(res._status).toBe(400);
    expect(res._json.error).toMatch(/email/i);
  });

  it('rejects missing message', () => {
    const { res } = runValidate(ContactSchema, {
      name: 'Alice', email: 'alice@example.com',
    });
    expect(res._status).toBe(400);
    expect(res._json.error).toMatch(/message/i);
  });

  it('passes through optional honeypot field', () => {
    const { nextCalled, req } = runValidate(ContactSchema, {
      name: 'Alice', email: 'alice@example.com', message: 'Hi', website: 'bot.com',
    });
    expect(nextCalled).toBe(true);
    expect(req.body.website).toBe('bot.com');
  });
});

// ── CreatePostSchema ──────────────────────────────────────────────────────────

describe('CreatePostSchema', () => {
  it('accepts valid input', () => {
    const { nextCalled } = runValidate(CreatePostSchema, {
      title: 'My Post', body_markdown: '# Hello', post_date: '2026-05-04',
    });
    expect(nextCalled).toBe(true);
  });

  it('defaults body_markdown to empty string when omitted', () => {
    const { req, nextCalled } = runValidate(CreatePostSchema, { title: 'My Post' });
    expect(nextCalled).toBe(true);
    expect(req.body.body_markdown).toBe('');
  });

  it('rejects missing title', () => {
    const { res } = runValidate(CreatePostSchema, { body_markdown: '# Hi' });
    expect(res._status).toBe(400);
    expect(res._json.error).toMatch(/title/i);
  });

  it('rejects bad date format', () => {
    const { res } = runValidate(CreatePostSchema, {
      title: 'My Post', post_date: '04-05-2026',
    });
    expect(res._status).toBe(400);
    expect(res._json.error).toMatch(/YYYY-MM-DD/i);
  });
});

// ── UpdatePostSchema ──────────────────────────────────────────────────────────

describe('UpdatePostSchema', () => {
  it('accepts valid input', () => {
    const { nextCalled } = runValidate(UpdatePostSchema, {
      title: 'Updated', body_markdown: '# Updated', post_date: '2026-05-04',
    });
    expect(nextCalled).toBe(true);
  });

  it('rejects missing title', () => {
    const { res } = runValidate(UpdatePostSchema, { body_markdown: '# Hi' });
    expect(res._status).toBe(400);
    expect(res._json.error).toMatch(/title/i);
  });
});

// ── CreateTravelSchema ────────────────────────────────────────────────────────

describe('CreateTravelSchema', () => {
  it('accepts valid input', () => {
    const { nextCalled } = runValidate(CreateTravelSchema, {
      title: 'Paris Trip', post_date: '2026-04-01',
    });
    expect(nextCalled).toBe(true);
  });

  it('rejects missing title', () => {
    const { res } = runValidate(CreateTravelSchema, { post_date: '2026-04-01' });
    expect(res._status).toBe(400);
    expect(res._json.error).toMatch(/title/i);
  });

  it('coerces lat/lng strings to numbers', () => {
    const { req, nextCalled } = runValidate(CreateTravelSchema, {
      title: 'Paris', lat: '48.8566', lng: '2.3522',
    });
    expect(nextCalled).toBe(true);
    expect(req.body.lat).toBe(48.8566);
    expect(req.body.lng).toBe(2.3522);
  });

  it('coerces empty string lat/lng to null', () => {
    const { req, nextCalled } = runValidate(CreateTravelSchema, {
      title: 'Paris', lat: '', lng: '',
    });
    expect(nextCalled).toBe(true);
    expect(req.body.lat).toBeNull();
    expect(req.body.lng).toBeNull();
  });

  it('defaults media_items to empty array', () => {
    const { req, nextCalled } = runValidate(CreateTravelSchema, { title: 'Paris' });
    expect(nextCalled).toBe(true);
    expect(req.body.media_items).toEqual([]);
  });
});

// ── EmailSendSchema ───────────────────────────────────────────────────────────

describe('EmailSendSchema', () => {
  it('accepts valid email', () => {
    const { nextCalled } = runValidate(EmailSendSchema, { email: 'user@example.com' });
    expect(nextCalled).toBe(true);
  });

  it('rejects invalid email', () => {
    const { res } = runValidate(EmailSendSchema, { email: 'not-email' });
    expect(res._status).toBe(400);
  });
});

// ── PasskeyRegisterFinishSchema ───────────────────────────────────────────────

describe('PasskeyRegisterFinishSchema', () => {
  it('accepts valid input', () => {
    const { nextCalled } = runValidate(PasskeyRegisterFinishSchema, {
      response: { id: 'abc', type: 'public-key' }, session_key: 'sess_123',
    });
    expect(nextCalled).toBe(true);
  });

  it('rejects missing session_key', () => {
    const { res } = runValidate(PasskeyRegisterFinishSchema, {
      response: { id: 'abc', type: 'public-key' },
    });
    expect(res._status).toBe(400);
    expect(res._json.error).toMatch(/session_key/i);
  });
});

// ── PasskeyLoginFinishSchema ──────────────────────────────────────────────────

describe('PasskeyLoginFinishSchema', () => {
  it('accepts valid input', () => {
    const { nextCalled } = runValidate(PasskeyLoginFinishSchema, {
      response: { id: 'xyz' }, session_key: 'sess_456',
    });
    expect(nextCalled).toBe(true);
  });

  it('rejects missing session_key', () => {
    const { res } = runValidate(PasskeyLoginFinishSchema, {
      response: { id: 'xyz' },
    });
    expect(res._status).toBe(400);
    expect(res._json.error).toMatch(/session_key/i);
  });
});

// ── PushSettingsSchema (#549) ─────────────────────────────────────────────────

describe('PushSettingsSchema', () => {
  it('accepts summary times from 00:00 to 23:59', () => {
    expect(PushSettingsSchema.safeParse({ summaryTime: '00:00' }).success).toBe(true);
    expect(PushSettingsSchema.safeParse({ summaryTime: '23:59' }).success).toBe(true);
  });

  it('refuses 12:60 and an empty change', () => {
    expect(PushSettingsSchema.safeParse({ summaryTime: '12:60' }).success).toBe(false);
    expect(PushSettingsSchema.safeParse({}).success).toBe(false);
  });

  it('takes any subset of the switches', () => {
    expect(PushSettingsSchema.safeParse({ morningSummary: true, overdueEvents: false }).success).toBe(true);
  });
});

// ── Reminder times on tasks and routines (#549) ──────────────────────────────

describe('reminder_time', () => {
  const ROUTINE = { title: 'x', interval_unit: 'day', interval_count: 1, next_due: '2027-01-04' };
  it.each(['9:15', '09:15:00', '24:00', '', '12:5', 'noon'])('refuses %j', (v) => {
    expect(CreateTaskSchema.safeParse({ title: 'x', reminder_time: v }).success).toBe(false);
    expect(UpdateTaskSchema.safeParse({ reminder_time: v }).success).toBe(false);
    expect(CreateRoutineSchema.safeParse({ ...ROUTINE, reminder_time: v }).success).toBe(false);
  });

  it.each([null, '00:00', '23:59'])('accepts %j', (v) => {
    expect(CreateTaskSchema.safeParse({ title: 'x', reminder_time: v }).success).toBe(true);
    expect(UpdateTaskSchema.safeParse({ reminder_time: v }).success).toBe(true);
    expect(CreateRoutineSchema.safeParse({ ...ROUTINE, reminder_time: v }).success).toBe(true);
  });
});

describe('review flags (#731, migration 014)', () => {
  it('accepts every known reason and deduplicates by field and reason', () => {
    const flags = REVIEW_REASONS.map((reason) => ({ field: 'start_tz', reason }));
    const parsed = ReviewFlagsSchema.parse([...flags, flags[0], { field: 'details.seat', reason: 'dropped' }]);
    expect(parsed).toEqual([...flags, { field: 'details.seat', reason: 'dropped' }]);
  });

  it.each([
    ['an unknown reason', [{ field: 'title', reason: 'looks-odd' }]],
    ['an extra key', [{ field: 'title', reason: 'dropped', note: 'x' }]],
    ['a field over 64 characters', [{ field: 'x'.repeat(65), reason: 'dropped' }]],
    ['an empty field', [{ field: ' ', reason: 'dropped' }]],
    ['more than 40 flags', Array.from({ length: 41 }, (_, i) => ({ field: i % 2 ? 'title' : 'notes', reason: REVIEW_REASONS[i % 9] }))],
    // the page can mark only its own fields: a flag it can't show is never stored
    ['a field the page has no box for', [{ field: 'colour', reason: 'dropped' }]],
    ['the bare details object', [{ field: 'details', reason: 'dropped' }]],
    ['an unknown details key', [{ field: 'details.colour', reason: 'dropped' }]],
    ['not a list', { field: 'title', reason: 'dropped' }],
  ])('refuses %s', (_name, flags) => {
    expect(ReviewFlagsSchema.safeParse(flags).success).toBe(false);
  });

  it('an update takes clear_flags as field names, and never review_flags', () => {
    expect(UpdateBookingSchema.parse({ clear_flags: ['title', '*'] })).toEqual({ clear_flags: ['title', '*'] });
    expect(UpdateBookingSchema.parse({ notes: 'x', review_flags: [{ field: 'title', reason: 'dropped' }] })).toEqual({ notes: 'x' });
    expect(UpdateBookingSchema.safeParse({ clear_flags: 'title' }).success).toBe(false);
    expect(UpdateBookingSchema.safeParse({ clear_flags: [] }).success).toBe(false);
  });

  it('time-unknown and code-mismatch are known reasons', () => {
    expect(REVIEW_REASONS).toContain('time-unknown');
    expect(REVIEW_REASONS).toContain('code-mismatch');
    expect(REVIEW_REASONS).toContain('code-from-city');
    expect(REVIEW_REASONS).toContain('flightno-email');
  });

  it('a flight\'s fare can be flagged, a stay\'s cannot', () => {
    expect(flagFitsType('details.fare', 'flight')).toBe(true);
    expect(flagFitsType('details.fare', 'stay')).toBe(false);
  });

  it('flagFitsType: a details flag fits only a type with that key', () => {
    expect(flagFitsType('details.seat', 'flight')).toBe(true);
    expect(flagFitsType('details.seat', 'stay')).toBe(false);
    expect(flagFitsType('details.room_type', 'stay')).toBe(true);
    expect(flagFitsType('start_tz', 'other')).toBe(true);
    expect(flagFitsType('details', 'flight')).toBe(false);
  });
});
