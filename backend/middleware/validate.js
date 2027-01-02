import { z } from 'zod';
import { isValidZone, canonicalZone } from '../utils/tripTime.js';
import { TRIP_TITLE_MAX, TRIP_NOTES_MAX } from '../utils/constants.js';

/**
 * Request body validation middleware.
 * Parses req.body against the provided Zod schema.
 * On failure: 400 { error: '<messages>' }
 * On success: replaces req.body with coerced/defaulted values and calls next().
 *
 * Usage:
 *   import { validate } from '../middleware/validate.js';
 *   router.post('/', authenticate, validate(CreatePostSchema), async (req, res) => { ... });
 */
export function validate(schema) {
  return (req, res, next) => {
    const result = schema.safeParse(req.body);
    if (!result.success) {
      return res.status(400).json({ error: issueMessage(result.error) });
    }
    req.body = result.data;
    next();
  };
}

// Same for the query string. The parsed values go in res.locals.query.
export function validateQuery(schema) {
  return (req, res, next) => {
    const result = schema.safeParse(req.query);
    if (!result.success) return res.status(400).json({ error: issueMessage(result.error) });
    res.locals.query = result.data;
    next();
  };
}

// Prefix each issue with its dot-joined field path so test regexes like
// /name/i and /title/i match even when Zod v4 emits a generic type message
// rather than the custom .min(1, '...') message for missing fields.
function issueMessage(error) {
  return error.issues
    .map(e => {
      const path = e.path.join('.');
      return path ? `${path}: ${e.message}` : e.message;
    })
    .join('; ');
}

// ── Shared field definitions ──────────────────────────────────────────────────

const dateString = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'Must be YYYY-MM-DD')
  .optional();

const latLng = z
  .union([z.number(), z.string().transform(v => (v === '' ? null : parseFloat(v))), z.null()])
  .optional()
  .nullable();

const mediaItem = z.object({
  url:  z.string().min(1),
  type: z.string().optional().nullable(),
});

// ── Posts schemas ─────────────────────────────────────────────────────────────

export const CreatePostSchema = z.object({
  title:         z.string().min(1, 'Title is required'),
  body_markdown: z.string().optional().default(''),
  post_date:     dateString,
  publish:       z.boolean().optional(),
});

export const UpdatePostSchema = z.object({
  title:         z.string().min(1, 'Title is required'),
  body_markdown: z.string().optional(),
  post_date:     dateString,
  publish:       z.boolean().optional(),
});

// ── Travel schemas ────────────────────────────────────────────────────────────

export const CreateTravelSchema = z.object({
  title:      z.string().min(1, 'Title is required'),
  location:   z.string().optional().nullable(),
  notes:      z.string().optional().nullable(),
  post_date:  dateString,
  lat:        latLng,
  lng:        latLng,
  publish:    z.boolean().optional(),
  media_items: z.array(mediaItem).optional().default([]),
});

export const UpdateTravelSchema = CreateTravelSchema.extend({
  media_items: z.array(mediaItem).optional(),
});

// ── Contact schema ────────────────────────────────────────────────────────────

export const ContactSchema = z.object({
  name:    z.string().min(1, 'Name is required'),
  email:   z.string().email('Invalid email address'),
  message: z.string().min(1, 'Message is required'),
  website: z.string().optional(), // honeypot — presence checked in handler
});

// ── Auth schemas ──────────────────────────────────────────────────────────────

export const EmailSendSchema = z.object({
  email: z.string().email('Valid email required'),
});

// Magic-link verify (#566): the token travels in the POST body, never a URL.
export const EmailVerifySchema = z.object({
  token: z.string().min(1, 'Token required').max(200, 'Token too long'),
});

export const PasskeyRegisterFinishSchema = z.object({
  response:     z.object({}).passthrough(),
  session_key:  z.string().min(1, 'session_key is required'),
  passkey_name: z.string().optional(),
});

export const PasskeyLoginFinishSchema = z.object({
  response:    z.object({}).passthrough(),
  session_key: z.string().min(1, 'session_key is required'),
});

