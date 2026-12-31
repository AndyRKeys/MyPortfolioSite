/**
 * Shared backend constants.
 *
 * Extract magic numbers and config literals here rather than scattering them
 * across route files. Values that are operationally significant or
 * security-sensitive belong either here (as named constants) or in .env
 * (for values that need per-environment tuning at deploy time).
 */

// ── Post excerpts ─────────────────────────────────────────────────────────────

// Characters of body_markdown to return in listing queries. Keeping all
// listing consumers in sync requires a single source of truth (#433).
export const EXCERPT_LENGTH = 300;

// Blog and AI dev blog lists, public and admin (#679): post date first, then the
// newest insert, then id, so rows sharing created_at (one transaction) still sort
// the same way on every load
export const POST_LIST_ORDER = 'COALESCE(post_date, published_at::date, created_at::date) DESC, created_at DESC, id DESC';

// ── Auth ──────────────────────────────────────────────────────────────────────

// Rate-limit windows (milliseconds)
export const EMAIL_RATE_WINDOW_MS   = 60 * 60 * 1000; // 1 hour
export const EMAIL_VERIFY_RATE_WINDOW_MS = 60 * 60 * 1000; // 1 hour
export const PASSKEY_RATE_WINDOW_MS = 60 * 60 * 1000; // 1 hour
export const ACCOUNT_RATE_WINDOW_MS = 60 * 1000;       // 1 minute

// Rate-limit request caps
export const EMAIL_RATE_LIMIT   = 5;  // per EMAIL_RATE_WINDOW_MS — /email/send only
// Separate budget for /email/verify (#581): link clicks and deploy/regression
// probes must not use up the admin's allowance for REQUESTING a link. Tokens
// are random, bcrypt-hashed, single-use and expire in MAGIC_LINK_TTL, so 20/h
// per IP still makes guessing hopeless.
export const EMAIL_VERIFY_RATE_LIMIT = 20; // per EMAIL_VERIFY_RATE_WINDOW_MS
export const PASSKEY_RATE_LIMIT = 10; // per PASSKEY_RATE_WINDOW_MS
export const ACCOUNT_RATE_LIMIT = 60; // per ACCOUNT_RATE_WINDOW_MS

// WebAuthn challenge TTL — how long the browser has to complete a ceremony.
// Read by auth.js INSERT ... NOW() + INTERVAL '...' SQL literals.
export const WEBAUTHN_CHALLENGE_TTL = '5 minutes';

// Magic-link token TTL — security-sensitive: determines how long a stolen link
// is valid. Changing this requires updating auth.js email/verify query too.
export const MAGIC_LINK_TTL = '15 minutes';

// Login security alerts (#684, utils/securityAlerts.js). After a failure alert,
// more failures within the window go into one summary; failure alerts (immediate
// and summaries) are capped per hour. A login from an IP or browser not seen for
// that user in SECURITY_LOGIN_SEEN_DAYS alerts (audit_log keeps 90 days).
export const SECURITY_ALERT_SUMMARY_WINDOW_MS = 15 * 60 * 1000; // 15 minutes
export const SECURITY_ALERT_HOURLY_CAP        = 6;
export const SECURITY_ALERT_WEBHOOK_TIMEOUT_MS = 5 * 1000;
export const SECURITY_LOGIN_SEEN_DAYS         = 90;

// Push notifications (#549, utils/push.js and routes/push.js). Each device is
// sent to in parallel with its own timeout; past PUSH_MAX_DEVICES a new device is
// refused. Payload limits keep well under the push services' 4 KB.
export const PUSH_SEND_TIMEOUT_MS   = 5 * 1000;
export const PUSH_MAX_DEVICES       = 20;
export const PUSH_TITLE_MAX         = 120;
export const PUSH_BODY_MAX          = 1000;
export const PUSH_PAYLOAD_MAX_BYTES = 3000;
export const PUSH_RATE_WINDOW_MS    = 60 * 1000; // 1 minute
export const PUSH_RATE_LIMIT        = 30;

