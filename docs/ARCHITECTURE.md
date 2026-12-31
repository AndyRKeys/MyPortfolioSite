# Architecture

_Last updated: 2026-12-21_

This document describes the system architecture at a high level — how the pieces fit together, the request flow, and the overall design. Read this to understand the "big picture" before diving into code.

---

## System Diagram

```text
┌─────────────────────────────────────────────────────────────────┐
│                         Browser                                  │
│                  (user visits andykeys.me)                      │
└────────────────────┬────────────────────────────────────────────┘
                     │ HTTPS :443
                     │
        ┌────────────▼────────────┐
        │     Nginx Reverse       │
        │   Proxy + Static Files  │
        │  (Listens on :80, :443) │
        └────────────┬────────────┘
                     │
         ┌───────────┴──────────┐
         │                      │
    (/api/*)            (everything else)
         │                      │
         │                      ▼
         │         ┌──────────────────────┐
         │         │   Static HTML/CSS/JS │
         │         │ (public folders only)│
         │         │                      │
         │         └──────────────────────┘
         │
         ▼
    ┌────────────────────────┐
    │  Node.js/Express       │
    │   Backend API          │
    │  (Internal port)       │
    └────────────┬───────────┘
                 │
         ┌───────┴────────┐
         │                │
         ▼                ▼
    ┌─────────────┐  ┌──────────────┐
    │ PostgreSQL  │  │ /app/uploads │
    │ Database    │  │ (volume)     │
    │             │  │              │
    │ Posts,      │  │ CVs,         │
    │ users,      │  │ photos,      │
    │ auth tokens │  │ media        │
    └─────────────┘  └──────────────┘
```

---

## Request Flow

### Public page load (e.g., user visits `/blog/index.html`)

1. Browser requests `https://andykeys.me/blog/index.html`
2. Nginx receives request on :443 (HTTPS)
3. Nginx returns static file `blog/index.html` (+ CSS, JS)
4. Browser parses HTML, finds `<script type="module">` for `resources/js/blog.js`
5. Browser loads and executes `blog.js` (ES module)
6. `blog.js` calls `fetch('/api/posts')` to load blog posts
7. Request goes back to Nginx → proxy to Node backend
8. Backend returns JSON → browser renders posts

### API call (public, no auth)

1. Frontend JS calls `fetch('/api/posts')` (or similar)
2. Nginx routes `/api/*` to Node backend (removes `/api` prefix)
3. Backend receives request for `/posts`
4. Route handler queries database, returns JSON
5. Frontend receives JSON, updates DOM

### API call (auth-required)

1. Frontend JS includes JWT in header: `Authorization: Bearer <token>`
2. Nginx proxies request to backend (headers preserved)
3. Backend middleware validates JWT
4. If valid: route executes, returns response
5. If invalid: backend returns `401 Unauthorized`

---

## File & Folder Organization

### Top-level directories

```text
MyPortfolioSite/
├── index.html                ← Homepage
├── manifest.webmanifest      ← Installable app manifest (#549)
├── sw.js                     ← Service worker; cache rules in resources/js/sw-rules.js (#549)
├── offline.html              ← Shown by the service worker offline (#549)
├── admin/, blog/, travel/, ai-blog/, github/, search/, login/, setup/, privacy/  ← Page folders
├── resources/                ← Shared CSS, JS, images, vendored libraries
├── backend/                  ← Node.js/Express application
├── docs/                     ← Documentation (you are here)
├── scripts/                  ← Deployment, dev utilities, tests
├── uploads/                  ← Local Docker dev only; servers use a Docker volume
├── docker-compose.yml        ← Server stack (dev and prod)
├── docker-compose.local.yml  ← Local dev stack
├── README.md                 ← Project overview, setup, branching
└── CLAUDE.md                 ← AI pair programmer instructions
```

### Backend structure