// ── Workspace schemas ─────────────────────────────────────────────────────────

// PostgreSQL can't store a NUL character in text, so it would surface as a 500
const text = z.string().refine(v => !v.includes('\0'), "Contains a character that can't be saved");

const itemTitle = text.trim().min(1, 'Title is required').max(200, 'Must be 200 characters or fewer');
const tagName = text.trim().min(1, 'Tag name is required').max(40, 'Must be 40 characters or fewer')
  .refine(v => !v.includes(','), "Can't contain a comma");

// Drops blanks and repeats ("Server, server ,") before the limits apply; the first spelling wins
const tagNames = z.array(z.string())
  .transform(names => [...new Map(
    names.map(n => n.trim()).filter(Boolean).reverse().map(n => [n.toLowerCase(), n]),
  ).values()])
  .pipe(z.array(tagName).max(10, 'At most 10 tags'));

// An optional push reminder time, UK local time (#549); null clears it
const reminderTime = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Must be a time, as HH:MM').nullable().optional();

const taskFields = z.object({
  title:    itemTitle,
  details:  text.max(10000, 'Must be 10,000 characters or fewer').nullable().optional(),
  priority: z.enum(['low', 'normal', 'high']).optional(),
  due_date: z.iso.date('Must be a real date, as YYYY-MM-DD')
    .refine(v => v >= '2000-01-01' && v <= '2099-12-31', 'Must be between 2000 and 2099')
    .nullable().optional(),
  reminder_time: reminderTime,
  tags:     tagNames.optional(),
});

export const CreateTaskSchema = taskFields;

export const UpdateTaskSchema = taskFields.partial().extend({ done: z.boolean().optional() })
  .refine(changes => Object.keys(changes).length > 0, 'Nothing to change');

export const TagNameSchema = z.object({ name: tagName });

export const ListTasksSchema = z.object({
  status: z.enum(['open', 'done', 'all']).default('open'),
  tag:    z.guid('Must be a tag id').optional(),
  due:    z.literal('now').optional(),
});

const noteFields = z.object({
  title:   itemTitle,
  body_md: text.max(50000, 'Must be 50,000 characters or fewer').optional(),
  pinned:  z.boolean().optional(),
  tags:    tagNames.optional(),
});

export const CreateNoteSchema = noteFields;

export const UpdateNoteSchema = noteFields.partial()
  .refine(changes => Object.keys(changes).length > 0, 'Nothing to change');

export const ListNotesSchema = z.object({
  q:   text.trim().max(200, 'Must be 200 characters or fewer').optional(),
  tag: z.guid('Must be a tag id').optional(),
});

// Snippets (#551): the body is kept exactly as typed, spaces and all
const snippetFields = z.object({
  title:       itemTitle,
  body:        text.max(20000, 'Must be 20,000 characters or fewer')
    .refine(v => v.trim().length > 0, 'Snippet text is required'),
  // Lower-case, and a blank one means none: "Bash " and "bash" are one language
  language:    text.trim().toLowerCase().max(30, 'Must be 30 characters or fewer')
    .transform(v => v || null).nullable().optional(),
  description: text.max(2000, 'Must be 2,000 characters or fewer').nullable().optional(),
  tags:        tagNames.optional(),
});

export const CreateSnippetSchema = snippetFields;

export const UpdateSnippetSchema = snippetFields.partial()
  .refine(changes => Object.keys(changes).length > 0, 'Nothing to change');

export const ListSnippetsSchema = ListNotesSchema;

// Bookmarks (#551): only http and https links, so a saved link can never run
// script (javascript:), carry a page (data:) or open a local file (file:).
// Returns why url can't be saved, or null if it can. The browser checks again
// before it shows a link (resources/js/admin/workspace/item-format.js).
export function bookmarkUrlProblem(url) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return 'Must be a full link, starting http:// or https://';
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return 'Only http:// and https:// links can be saved';
  return null;
}