// Push reminders (#549 part 3, utils/reminders.js). A push that reached no device
// is retried on later ticks up to REMINDER_MAX_ATTEMPTS in all; the summary and
// held events catch up for SUMMARY_CATCH_UP_MS after the summary time, same UK day.
export const REMINDER_MAX_ATTEMPTS = 3;
export const REMINDERS_PER_TICK    = 20;
export const SUMMARY_CATCH_UP_MS   = 4 * 60 * 60 * 1000; // 4 hours
export const SUMMARY_TITLES_MAX    = 3;
export const REMINDER_TTL_S        = 3600;
export const SUMMARY_TTL_S         = 4 * 3600;
// Deploy results by push (#549 part 3, utils/deployReportPush.js): bounded well
// inside the deploy's own DEPLOY_REPORT_PUSH_TIMEOUT (30 s) so it never holds the lock.
export const DEPLOY_PUSH_TIMEOUT_MS = 20 * 1000;
export const DEPLOY_PUSH_TTL_S      = 3600;

// ── GitHub ────────────────────────────────────────────────────────────────────

// Repository (owner/name) used by the GitHub activity proxy and scheduler.
// Overridable via the GITHUB_REPO env var so a fork can point at its own repo.
export const GITHUB_REPO = process.env.GITHUB_REPO || 'AndyRKeys/MyPortfolioSite';

// ── CV upload ─────────────────────────────────────────────────────────────────

// Maximum size (bytes) for CV PDF uploads.
export const CV_MAX_FILE_SIZE = 5 * 1024 * 1024; // 5 MB

// Canonical public download filename for the current CV.
export const CV_PUBLIC_FILENAME = 'Andy_Keys_CV.pdf';

// ── Media upload ──────────────────────────────────────────────────────────────

// Maximum size (bytes) for generic media uploads (photos/videos).
// Raised to 1 GB to support DJI Osmo 4K footage (#174).
export const MEDIA_MAX_FILE_SIZE = 1 * 1024 * 1024 * 1024; // 1 GB

// ── Media processing (Sharp + ffmpeg) ─────────────────────────────────────────

// pg-boss job queue name for media processing jobs.
export const MEDIA_JOB_NAME   = 'process-media';

// pg-boss's Postgres schema since the v12 upgrade (#640), and the schema the
// v10 backend used. pg-boss 11+ can't migrate v10's schema (version 24; the
// oldest v12 migrates from is 25), and v10 can't run on a newer one, so v12
// gets a schema of its own and the v10 schema stays as it was: a rollback to a
// v10 build keeps working. pg-boss migrates BOSS_SCHEMA in place from now on.
export const BOSS_SCHEMA                = 'pgboss_v12';
export const BOSS_LEGACY_SCHEMA         = 'pgboss';
export const BOSS_MIN_MIGRATABLE_SCHEMA = 25;

// Sharp output settings for image optimisation.
export const SHARP_FULL_SIZE  = 2400;  // max px on longest side
export const SHARP_THUMB_SIZE = 400;   // thumb width (square crop)
export const SHARP_QUALITY    = 85;    // WebP quality

// Kill an ffmpeg video-thumbnail run that takes longer than this, so a stuck
// process fails the job (pg-boss retries it) instead of holding it until the
// job expires (#634). One frame at 1s takes well under a second normally.
export const FFMPEG_TIMEOUT_MS = 2 * 60 * 1000;

// Allowed MIME types for generic media uploads.
export const MEDIA_ALLOWED_MIME = new Set([
  'image/jpeg', 'image/png', 'image/gif', 'image/webp',
  'video/mp4', 'video/webm', 'video/quicktime',
]);