```text
backend/
├── server.js               ← Startup: env validation, migrations, listen, shutdown
├── app.js                  ← Express app: middleware and route registration
├── scheduler.js            ← Nightly AI blog drafts (switch and time in app_settings, #605; commits from origin/dev via utils/aiDraftsCommits.js, #682; Draft now button and real Day N numbers, #696); also registers the Workspace routines job (utils/routinesJob.js, #552) and the every-minute push reminders tick (utils/remindersJob.js, #549)
├── routes/
│   ├── auth.js             ← WebAuthn, JWT, magic links (complex)
│   ├── posts.js            ← Blog CRUD
│   ├── travel.js           ← Travel CRUD, bulk photos, import
│   ├── ai-blog.js          ← AI dev blog CRUD, generation (a job the page polls, #703), nightly drafts schedule and Draft now (#696)
│   ├── contact.js          ← Contact form with email
│   ├── deploy.js           ← Queue deploys and rollbacks, status, log stream
│   ├── upload.js           ← Photo and video upload, processing status
│   ├── cv.js               ← CV upload, versions, download
│   ├── stats.js            ← Visit counters and metrics
│   ├── search.js           ← Full-text search
│   ├── github.js           ← GitHub activity proxy
│   ├── audit.js            ← Admin activity log
│   ├── ai-lab.js           ← AI Lab: wake/new/resume/close/kill Claude on the host via the queue folder (#642)
│   ├── debug.js            ← Client error and CSP reports
│   ├── workspace/          ← Admin Workspace: tasks, notes, snippets, bookmarks, routines, shared tags, counts
│   └── health.js           ← Health check
├── middleware/             ← Auth, validation, rate limiting, caching, metrics, errors
├── workers/
│   └── mediaProcessor.js   ← Background image/video processing (pg-boss)
├── db/
│   ├── schema.sql          ← Canonical schema (idempotent)
│   ├── migrate.js          ← Migration runner, runs on boot
│   └── migrations/         ← Numbered SQL migrations
├── utils/                  ← Logger, email, audit, deploy queue, constants, etc.
│   ├── securityAlerts.js   ← Login security alerts (#684): decisions, flood control, webhook → email
│   ├── webhookUrl.js       ← SECURITY_WEBHOOK_URL rule (https, or http for a LAN host)
│   ├── reminders.js        ← Task reminders, the morning summary and held events (#549), each sent once via notification_sends
│   └── deployReportPush.js ← The deploy result push (#549), run by scripts/send-deploy-push.js after the deploy email
├── tests/                  ← Vitest suite and Playwright specs (tests/e2e/)
├── package.json            ← Dependencies and scripts
├── Dockerfile              ← Docker image definition
└── .dockerignore           ← Keeps host node_modules, .env files, test output out of the image (#752)
```

### Frontend structure

```text
resources/
├── js/                     ← JavaScript ES modules
│   ├── config.js           ← API_BASE, dev-environment detection
│   ├── script.js           ← Homepage only (GitHub widget, contact form, visit counter)
│   ├── blog.js, blog-post.js        ← Blog listing and post pages (post pages share utils/postDetailPage.js)
│   ├── travel.js, travel-post.js    ← Travel listing and post pages
│   ├── ai-blog.js, ai-blog-post.js  ← AI dev blog pages
│   ├── github.js, search.js, login.js  ← One file per page
│   ├── error-logger.js     ← Reports browser errors to the backend
│   ├── auth-utils.js       ← isAdminSession(), shared auth logic
│   ├── admin.js            ← Admin dashboard entry point
│   ├── admin-*-page.js     ← Entry point for each other admin page
│   ├── admin/
│   │   ├── posts.js        ← Blog post CRUD
│   │   ├── travel.js       ← Travel memory CRUD, geocoding, EXIF, map
│   │   ├── ai-blog.js      ← AI dev blog CRUD and generation
│   │   ├── deploy.js       ← Deployment console
│   │   ├── ai-lab.js       ← AI Lab: Wake and Resume Claude (#642)
│   │   ├── cv.js           ← CV upload and versions
│   │   ├── activity.js     ← Audit log view
│   │   ├── auth.js         ← Auth session handling
│   │   ├── passkeys.js     ← Passkey management
│   │   ├── stats.js        ← Visit/error stats
│   │   └── workspace/      ← Tasks, notes (Markdown preview), snippets, bookmarks, routines, tags, Due now list
│   ├── darkmode.js, nav.js ← Theme and navigation toggles
│   └── utils/              ← html.js, date.js, dom.js, lightbox.js, messenger.js, stats.js,
│                             postDetailPage.js (shared loader for the blog, AI blog and travel post pages)
├── css/
│   ├── normalize.css, reset.css
│   └── styles.css          ← All styling (button variants, layout, theme)
├── vendor/                 ← Self-hosted third-party libraries (#564)
└── img/                    ← Images
```