const bookmarkUrl = text.trim().min(1, 'Link is required').max(2000, 'Must be 2,000 characters or fewer')
  .superRefine((v, ctx) => {
    const problem = bookmarkUrlProblem(v);
    if (problem) ctx.addIssue({ code: 'custom', message: problem });
  });

const bookmarkFields = z.object({
  title:       itemTitle,
  url:         bookmarkUrl,
  description: text.max(2000, 'Must be 2,000 characters or fewer').nullable().optional(),
  tags:        tagNames.optional(),
});

export const CreateBookmarkSchema = bookmarkFields;

export const UpdateBookmarkSchema = bookmarkFields.partial()
  .refine(changes => Object.keys(changes).length > 0, 'Nothing to change');

export const ListBookmarksSchema = ListNotesSchema;

// Routines (#552): recurring chores that create a task when they come due
const workspaceDate = z.iso.date('Must be a real date, as YYYY-MM-DD')
  .refine(v => v >= '2000-01-01' && v <= '2099-12-31', 'Must be between 2000 and 2099');

const routineFields = z.object({
  title:          itemTitle,
  details:        text.max(10000, 'Must be 10,000 characters or fewer').nullable().optional(),
  interval_unit:  z.enum(['day', 'week', 'month'], 'Must be day, week or month'),
  interval_count: z.number('Must be a whole number').int('Must be a whole number')
    .min(1, 'Must be at least 1').max(365, 'Must be 365 or fewer'),
  next_due:       workspaceDate,
  lead_days:      z.number('Must be a whole number').int('Must be a whole number')
    .min(0, "Can't be negative").max(90, 'Must be 90 or fewer').optional(),
  active:         z.boolean().optional(),
  reminder_time:  reminderTime,
  tags:           tagNames.optional(),
});

export const CreateRoutineSchema = routineFields;

export const UpdateRoutineSchema = routineFields.partial()
  .refine(changes => Object.keys(changes).length > 0, 'Nothing to change');

export const ListRoutinesSchema = ListNotesSchema;

// ── Trips (#731)

// A local wall-clock time, 'YYYY-MM-DDTHH:MM', on a real calendar date (a
// flight's checkin_opens, in its departure zone).
const localDateTime = z.string()
  .regex(/^\d{4}-\d{2}-\d{2}T([01]\d|2[0-3]):[0-5]\d$/, 'Must be a local date and time, as YYYY-MM-DDTHH:MM')
  .refine(v => workspaceDate.safeParse(v.slice(0, 10)).success, 'Must be a real date between 2000 and 2099');

// Stored in its canonical spelling, so 'europe/london' is saved as 'Europe/London'
const tripZone = z.string('Must be a time zone like Europe/London')
  .refine(isValidZone, 'Must be a time zone like Europe/London')
  .transform(canonicalZone);

const tripTitle = text.trim().min(1, 'Title is required')
  .max(TRIP_TITLE_MAX, `Must be ${TRIP_TITLE_MAX} characters or fewer`);
const tripNotes = text.max(TRIP_NOTES_MAX, 'Must be 10,000 characters or fewer').nullable().optional();
const shortText = text.trim().max(200, 'Must be 200 characters or fewer').nullable().optional();

const tripFields = z.object({
  name:       text.trim().min(1, 'Name is required').max(TRIP_TITLE_MAX, `Must be ${TRIP_TITLE_MAX} characters or fewer`),
  start_date: workspaceDate,
  end_date:   workspaceDate,
  note:       tripNotes,
});

// End on or after start, when both are in the body (an update sending one is
// checked by the table's CHECK)
function endNotBeforeStart(trip, ctx) {
  if (trip.start_date && trip.end_date && trip.end_date < trip.start_date) {
    ctx.addIssue({ code: 'custom', path: ['end_date'], message: "Can't be before the start date" });
  }
}

export const CreateTripSchema = tripFields.superRefine(endNotBeforeStart);

export const UpdateTripSchema = tripFields.partial()
  .refine(changes => Object.keys(changes).length > 0, 'Nothing to change')
  .superRefine(endNotBeforeStart);

