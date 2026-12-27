import { z } from 'zod';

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

// ── Dev sample data (#616) ────────────────────────────────────────────────────

// DELETE /dev/seed/older-copies: the older copies the owner was shown and confirmed
export const OlderCopiesDeleteSchema = z.object({
  items: z.array(z.object({
    type: z.enum(['blog', 'travel', 'task', 'note', 'snippet', 'bookmark', 'routine']),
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
}).strict().refine(changes => Object.keys(changes).length > 0, 'Nothing to change');