### HTML pages

```text
Served as static files by Nginx:
├── index.html                  ← Homepage
├── blog/, blog/post/           ← Blog listing and post
├── travel/, travel/post/       ← Travel listing (map, cards, timeline) and post
├── ai-blog/, ai-blog/post/     ← AI dev blog listing and post
├── github/                     ← GitHub activity
├── search/                     ← Site search
├── login/                      ← Login page (passkey + magic link)
├── privacy/                    ← Privacy notice (#717)
├── setup/                      ← Retired setup page (#282)
└── admin/                      ← index, posts, travel, ai-blog, media, deploy,
                                  ai-lab, stats, activity, settings, workspace/ (index, tasks, notes, snippets, bookmarks, routines)
```

---

## Data Flow: Adding a Blog Post

As an example of how the system works end-to-end:

1. **User (admin) visits `/admin/posts.html`** in browser
2. Browser loads `admin-posts-page.js` (entry point), which imports feature modules from `admin/`
3. User fills out blog post form, clicks "Publish"
4. `admin/posts.js` calls `fetch('/api/posts', { method: 'POST', body: { title, date, content, ... } })`
5. Request includes JWT in `Authorization` header
6. Nginx routes to backend
7. Backend middleware validates JWT
8. `/api/posts` route handler validates form fields
9. Route handler inserts into `posts` table (via parameterised SQL)
10. Database returns the new post ID
11. Backend returns `{ id, title, ... }` as JSON response
12. Frontend receives response, shows success message
13. User visits `/blog/index.html` to verify post appears
14. `blog.js` calls `fetch('/api/posts')`
15. Backend queries database, returns all published posts
16. Frontend renders posts on the page

---

## Key Design Decisions

### Why no build step?

- Frontend is vanilla JS with ES modules — no transpilation needed
- Faster iteration: change code, refresh browser, see the result
- Better for AI-assisted development: code is immediately readable without build tool knowledge
- Trade-off: larger file sizes on the wire (but Nginx handles gzipping)

### Why vanilla JS only?