// Kind-specific segment fields, kept in the details JSONB. Unknown keys are
// stripped. checkin_opens is local time in the departure (start) zone. The
// airport codes are IATA codes, looked up in the airport table (utils/airports.js).
const detailText = text.trim().max(200, 'Must be 200 characters or fewer').optional();
const airportCode = z.string('Must be a three-letter airport code, like LHR').trim().toUpperCase()
  .regex(/^[A-Z]{3}$/, 'Must be a three-letter airport code, like LHR').optional();
const flightDetails = z.object({
  airline:           detailText,
  flight_number:     detailText,
  seat:              detailText,
  terminal:          detailText,
  checkin_opens:     localDateTime.optional(),
  departure_airport: airportCode,
  arrival_airport:   airportCode,
  fare:              text.trim().max(60, 'Must be 60 characters or fewer').optional(),   // the fare type or cabin ("Economy Smart")
});
const stayDetails = z.object({ room_type: detailText });
const transportDetails = z.object({ seat: detailText, coach: detailText });   // a train or coach ticket (#759)
const carDetails = z.object({ pickup_instructions: text.trim().max(2000, 'Must be 2,000 characters or fewer').optional() });

// The booking type labels and colours the booking (#768); the segment kind
// drives behaviour. A tour is a booking only: its stops are stay segments.
export const BOOKING_TYPES = ['flight', 'transport', 'stay', 'car', 'activity', 'tour', 'other'];
export const SEGMENT_KINDS = ['flight', 'transport', 'stay', 'car', 'activity', 'other'];

export const SegmentDetailsSchemas = {
  flight:    flightDetails,
  transport: transportDetails,
  stay:      stayDetails,
  car:       carDetails,
  activity:  z.object({}),
  other:     z.object({}),
};

// Every known details key, for the review fields
const anySegmentDetails = flightDetails.extend(stayDetails.shape).extend(carDetails.shape).extend(transportDetails.shape);

const placeText = text.trim().max(100, 'Must be 100 characters or fewer').nullable().optional();
const place = z.object({
  name:    text.trim().max(200, 'Must be 200 characters or fewer').nullable().optional(),
  address: text.trim().max(500, 'Must be 500 characters or fewer').nullable().optional(),
  city:    placeText,
  country: placeText,
  lat:     z.number('Must be a number').min(-90, 'Must be between -90 and 90').max(90, 'Must be between -90 and 90').nullable().optional(),
  lng:     z.number('Must be a number').min(-180, 'Must be between -180 and 180').max(180, 'Must be between -180 and 180').nullable().optional(),
}).nullable().optional();

// ── Trip segments (#768)
//
// A segment is one dated part of a booking: a flight leg, a night's stay, a
// tour stop. Its start and end are a local date, an optional local time
// ('HH:MM'; none means "that day, no time known") and a zone.
const localTime = z.string('Must be a time, as HH:MM').regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Must be a time, as HH:MM');

const segmentFields = z.object({
  kind:        z.enum(SEGMENT_KINDS, 'Must be flight, transport, stay, car, activity or other'),
  start_date:  workspaceDate,
  start_time:  localTime.nullable().optional(),
  start_tz:    tripZone,
  end_date:    workspaceDate.nullable().optional(),
  end_time:    localTime.nullable().optional(),
  end_tz:      tripZone.nullable().optional(),
  start_place: place,
  end_place:   place,
  details:     z.record(z.string(), z.unknown(), 'Must be an object').optional(),
});

// An end time only with an end date, and the end date and its zone together
// or not at all. Whether the end is after the start depends on the zones, so
// the route checks that in SQL.
function segmentEndRules(segment, ctx) {
  const hasDate = segment.end_date != null;
  const hasZone = segment.end_tz != null;
  if (segment.end_time != null && !hasDate) ctx.addIssue({ code: 'custom', path: ['end_date'], message: 'An end time needs an end date' });
  if (hasDate && !hasZone) ctx.addIssue({ code: 'custom', path: ['end_tz'], message: 'An end date needs its time zone' });
  if (hasZone && !hasDate) ctx.addIssue({ code: 'custom', path: ['end_date'], message: 'An end time zone needs an end date' });
}