// On-disk extension for each allowed MIME type. Generated multer filenames
// use this instead of the client-supplied original filename's extension —
// CodeQL (js/path-injection) flags any path built from file.originalname
// that reaches an fs.* call, even where the resulting value could never
// actually contain a path separator; mapping from the already-validated
// MIME type instead severs that taint at the source (#511).
export const MEDIA_EXTENSION_BY_MIME = {
  'image/jpeg':      '.jpg',
  'image/png':       '.png',
  'image/gif':       '.gif',
  'image/webp':      '.webp',
  'video/mp4':       '.mp4',
  'video/webm':      '.webm',
  'video/quicktime': '.mov',
};

// ── Posts / travel rate limits ────────────────────────────────────────────────

export const POSTS_RATE_WINDOW_MS  = 60 * 1000; // 1 minute
export const POSTS_RATE_LIMIT      = 120;

export const TRAVEL_RATE_WINDOW_MS = 60 * 1000; // 1 minute
export const TRAVEL_RATE_LIMIT     = 120;

export const UPLOAD_RATE_WINDOW_MS = 60 * 1000; // 1 minute
export const UPLOAD_RATE_LIMIT     = 30;

export const CV_RATE_WINDOW_MS     = 60 * 1000; // 1 minute
export const CV_RATE_LIMIT         = 30;

// ── Workspace ─────────────────────────────────────────────────────────────────

export const WORKSPACE_RATE_WINDOW_MS = 60 * 1000; // 1 minute
export const WORKSPACE_RATE_LIMIT     = 120;

// Most recently completed tasks shown in the Done list
export const DONE_TASKS_LIMIT = 200;

// ── Deploy / debug / stats / search / audit rate limits ───────────────────────

export const DEPLOY_READ_RATE_WINDOW_MS  = 60 * 1000; // 1 minute
export const DEPLOY_READ_RATE_LIMIT       = 60;

export const DEPLOY_WRITE_RATE_WINDOW_MS = 60 * 1000; // 1 minute
export const DEPLOY_WRITE_RATE_LIMIT      = 10;

// Dev sample data (#616): Add / Remove on the dev Deploy page
export const DEV_SEED_RATE_WINDOW_MS     = 60 * 1000; // 1 minute
export const DEV_SEED_RATE_LIMIT          = 20;

export const DEBUG_RATE_WINDOW_MS        = 60 * 1000; // 1 minute
export const DEBUG_RATE_LIMIT             = 50;

export const STATS_RATE_WINDOW_MS        = 60 * 1000; // 1 minute
export const STATS_RATE_LIMIT             = 60;

export const SEARCH_RATE_WINDOW_MS       = 60 * 1000; // 1 minute
export const SEARCH_RATE_LIMIT            = 60;

export const AUDIT_RATE_WINDOW_MS        = 60 * 1000; // 1 minute
export const AUDIT_RATE_LIMIT             = 120;

// ── Health check ──────────────────────────────────────────────────────────────

// Internal-only endpoint (not proxied by nginx), but still hits the DB — must
// stay rate-limited per CodeQL's js/missing-rate-limiting detector. Docker's
// healthcheck polls every 10s (6 req/min); this leaves generous headroom for
// external monitoring too.
export const HEALTH_RATE_WINDOW_MS = 60 * 1000; // 1 minute
export const HEALTH_RATE_LIMIT     = 60;

// ── AI lab (#642) ─────────────────────────────────────────────────────────────

export const AI_LAB_READ_RATE_WINDOW_MS  = 60 * 1000;      // 1 minute
export const AI_LAB_READ_RATE_LIMIT       = 60;

export const AI_LAB_WRITE_RATE_WINDOW_MS = 10 * 60 * 1000; // 10 minutes
export const AI_LAB_WRITE_RATE_LIMIT      = 10;

// status.json older than this means the host daemon is not running
export const AI_LAB_STATUS_MAX_AGE_MS    = 60 * 1000;      // 1 minute