- jQuery fully removed (#176 admin panel, #385 public pages)
- All JS is now vanilla ES modules — no global `$` dependency
- Consistent DOM APIs throughout the codebase

### How does the installable app work? (#549)

- `manifest.webmanifest` makes the site installable (scope `/`, opens on `/admin/`); every page links it, with `resources/js/pwa.js`, which registers `sw.js` and keeps the install prompt to the **Install app** button on the admin's Settings → This device card
- `sw.js` (a classic worker) follows the rules in `resources/js/sw-rules.js`: public pages and the public post/travel/AI blog reads are cached for offline, admin pages and anything sent with a login never are. nginx writes the deploy commit into `sw.js`, so each deploy gets a fresh cache. Details: `docs/SECURITY.md` → Service worker cache
- Push notifications (#549): the admin's Settings page (`resources/js/admin/push.js`, helpers in `resources/js/utils/push.js`) subscribes the browser with the site's VAPID public key and registers it through `/api/push/*` (`backend/routes/push.js`, table `push_subscriptions`). `backend/utils/push.js` checks each endpoint against the push-service allow-list and sends to every device in parallel. `sw.js` loads `resources/js/sw-push.js` to show each push and open its page on a tap, through `resources/js/safe-path.js` (the same check the login page uses for `?next=`)
- Login alert delivery (#684, #549): `securityAlerts.js` formats an alert once, then sends push (`pushAlert`, behind the Login alerts switch in `app_settings`) and the webhook in parallel; email goes only if neither delivered. The outcome per channel is kept in `app_settings` for the Stats Security row
- Reminders and the morning summary (#549 part 3): `utils/remindersJob.js` ticks every minute (Europe/London) and calls `utils/reminders.js`. Each send is first claimed in `notification_sends` (`utils/notificationSends.js`, one row per kind, task and day) in one statement, so it goes out at most once however many ticks or backends run; failures retry up to 3 attempts. The routines job queues a `routine-task` event per task it makes, held until the summary time. Switches and the summary time are in `app_settings` (`utils/pushSettings.js`)
- Deploy results (#549 part 3): the deploy's report step (`scripts/deploy/deploy-lib-report.sh`) runs `backend/scripts/send-deploy-push.js` in the backend container right after the email, with the same report on stdin; it never changes the deploy's result
- These three root files are single-file mounts in both compose files, like `index.html`

### How is the admin panel organised?

- `admin/index.html` is the dashboard; each area (posts, travel, deploy, stats…) has its own page
- Each page has a thin entry point, and the logic lives in per-feature modules in `resources/js/admin/` (#175)

### Why parameterised SQL everywhere?

- Prevents SQL injection attacks
- Clear and testable code
- Non-negotiable requirement for security

### Why JWT + passkeys instead of OAuth?

- No third-party auth service dependency
- Passkeys (WebAuthn) are hardware-bound — stronger than passwords
- Simpler architecture, full control over the auth flow

---

## Critical Paths & Bottlenecks

| Component | Risk | Impact | Mitigation |
|-----------|------|--------|-----------|
| `resources/js/admin/travel.js` | Largest admin module (~950 lines); geocoding, EXIF, map | All travel admin features break if incorrectly modified | Read full file before editing; test travel CRUD + map flows |
| `auth.js` | Complex WebAuthn + JWT state machine | Auth bugs have security implications | High test coverage, careful code review |
| PostgreSQL (single instance) | No replication; daily backups stay on the same server | Data loss if the server disk fails | Offsite sync not configured — see `BACKUP.md` |
| Uploaded media (Docker volume) | Daily backups stay on the same server | Files lost if the server disk fails | Nightly archive (#592); offsite sync not configured — see `BACKUP.md` |
| Nginx reverse proxy | Single point of failure | If Nginx breaks, entire site is down | Keep Nginx config simple and tested |
| Docker Compose (process supervision) | Restarts crashed containers without alerting | Crashes not always obvious | Health checks; container logs |

---

## Deployment Pipeline

```text
Feature branch
    ↓
Deploy the branch to the dev server (dev-deploy.ps1) and test
    ↓
PR to `dev` → review → merge
    ↓
Release branch `release/YYYY-MM-DD` → PR to `main` → review → merge
    ↓
prod-deploy.ps1 (or the admin deploy console, if the deploy daemon is running)
    ↓
Pre-flight checks → rebuild containers → health check
    ↓
Vitest, browser and regression tests (automatic rollback on failure)
    ↓
LIVE (or FAILED / ROLLED BACK) → deploy email and deploy push (#689, #549)
```

---

## See Also

- `INFRASTRUCTURE.md` — server locations, service names, operational procedures
- `SECURITY.md` — auth model, threat model, what is protected
- `docs/DATABASE.md` — full schema reference
- `docs/STYLE_GUIDE.md` — code patterns, naming conventions
- `docs/TESTING.md` — test suite structure, how to run tests