// Replaces details with its per-kind parse, so issues carry the details.<key>
// path (segments.<i>.details.<key> inside a booking)
function parseDetails(segment, ctx) {
  if (segment.details === undefined) return segment;
  const result = SegmentDetailsSchemas[segment.kind].safeParse(segment.details);
  if (!result.success) {
    for (const issue of result.error.issues) {
      ctx.addIssue({ code: 'custom', path: ['details', ...issue.path], message: issue.message });
    }
    return z.NEVER;
  }
  return { ...segment, details: result.data };
}

export const SegmentSchema = segmentFields.superRefine(segmentEndRules).transform(parseDetails);

// In an update's list: with the id of one of the booking's segments it
// updates that segment, without one it is inserted. Ids are lower-cased, as
// PostgreSQL prints a uuid, so they compare as strings with stored ids.
export const SegmentUpdateSchema = segmentFields
  .extend({ id: z.guid('Must be a segment id').transform(id => id.toLowerCase()).optional() })
  .superRefine(segmentEndRules)
  .transform(parseDetails);

export const SEGMENTS_MAX = 60;
const segmentList = (schema) => z.array(schema, 'Must be a list of segments')
  .min(1, 'A booking needs at least one segment').max(SEGMENTS_MAX, `At most ${SEGMENTS_MAX} segments`);

// ── Day lines (#768)
//
// [{ offset, lines }]: the itinerary's lines for each day of the booking,
// offset in days from its first segment's start date (offset 0 is day 1)
const dayLine = text.trim().min(1, "A line can't be blank").max(300, 'Must be 300 characters or fewer');

export const DaysSchema = z.array(z.object({
  offset: z.number('Must be a whole number').int('Must be a whole number')
    .min(0, "Can't be negative").max(400, 'Must be 400 or fewer'),
  lines:  z.array(dayLine, 'Must be a list of lines').min(1, 'A day needs at least one line').max(20, 'At most 20 lines a day'),
}), 'Must be a list of days')
  .max(400, 'At most 400 days')
  .superRefine((days, ctx) => {
    const seen = new Set();
    days.forEach((day, i) => {
      if (seen.has(day.offset)) ctx.addIssue({ code: 'custom', path: [i, 'offset'], message: 'Each day only once' });
      seen.add(day.offset);
    });
  })
  .nullable();

// No status or source: a hand-entered booking is always confirmed/manual, and
// email drafts are inserted by server code
const bookingFields = z.object({
  type:      z.enum(BOOKING_TYPES, 'Must be flight, transport, stay, car, activity, tour or other'),
  title:     tripTitle,
  provider:  shortText,
  reference: shortText,
  notes:     tripNotes,
  days:      DaysSchema.optional(),
});

export const CreateBookingSchema = bookingFields.extend({ segments: segmentList(SegmentSchema) });

// Shift dates: every segment's dates (and a flight's checkin_opens) move by
// this many days, within a year either way
export const ShiftBookingSchema = z.object({
  days: z.number('Must be a whole number of days').int('Must be a whole number of days')
    .min(-366, 'Must be within 366 days').max(366, 'Must be within 366 days')
    .refine(days => days !== 0, "Can't be 0"),
});