// GitHub card (#654): open issues and PRs read live from the REST API.
// Cache is shorter with a token (5000 req/h) than without one (60 req/h).
export const AI_LAB_GITHUB_CACHE_MS        = 60 * 1000;      // 1 minute
export const AI_LAB_GITHUB_CACHE_ANON_MS   = 10 * 60 * 1000; // 10 minutes
export const AI_LAB_GITHUB_ISSUE_LIMIT     = 50;
export const AI_LAB_GITHUB_PR_LIMIT        = 30;
// Only the most recently updated PRs get the 3 per-PR detail calls
export const AI_LAB_GITHUB_PR_DETAIL_LIMIT = 10;

// ── Server status (#606, #534)
// Admin Stats page: when a scheduled job's row turns red, and how long the
// storage figures are cached (walking the uploads folder is slow).
export const JOB_BACKUP_MAX_AGE_MS    = 26 * 60 * 60 * 1000; // 26 hours
export const JOB_DEV_CERT_MAX_AGE_MS  = 26 * 60 * 60 * 1000; // 26 hours
export const JOB_LOG_ROTATE_MAX_AGE_MS = 26 * 60 * 60 * 1000; // 26 hours (cron 03:17)
export const JOB_ROUTINES_MAX_AGE_MS   = 26 * 60 * 60 * 1000; // 26 hours (daily, #552)
export const JOB_CONTAINERS_MAX_AGE_MS = 15 * 60 * 1000;      // 15 minutes (cron every 5)
export const JOB_TRIPS_MAIL_MAX_AGE_MS = 20 * 60 * 1000;      // 20 minutes (every 5, #731)
export const JOB_CERT_WARN_DAYS       = 14;

// Server resources on the Stats page (systemStatus.js): the dashboard warns at
// these. A recent boot is only shown, never an alert (Home Assistant alerts on reboots).
export const SYSTEM_CPU_SAMPLE_MS        = 250;                 // CPU use measured over this
export const SYSTEM_MEMORY_ALERT_PERCENT = 90;
export const SYSTEM_SWAP_ALERT_PERCENT   = 50;
export const SYSTEM_LOAD_ALERT_PER_CORE  = 2;                   // 5-minute load ÷ cores
export const SYSTEM_RECENT_BOOT_MS       = 24 * 60 * 60 * 1000; // 24 hours
export const JOB_DAEMON_STALE_MS      = 5 * 60 * 1000;       // 5 minutes
export const JOB_CLOCK_SKEW_MS        = 60 * 1000;           // a time this far ahead is not trusted
export const JOB_CERT_PROBE_TIMEOUT_MS = 5 * 1000;
export const STORAGE_CACHE_MS         = 5 * 60 * 1000;       // 5 minutes

// ── Trips (#731)

// Admin trip and booking routes (routes/trips.js): one budget for reads and writes
export const TRIPS_RATE_WINDOW_MS = 15 * 60 * 1000; // 15 minutes
export const TRIPS_RATE_LIMIT     = 300;
// The Trips mail check (utils/tripMailJob.js): every 5 minutes, reading the
// messages received in the last 30 days (dev and prod each keep their own log)
export const TRIPS_MAIL_CRON          = '*/5 * * * *';
export const TRIPS_MAIL_LOOKBACK_DAYS = 30;
// Check now (routes/tripsMail.js) runs the check: its own budget, which
// applies to the admin JWT too. Read again only marks a row (a run starts only
// when none is going), so it has a looser budget of its own. The Forwarded
// emails list shows the lookback's rows, newest first, at most this many
export const TRIPS_MAIL_RUN_RATE_WINDOW_MS    = 60 * 1000; // 1 minute
export const TRIPS_MAIL_RUN_RATE_LIMIT        = 6;
export const TRIPS_MAIL_REREAD_RATE_WINDOW_MS = 60 * 1000; // 1 minute
export const TRIPS_MAIL_REREAD_RATE_LIMIT     = 60;
export const TRIPS_MAIL_LOG_MAX            = 200;
// Field limits, shared by the schemas (middleware/validate.js) and the pages
export const TRIP_TITLE_MAX = 200;
export const TRIP_NOTES_MAX = 10000;