// ── Review flags (#731, migration 014; split into booking and segment by #768)
//
// The values read from a forwarded email that the owner should check, each on
// its field. Set only by the mail check; a request can only clear them.
export const REVIEW_REASONS = [
  'zone-fallback',  // a placeholder zone: nothing matched
  'zone-country',   // the zone came from the country only
  'zone-model',     // the zone is the model's own guess
  'zone-offset',    // the zone came from a UTC offset printed with the time
  'time-assumed',   // old rows only: the reader no longer assumes a time (#768), and migration 016 cleared them
  'time-unknown',   // no time found: the start is when the email arrived
  'date-check',     // a date read in code looks wrong: weekday mismatch, far-off inferred year, or past (PR #764 round 3)
  'title-subject',  // the title came from the email subject
  'title-default',  // a default title was used
  'code-unprinted', // the model's airport code isn't printed in the email: not used
  'code-mismatch',  // the email prints another airport code than the model's: the email's is used
  'code-from-city', // the airport code is the city's only airport in the table, not printed or named
  'flightno-email', // the flight number was read from the email for an airline not in the known list (round 7)
  'dropped',        // the model's value failed the checks: the field is empty
  'date-missing',   // no start date could be read: a stand-in date (a nearby segment's, else when the email arrived), no time (#768)
  'type-guessed',   // the booking type was missing or invalid: taken from the segments' kinds, else other (#768)
  'model-unchecked', // a plain draft kept what the model read (type, provider, reference, notes lines) though the booking failed (#768)
  'layout-read',    // a flight leg read in code from an e-ticket's layout, not by the model (#776)
];
export const REVIEW_FLAGS_MAX = 40;
const reviewField = z.string('Must be a field name').trim().min(1, 'Must be a field name').max(64, 'Must be 64 characters or fewer');

// The fields the booking form can mark, on the booking and on each segment: a
// flag on anything else (the bare details object, an unknown key) could be
// counted but never shown or cleared
export const BOOKING_REVIEW_FIELDS = new Set(['type', 'title', 'provider', 'reference', 'notes', 'days']);
export const SEGMENT_REVIEW_FIELDS = new Set(['start_date', 'start_time', 'start_tz', 'end_date', 'end_time', 'end_tz',
  'start_place', 'end_place', ...Object.keys(anySegmentDetails.shape).map(key => `details.${key}`)]);

// Whether the form can mark this field on a segment of this kind: a details
// key only on a kind that has it (details.seat on a flight, not a stay)
export function flagFitsKind(field, kind) {
  if (!SEGMENT_REVIEW_FIELDS.has(field)) return false;
  if (!field.startsWith('details.')) return true;
  return Object.hasOwn(SegmentDetailsSchemas[kind]?.shape ?? {}, field.slice('details.'.length));
}

// [{ field, reason }] over one field set, known fields and reasons only,
// deduplicated by field and reason
const reviewFlagsOver = (fields) => z.array(z.strictObject({
  field: reviewField.refine(field => fields.has(field), 'Must be a field the booking form shows'),
  reason: z.enum(REVIEW_REASONS),
}))
  .max(REVIEW_FLAGS_MAX, `At most ${REVIEW_FLAGS_MAX} flags`)
  .transform(flags => flags.filter((f, i) => flags.findIndex(g => g.field === f.field && g.reason === f.reason) === i));

export const BookingReviewFlagsSchema = reviewFlagsOver(BOOKING_REVIEW_FIELDS);
export const SegmentReviewFlagsSchema = reviewFlagsOver(SEGMENT_REVIEW_FIELDS);

// One clear_flags item: a booking field, '<segment id>:<segment field>', or '*' for all
function isClearFlag(item) {
  if (item === '*' || BOOKING_REVIEW_FIELDS.has(item)) return true;
  const colon = item.indexOf(':');
  if (colon < 0) return false;
  return z.guid().safeParse(item.slice(0, colon)).success && SEGMENT_REVIEW_FIELDS.has(item.slice(colon + 1));
}

// clear_flags: the fields whose flags go without changing their value ("Looks
// right"). A segment id is lower-cased, as PostgreSQL prints a uuid.
const lowerSegmentId = (item) => {
  const colon = item.indexOf(':');
  return colon < 0 ? item : `${item.slice(0, colon).toLowerCase()}${item.slice(colon)}`;
};
const clearFlags = z.array(
  z.string('Must be a field name').trim().min(1, 'Must be a field name').max(120, 'Must be 120 characters or fewer')
    .refine(isClearFlag, 'Must be a booking field, <segment id>:<segment field>, or *')
    .transform(lowerSegmentId),
  'Must be a list of field names',
).min(1, 'Name at least one field').max(REVIEW_FLAGS_MAX, `At most ${REVIEW_FLAGS_MAX} fields`).optional();

// Ids in a segment list name each stored segment once
function uniqueSegmentIds(changes, ctx) {
  const seen = new Set();
  (changes.segments ?? []).forEach((segment, i) => {
    if (segment.id === undefined) return;
    if (seen.has(segment.id)) ctx.addIssue({ code: 'custom', path: ['segments', i, 'id'], message: 'Each segment only once' });
    seen.add(segment.id);
  });
}

// segments, when sent, replaces the booking's list (the order sets position)
export const UpdateBookingSchema = bookingFields.partial()
  .extend({
    trip_id:     z.guid('Must be a trip id').nullable().optional(),
    segments:    segmentList(SegmentUpdateSchema).optional(),
    clear_flags: clearFlags,
  })
  .refine(changes => Object.keys(changes).length > 0, 'Nothing to change')
  .superRefine(uniqueSegmentIds);

// ── Dev sample data (#616) ────────────────────────────────────────────────────

// DELETE /dev/seed/older-copies: the older copies the owner was shown and confirmed
export const OlderCopiesDeleteSchema = z.object({
  items: z.array(z.object({
    type: z.enum(['blog', 'travel', 'task', 'note', 'snippet', 'bookmark', 'routine', 'trip']),
    id:   z.guid('Must be an item id'),
  }).strict()).min(1, 'Nothing to remove').max(2000, 'Too many items'),
}).strict();

// ── AI lab (#642) ─────────────────────────────────────────────────────────────

// POST /ai-lab/resume: only the session id; it is checked again against the daemon's own list
export const AiLabResumeSchema = z.object({
  session_id: z.string().regex(
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
    'Must be a session id',
  ),
}).strict();

// POST /ai-lab/close: only a tmux window id; it is checked again against the daemon's own list
export const AiLabCloseSchema = z.object({
  window_id: z.string().regex(/^@[0-9]{1,6}$/, 'Must be a tmux window id like @3'),
}).strict();

// ── AI blog nightly drafts (#605) ─────────────────────────────────────────────

// PUT /ai-blog/schedule: the switch and a daily time in UK time. No cron syntax.
export const AiDraftsScheduleSchema = z.object({
  enabled: z.boolean(),
  time:    z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Must be a 24-hour time like 23:59'),
}).strict();

// ── Push notifications (#549). Shape only: utils/push.js validateSubscription
// checks the endpoint (https, allowed push service) and the key lengths.
export const PushSubscribeSchema = z.object({
  endpoint:       z.string(),
  keys:           z.object({ p256dh: z.string(), auth: z.string() }),
  expirationTime: z.any().optional(),
});

export const PushUnsubscribeSchema = z.object({
  endpoint: z.string().min(1),
});

// Any subset of the switches and the summary time (#549 part 3); part 2's
// { loginAlerts } alone still works
export const PushSettingsSchema = z.object({
  loginAlerts:    z.boolean().optional(),
  morningSummary: z.boolean().optional(),
  summaryTime:    z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Must be a time, as HH:MM').optional(),
  taskReminders:  z.boolean().optional(),
  routineEvents:  z.boolean().optional(),
  overdueEvents:  z.boolean().optional(),
  deployResults:  z.boolean().optional(),
  tripBookings:       z.boolean().optional(),
  tripCheckin:        z.boolean().optional(),
  tripUpcoming:       z.boolean().optional(),
  tripMail:           z.boolean().optional(),
  tripSummary:        z.boolean().optional(),
  tripFlightLeadMin:  z.number().int().min(5).max(10080).optional(),
  tripOtherLeadMin:   z.number().int().min(5).max(10080).optional(),
  tripCheckinLeadMin: z.number().int().min(5).max(10080).optional(),
  tripUpcomingDays:   z.number().int().min(1).max(30).optional(),
}).strict().refine(changes => Object.keys(changes).length > 0, 'Nothing to change');
