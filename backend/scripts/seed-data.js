/**
 * The dev sample data (#616): the one list that the Deploy page's "Add sample
 * data", scripts/dev/seed-dev-data.sh, Seed-DevData.ps1 and `deploy.sh --seed`
 * all add, and that "Remove sample data" removes. utils/devSeed.js does the
 * adding and removing; this file is data only.
 *
 * Each item goes through the same validation as the admin API (the create
 * schemas in middleware/validate.js), so a sample can't hold anything the
 * admin pages couldn't. Titles are how "already there" is decided when adding,
 * so keep them unique within their type.
 *
 * Moved here from seed-dev-data.sh (posts and travel), seed-workspace.js
 * (tasks) and seed-workspace-notes.js (notes). The commented-out alternatives
 * the old seed-dev-data.sh carried (DECISION 1A, 2A) are in git history:
 *   git show 4c7cb7d:scripts/dev/seed-dev-data.sh
 */

// 15 published blog posts, 3 drafts
export const BLOG_POSTS = [
  {
    title: 'Building a Portfolio with Node and Postgres',
    post_date: '2026-05-01',
    publish: true,
    body_markdown: `## Getting started

Every developer needs a portfolio. Mine started as a simple static site and grew into a full-stack project with a Node.js backend, PostgreSQL database, and passkey authentication.

## The stack

- **Frontend**: Vanilla HTML/CSS/JS — no framework
- **Backend**: Node.js with Express
- **Database**: PostgreSQL
- **Auth**: WebAuthn passkeys
- **Hosting**: Raspberry Pi 3

## Why a Pi?

Running on a Pi keeps costs near zero, teaches real server management, and is a great conversation starter.

## What I learned

Schema design matters early. I went through two migrations in the first month — posts started as two separate tables before I unified them. Every query is parameterised—no SQL injection vulnerabilities here. Authentication uses WebAuthn (passkeys) and JWT tokens, because passwords are outdated.

## What's next?

The site is a living project. As I build new features, I'll document the journey here. From security hardening to infrastructure decisions, every step is intentional.`,
  },
  {
    title: 'Why I Chose Passkeys Over Passwords',
    post_date: '2026-04-18',
    publish: true,
    body_markdown: `## The problem with passwords

Passwords are the worst authentication method we collectively agreed to use. They get reused, leaked, phished, and forgotten.

## Enter WebAuthn

WebAuthn lets users authenticate with device biometrics or a PIN. No password stored server-side — just a public key and a challenge-response.

## The implementation

I used \`@simplewebauthn/server\` on the Node backend and \`@simplewebauthn/browser\` on the frontend. The hardest part was managing the challenge session between registration start and finish without a session store.

## The result

Log in with Touch ID or Windows Hello. No passwords, no reset emails, no breaches.`,
  },
  {
    title: 'Markdown Rendering Without a Build Step',
    post_date: '2026-05-01',
    publish: true,
    body_markdown: `## The constraint

I wanted Markdown in blog posts but refused to add a build pipeline. Everything had to work with a plain \`<script>\` tag.

## The solution

\`marked.js\` loads as an ES module from a CDN. The blog post page fetches the raw Markdown from the API and renders it client-side.

## The trade-off

Client-side rendering means the content is not in the initial HTML, so search engine indexing is degraded. Acceptable for a personal portfolio — if it were a public blog I'd add server-side rendering.`,
  },
  {
    title: 'Building a Travel Memory Archive',
    post_date: '2026-05-03',
    publish: true,
    body_markdown: `# Building a Travel Memory Archive

Travel creates memories. A simple blog post can't capture the feeling of a place. So I built a travel feature that combines location, photos, timeline, and an interactive map.

## What you can do

- **Add a trip** — title, date, location (auto-geocoded), notes, and photos
- **Coordinate steppers** — adjust latitude/longitude with tiny buttons (0.000001 degree precision)
- **Geocode confirmation map** — see your marker on Leaflet before publishing
- **Timeline view** — sorted by date, with a visual timeline on the blog page
- **Lightbox gallery** — click photos to expand, swipe to navigate

## Technical highlights

- Leaflet.js for the interactive map (open-source, lightweight)
- Custom coordinate stepper UI — hold the button to keep adjusting
- Multi-file upload with validation (photos, videos)
- Separate storage from blog posts (both use the same \`posts\` table with a \`post_type\` column)

## Why it matters

Travel memories deserve more than a text dump. This feature celebrates the places you've been and the moments you've captured.`,
  },
  {
    title: 'The Admin Dashboard: CRUD for a One-Person Team',
    post_date: '2026-05-04',
    publish: true,
    body_markdown: `# The Admin Dashboard: CRUD for a One-Person Team

Managing a blog, travel memories, CV uploads, and deployments from one interface—that's the admin dashboard. At 18KB of JavaScript, it's monolithic, but it works.

## Features

- **Blog posts** — create, edit, publish, draft, or delete
- **Travel memories** — same CRUD, plus geocoding and photo upload
- **CV manager** — upload a PDF, auto-scanned for private info (phone numbers, postcodes, emails)
- **Deployment console** — deploy latest code, rollback to a previous commit, view logs
- **Site stats** — visitor counts by page
- **Passkey management** — add/remove signing devices
- **Private notes** — saved to browser localStorage (not sent to server)

## Why it's monolithic

Three factors drive the size: multiple post types with different form layouts, form state across edit/create/publish/draft flows, and deployment controls with real-time polling. Refactoring into smaller modules would help — that's a future improvement.

## Security

Only authenticated users can access the dashboard. JWT is required. CV uploads are validated server-side before storage.`,
  },
  {
    title: 'Security First: Content Security Policy and Hardening',
    post_date: '2026-05-05',
    publish: true,
    body_markdown: `# Security First: Content Security Policy and Hardening

A portfolio that handles authentication and uploads needs serious security. Here's what I implemented.

## Content Security Policy (CSP)

CSP tells the browser what resources are allowed to load. Mine is strict:

\`\`\`
default-src 'self'
script-src 'self'
style-src 'self' 'unsafe-inline' https://fonts.googleapis.com
font-src 'self' https://fonts.gstatic.com
img-src 'self' data: https://*.tile.openstreetmap.org
connect-src 'self' http://localhost:8080
frame-ancestors 'none'
\`\`\`

- No inline scripts (all extracted to external files)
- Only whitelisted CDNs for libraries
- No framing (prevents clickjacking)
- Strict referrer policy

## Other headers

- **X-Content-Type-Options: nosniff** — prevent MIME-type sniffing
- **X-Frame-Options: DENY** — no clickjacking
- **Referrer-Policy: strict-origin-when-cross-origin** — privacy-conscious

## Input validation

Every form input is validated server-side. No trusting the client. SQL queries use parameterised statements—no concatenation, ever.

## File uploads

CV files are scanned for phone numbers, UK postcodes, and email addresses. If found, the upload is rejected with a message asking the user to redact.

## What's left

No system is 100% secure. But these measures stop the most common attacks.`,
  },
  {
    title: 'One Source of Truth for Security Headers',
    post_date: '2026-05-15',
    publish: true,
    body_markdown: `## Three configs, three policies

Local, dev, and prod each had their own nginx config — and each had drifted to a slightly different Content-Security-Policy. Dev was missing the CDN that serves the WebAuthn library, which silently blocked passkeys. Classic copy-paste divergence.

## The consolidation

All CSP and security headers now live in a single \`nginx-security-headers.conf\` snippet that every environment includes. One place to change, no drift.

## A nasty sub-bug

The CSP had been written across multiple lines for readability. nginx bakes literal newlines into the header value, which truncates it on the wire — so the policy silently evaluated to almost nothing. Reformatting to a single line fixed it. Readability now lives in the comment block above the directive instead.

## Plus: self-hosted error tracking

While in there I added a lightweight error logger — uncaught errors, promise rejections, and CSP violations get POSTed to a backend route and logged to the container. No external service, full visibility.

## Lesson

Duplicated configuration is a bug waiting for the moment you forget one copy.`,
  },
  {
    title: 'Docker & Nginx: Local Dev That Mirrors Production',
    post_date: '2026-05-06',
    publish: true,
    body_markdown: `# Docker & Nginx: Local Dev That Mirrors Production

What works locally might not work in production. So I containerised everything—backend, database, reverse proxy—in Docker Compose.

## The setup

\`docker-compose.yml\` defines three services:
- **postgres** — PostgreSQL database
- **backend** — Node.js/Express app on port 8080 (internal)
- **nginx** — reverse proxy on port 80/443 (localhost) or 3001 (dev server)

## Why Nginx?

The backend shouldn't serve static files. Nginx does that. It serves HTML/CSS/JS from the repo root, proxies \`/api/*\` to the backend (stripping the prefix), enforces security headers, and handles HTTPS in production.

## Local vs. production

**Local** (\`nginx-local.conf.template\`): HTTP only, \`connect-src 'self' http://localhost:8080\`.

**Production** (\`nginx-portfolio.conf.template\`): HTTPS with Let's Encrypt certs, \`connect-src 'self' http://127.0.0.1:8080\`, larger upload limit (25MB for multer).

## The .env file

Secrets stay out of git. \`.env\` (not in repo) defines \`DATABASE_URL\`, \`JWT_SECRET\`, and \`SMTP_*\`. Docker Compose reads from \`.env\` automatically.`,
  },
  {
    title: 'A LAN-Only HTTPS Dev Environment',
    post_date: '2026-05-11',
    publish: true,
    body_markdown: `## Why dev needs HTTPS

WebAuthn passkeys only work over a secure context. A plain-HTTP dev server can't exercise the single most important auth flow on the site, so dev needed real HTTPS — not just localhost.

## The setup

A second Docker Compose stack runs on the Ubuntu box, LAN-only on port 3001, behind nginx with a self-signed certificate. A deploy script handles cert generation, env validation, health checks, and automatic rollback to the last-good commit if a deploy fails.

## Self-signed, but real

The browser still warns about the self-signed cert, but the connection is genuinely TLS — enough for passkeys to work and for the dev environment to mirror prod's security model.

## Takeaway

Dev should be as close to prod as you can afford. The closer it is, the fewer surprises ship.`,
  },
  {
    title: 'CI/CD and Deployment: From Dev to Raspberry Pi',
    post_date: '2026-05-07',
    publish: true,
    body_markdown: `# CI/CD and Deployment: From Dev to Raspberry Pi

The site lives on a Raspberry Pi. Updating it shouldn't require SSH and manual commands. So I built a deployment system.

## The pipeline

1. **Git push** to \`dev\` or \`main\` on GitHub
2. **Admin dashboard** shows deployment status (commits ahead, last deployed SHA)
3. **Deploy button** pulls latest code, rebuilds Docker images, restarts services
4. **Health check** polls \`/api/health\` until the backend is ready
5. **Rollback** can revert to any previous commit in 30 seconds

## How it works

- \`scripts/deploy/prod-deploy.sh\` — SSH into the Pi, pull latest, rebuild, health-check
- \`scripts/config/nginx-portfolio.conf.template\` — rendered with envsubst before deploying
- PM2 (on Pi) or Docker Compose (locally) keeps services running

## Why this matters

Zero-downtime updates. Rollback on failure. No manual intervention. The site stays live.

## What's next?

Moving the Pi to an Ubuntu Server gaming PC. Same deployment script, bigger hardware.`,
  },
  {
    title: 'Migrating Infrastructure: Raspberry Pi to Ubuntu Server',
    post_date: '2026-05-09',
    publish: true,
    body_markdown: `# Migrating Infrastructure: Raspberry Pi to Ubuntu Server

The Raspberry Pi served well for a hobby project. But with better hardware comes better possibilities: faster builds, more RAM, room to grow.

## The challenge
- **Dual environment** — run the \`dev\` branch on the new server alongside production
- **Same playbook** — the deployment script should work on both machines

## The solution

**Two compose stacks:**
- \`docker-compose.yml\` — production (port 80/443)
- \`docker-compose.yml\` — development (port 3001, LAN-only)

Each has its own PostgreSQL database (\`portfolio_prod\` vs \`portfolio_dev\`) and nginx instance (\`nginx\` port 443 vs port 3001). Both use the same \`docker-compose.yml\` with identical service names (\`backend\`, \`postgres\`, \`nginx\`) — environment isolation comes from \`COMPOSE_PROJECT_NAME\` and \`.env\` overrides, not service renaming.

## LAN-only access

The dev server is only reachable on the local network. UFW firewall rules restrict access.

## Benefits

- Test new features on real hardware before merging to \`main\`
- Two separate databases (can't accidentally corrupt production)
- Deployment script handles both environments
- Easy to add more instances (staging, etc.) later`,
  },
  {
    title: 'The WebAuthn Gotcha — Passkeys Need a Real Hostname',
    post_date: '2026-05-14',
    publish: true,
    body_markdown: `## The error

\`'rp.id' cannot be used with the current origin\`

This appeared the moment I tried to register a passkey on the new dev server, and only there — localhost and prod were fine.

## The cause

The dev setup used the server's LAN IP as the WebAuthn Relying Party ID. The WebAuthn spec rejects IP-address RP IDs outright: an IP has no registrable domain, so the browser refuses before the ceremony even starts. The dev config could never have worked.

## The fix

Give dev a real hostname (e.g. \`dev.example.com\`) pointed at the LAN IP via a hosts-file entry or LAN DNS. The RP ID, the origin, and the certificate SAN all have to agree on that hostname. I also added deploy-time validation that rejects an IP in the RP ID with an actionable message, so this can't silently regress.

## Lesson

When a spec says "domain name," it means it. An IP literal is not a shortcut.`,
  },
  {
    title: 'AI-Assisted Development Workflow',
    post_date: '2026-05-05',
    publish: false,
    body_markdown: `## Work in progress

This post covers how I use Claude as a pair programmer — creating GitHub issues, writing implementation plans, and raising PRs for review.

## Key points

- AI creates issues and plans before writing code
- All PRs include a detailed test plan
- Human reviews every merge to dev

_TODO: add more detail on the branching strategy_`,
  },
  {
    title: 'Lessons from Building Auth from Scratch',
    post_date: '2026-05-04',
    publish: false,
    body_markdown: `## Why not just use Auth0?

Cost and control. For a personal project, a managed auth service is overkill.

## What I built

- Magic link email login (nodemailer + signed tokens)
- WebAuthn passkey registration and authentication
- JWT session tokens with short expiry

_TODO: expand section on challenge storage_`,
  },
  {
    title: 'Rate Limiting Without Redis',
    post_date: '2026-05-02',
    publish: false,
    body_markdown: `## The requirement

Prevent spam on the contact form without adding infrastructure.

## The approach

A \`rate_limits\` table in Postgres with one row per IP. An upsert increments the counter within the current time window and resets it when the window expires.

_TODO: add code snippet_`,
  },
  {
    title: 'One Deploy Script for Dev and Prod',
    post_date: '2026-05-25',
    publish: true,
    body_markdown: `# One Deploy Script for Dev and Prod

For a while the project had two deploy scripts: \`dev-deploy.sh\` and \`prod-deploy.sh\`. They started as copies of each other and drifted. A fix applied to one would quietly not exist in the other — the kind of bug that only surfaces when you need the other environment most.

## The consolidation

Both scripts merged into a single \`deploy.sh --env dev|prod\`. Environment-specific behaviour is gated by feature flags inside one file:

\`\`\`bash
bash scripts/deploy/deploy.sh --env dev   # deploys the dev stack
bash scripts/deploy/deploy.sh --env prod  # deploys the prod stack
\`\`\`

The PowerShell wrappers (\`dev-deploy.ps1\`, \`prod-deploy.ps1\`) became thin pass-throughs — they SSH into the server and call the unified script with the right flag.

## What the script does

Both environments share the same phases:

1. **Validate** — check required env vars, reject an IP in the WebAuthn RP ID
2. **Update** — pull the target branch, verify the checkout
3. **Build** — \`docker compose build\`, prune old images
4. **Deploy** — \`docker compose up -d\`, wait for health check
5. **Test** — run the Vitest suite, CSP scan, E2E CRUD tests, regression suite
6. **Report** — structured summary with pass/fail counts per phase
7. **Rollback** — if any hard-fail phase errors, revert to the previous commit and redeploy

Dev gets an extra step: generate self-signed certs if they don't exist (prod uses Let's Encrypt).

## Why it matters

Two codebases means two places to maintain, two places to forget, two sets of bugs. One script with a flag means fixes apply everywhere. The deploy report format is now identical for both environments — the same CI checks, the same structured output, the same rollback logic.

## The payoff

Since the consolidation, deploys to both environments have been smooth. The test suite runs identically on dev and prod, which means regressions surface on dev before they ever reach production.`,
  },
  {
    title: 'Splitting the Admin Panel into Modules',
    post_date: '2026-05-26',
    publish: true,
    body_markdown: `# Splitting the Admin Panel into Modules

The admin panel started as a single 1,173-line JavaScript file. It worked, but reasoning about it — and editing it without breaking something — took longer than it should. So I split it up.

## What changed

\`admin.js\` is now a thin entry point (~20 lines) that imports and initialises eight focused modules:

| Module | Responsibility |
|---|---|
| \`posts.js\` | Blog post CRUD, draft/publish state |
| \`travel.js\` | Travel memory CRUD, geocoding, EXIF, map |
| \`deploy.js\` | Deployment console, rollback, log polling |
| \`cv.js\` | CV upload and file browser |
| \`auth.js\` | Session management, magic link |
| \`passkeys.js\` | Register and remove passkeys |
| \`stats.js\` | Site visit statistics |
| \`notes.js\` | Private local notes |

I also removed jQuery from the admin panel entirely — everything is now vanilla DOM APIs and \`fetch\`. No behaviour change, but one less dependency and no more framework ambiguity.

## Why it matters

When a file is 1,173 lines, an AI pair programmer has to load the whole thing to find the 20 lines relevant to a bug. With per-feature modules, a targeted edit stays targeted. It also makes it obvious where new functionality belongs.

## The unified date field

As part of the same release I cleaned up a naming inconsistency that had been bothering me: the travel date was called \`visit_date\` in some places and \`post_date\` in others. It's now consistently \`post_date\` throughout — backend routes, middleware schemas, frontend JS, and tests.

## Testing

The refactor shipped with a new Puppeteer E2E test (\`test-admin-e2e.js\`) that runs on every deploy: authenticated blog create/delete, travel create/delete, and a deploy panel smoke check. One false-failure edge case — 401 errors from the unauthenticated page load accumulating before the token was injected — took a single \`consoleErrors.length = 0\` to fix.

## Takeaway

Splitting a module is rarely urgent. But when it's done, the next change is noticeably easier.`,
  },
  {
    title: 'Migrating Email to Outlook OAuth2',
    post_date: '2026-05-15',
    publish: true,
    body_markdown: `# Migrating Email to Outlook OAuth2

Microsoft disabled SMTP basic authentication on Outlook accounts. Overnight, the magic-link login and contact form stopped sending: \`535 5.7.139 Authentication unsuccessful, basic authentication is disabled\`. Time to move to OAuth2.

## The wrong turns

The migration was a tour of every way OAuth2 can go sideways:

- **Wrong Azure section.** I started in *Expose an API* (for apps that *are* an API). Email sending needs *API permissions* instead.
- **Wrong scope.** The first token script requested \`https://outlook.office365.com/.default\` — Azure rejected it with \`invalid_scope\`. The correct scope is \`https://graph.microsoft.com/Mail.Send\`.
- **Wrong endpoint.** A personal \`outlook.com\` account can't use the \`/common/\` token endpoint — it needs \`/consumers/\`.
- **Wrong transport.** \`nodemailer\`'s SMTP OAuth2 wants a token scoped for \`smtp.office365.com\`, but my refresh token was scoped for Graph. Different resources, can't mix.

## The fix that worked

Drop SMTP entirely. Exchange the refresh token for a Graph access token and POST straight to \`https://graph.microsoft.com/v1.0/me/sendMail\`. One delegated \`Mail.Send\` permission, a one-time browser consent to capture a long-lived refresh token, and the backend sends mail silently forever after.

## The infrastructure gotcha

Even with correct code, emails failed — because the \`OUTLOOK_*\` variables were in \`.env\` but never passed through \`docker-compose\` to the container. And a tangle of orphaned containers from an old service rename meant my tests were hitting *stale code* the whole time. Lesson: when debugging "impossible" behaviour, verify *which container* is actually serving the request.

## The payoff

Working OAuth2 email, plus a confirmed rate limiter (the \`429\` that finally proved requests were reaching the new code). No more basic-auth dependency, and the refresh token never expires unless unused for 90 days.`,
  },
];

// 6 published travel memories with coordinates, 2 drafts
export const TRAVEL_MEMORIES = [
  {
    title: 'London — Spring 2025',
    location: 'London, United Kingdom',
    lat: 51.5074,
    lng: -0.1278,
    post_date: '2025-04-12',
    publish: true,
    notes: `## First trip to London

Spent a long weekend exploring South Bank, Borough Market, and Shoreditch. The city is enormous — you could spend a month here and still find new streets.

Highlights:
- Borough Market on a Saturday morning
- Tate Modern
- Walking across Millennium Bridge at dusk

The weather was surprisingly decent for April.`,
  },
  {
    title: 'Paris — A Weekend Escape',
    location: 'Paris, France',
    lat: 48.8566,
    lng: 2.3522,
    post_date: '2025-06-20',
    publish: true,
    notes: `## City of light

Took the Eurostar for a 48-hour trip. Spent most of the time in Le Marais and Saint-Germain rather than doing the tourist circuit.

Highlights:
- Musée d'Orsay — worth every minute of the queue
- Coffee and a croque-monsieur at a corner café
- Walking the Canal Saint-Martin at sunset

Would go back for a full week.`,
  },
  {
    title: 'Amsterdam by Bike',
    location: 'Amsterdam, Netherlands',
    lat: 52.3676,
    lng: 4.9041,
    post_date: '2025-09-05',
    publish: true,
    notes: `## Two wheels, one city

Rented a bike on day one and barely put it down. Amsterdam makes total sense when you're cycling — the canal rings become a map in your head.

Highlights:
- Rijksmuseum
- Vondelpark on a sunny afternoon
- Cycling out to the Jordaan district for dinner

The stroopwafels at the Albert Cuyp market were genuinely the best I've ever had.`,
  },
  {
    title: 'Edinburgh — Old Town and the Castle',
    location: 'Edinburgh, Scotland',
    lat: 55.9533,
    lng: -3.1883,
    post_date: '2025-10-18',
    publish: true,
    notes: `## A city carved from stone

Edinburgh has a gravity to it that other cities lack. The castle sits above everything, and the Royal Mile runs downhill from it through centuries of history.

Highlights:
- Edinburgh Castle at opening time before the crowds
- Arthur's Seat — the hike is short but the views are long
- A proper Scottish breakfast at a café off the Grassmarket

Would strongly recommend visiting outside festival season if you want to actually move around.`,
  },
  {
    title: 'Lisbon — Trams, Tiles and Pastéis',
    location: 'Lisbon, Portugal',
    lat: 38.7223,
    lng: -9.1393,
    post_date: '2026-02-14',
    publish: true,
    notes: `## Seven hills, one perfect city

Lisbon caught me off guard. I expected a smaller version of Barcelona and got something far more characterful — older, quieter in places, with an aesthetic built around azulejo tiles and wrought iron.

Highlights:
- Pastéis de Belém — the original custard tart
- Tram 28 through Alfama (survived the crowds)
- Sunset from Miradouro da Graça with a glass of vinho verde

The food is exceptional and the cost of living for visitors feels like a decade ago.`,
  },
  {
    title: 'Home — Guernsey',
    location: 'St Peter Port, Guernsey',
    lat: 49.4657,
    lng: -2.5853,
    post_date: '2026-03-28',
    publish: true,
    notes: `## The island

Not technically a trip, but worth documenting. Guernsey sits between England and France — part of neither, shaped by both.

Highlights:
- Cliff path walk from Petit Bot to Saints Bay
- Castle Cornet at high tide
- Guernsey Gâche from a local bakery

The light here in summer is different to the mainland — softer, more horizontal. I notice it every time I come back.`,
  },
  {
    title: 'Barcelona — Gaudí and the Gothic Quarter',
    location: 'Barcelona, Spain',
    lat: 41.3851,
    lng: 2.1734,
    post_date: '2026-01-09',
    publish: false,
    notes: `## Draft — photos not uploaded yet

Spent four days in Barcelona. Sagrada Família is genuinely extraordinary in person — no photograph prepares you for the scale.

Gothic Quarter is best explored without a map and without a destination.

_TODO: add photos once uploaded_`,
  },
  {
    title: 'Rome — Three Days, Too Many Ruins',
    location: 'Rome, Italy',
    lat: 41.9028,
    lng: 12.4964,
    post_date: '2025-12-03',
    publish: false,
    notes: `## Draft

Three days in Rome. The Colosseum, the Forum, the Vatican. Overwhelmed in the best possible way.

_TODO: write proper notes_`,
  },
];

// Workspace tasks. due is days from today's UK date, or none. group is where
// the Tasks page should show it on the day it is added; done ones are added done.
// Every group on the Tasks page has something, and the dashboard's "Due now" six.
export const WORKSPACE_TASKS = [
  { title: 'Renew the www certificate', due: -3, priority: 'high', tags: ['server'], group: 'overdue',
    details: 'Add www to the certificate, then check https://www.andykeys.me loads without a warning.' },
  { title: 'Pay the window cleaner', due: -2, tags: ['home'], group: 'overdue' },
  { title: 'Reply to the Dependabot alerts', due: -1, tags: ['site'], group: 'overdue' },
  { title: 'Install server updates', due: 0, tags: ['server'], group: 'today' },
  { title: 'Book the car in for its MOT', due: 0, priority: 'high', tags: ['home'], group: 'today' },
  { title: 'Update the CV', due: 0, tags: ['site'], group: 'today' },
  { title: 'Check last night\'s backup restores', due: 1, tags: ['server'], group: 'later' },
  { title: 'Write the TidyAI blog post', due: 7, tags: ['site'], group: 'later',
    details: 'Cover why it exists and what it does so far.\nNotes: https://github.com/AndyRKeys' },
  { title: 'Renew the home insurance', due: 30, tags: ['home'], group: 'later' },
  { title: 'Tidy the garage and sort out the recycling for a trip to the tip before the weekend', tags: ['home'], group: 'none' },
  { title: 'Try Home Assistant alerts for the server', priority: 'low', tags: ['home', 'server'], group: 'none' },
  { title: 'Read up on upgrading to PostgreSQL 17', priority: 'low', group: 'none' },
  { title: 'Fix the travel map on small phones', tags: ['site'], done: true, group: 'done' },
  { title: 'Set up log rotation', due: -5, tags: ['server'], done: true, group: 'done' },
];

// Workspace notes. Bodies are Markdown, so the preview shows headings, lists,
// a task list, links, code and a table. Two are pinned.
export const WORKSPACE_NOTES = [
  {
    title: 'Server cheat sheet',
    pinned: true,
    tags: ['server', 'reference'],
    body_md: `# Server cheat sheet

Things I look up every time I SSH into \`ak-home-server\`.

## Containers

\`\`\`bash
docker compose ps
docker compose logs -f backend --since 10m
docker compose restart nginx
\`\`\`

## Where things live

| What | Where |
|---|---|
| Dev checkout | \`~/MyPortfolioSite-dev\` |
| Prod checkout | \`~/MyPortfolioSite\` |
| Backups | \`~/backups/prod\` |

Check disk space with \`df -h\` before a big deploy.
`,
  },
  {
    title: 'Monthly home admin',
    pinned: true,
    tags: ['home'],
    body_md: `## Every month

- [x] Submit the meter readings
- [x] Check the bank statement for odd direct debits
- [ ] Test the smoke alarms
- [ ] Top up the water softener salt
- [ ] Clear the gutters if it's autumn
`,
  },
  {
    title: 'Ideas for the site',
    tags: ['site'],
    body_md: `## Maybe one day

1. A photo map for each trip, not just one big map
2. Dark mode toggle in the header
3. An RSS feed for the blog

Look at how other people do reading lists, for example [the GitHub profile README](https://github.com/AndyRKeys).
`,
  },
  {
    title: 'How I test a backup restore',
    tags: ['server'],
    body_md: `# How I test a backup restore

A backup I've never restored is only a hope. Once a month I restore last night's
dump into a throwaway database and check it looks right.

## 1. Find the latest dump

\`\`\`bash
ls -lt ~/backups/prod | head -5
\`\`\`

## 2. Restore it somewhere safe

Never into \`portfolio_prod\`. Start a throwaway PostgreSQL container instead:

\`\`\`bash
docker run -d --name restore-test -e POSTGRES_PASSWORD=test postgres:16-alpine
gunzip -c ~/backups/prod/latest.sql.gz | docker exec -i restore-test psql -U postgres
\`\`\`

## 3. Check it

- The row counts look about right
- The newest post is the one I remember writing
- Uploads archive opens and has photos in it

| Table | Rows last time |
|---|---|
| posts | 40 |
| post_media | 210 |
| workspace_tasks | 25 |

## 4. Tidy up

\`\`\`bash
docker rm -f restore-test
\`\`\`

Then tick off *Check last night's backup restores* on the Tasks page.

## If it fails

- Write down what happened in a new note, with the error
- Check the cron log for \`[db-backup] ERROR\`
- Take a fresh backup by hand before changing anything
`,
  },
  {
    title: 'Car and house renewal dates',
    tags: ['home'],
    body_md: `## Renewals

| Thing | Renews | Notes |
|---|---|---|
| Car insurance | March | Get three quotes first |
| MOT | June | Book two weeks ahead |
| Home insurance | September | Check the contents cover |
| Broadband | November | Contract ends, ask for a better deal |
`,
  },
  {
    title: 'Reading list',
    tags: ['reference'],
    body_md: `## To read

- [PostgreSQL release notes](https://www.postgresql.org/docs/release/) before upgrading
- [The Docker Compose docs](https://docs.docker.com/compose/) on health checks
- *Designing Data-Intensive Applications*, chapter 3 again
`,
  },
];

// Workspace snippets (#551). One per language badge the page shows, and one
// holding HTML, to show that a snippet is displayed as text and never run.
export const WORKSPACE_SNIPPETS = [
  { title: 'Follow the backend logs', language: 'bash', tags: ['server'],
    description: 'The last ten minutes, then new lines as they arrive. Ctrl+C to stop.',
    body: 'docker compose logs -f backend --since 10m' },
  { title: 'Open a psql shell on dev', language: 'bash', tags: ['server', 'reference'],
    body: 'cd ~/MyPortfolioSite-dev && docker compose exec postgres psql -U postgres -d portfolio_dev' },
  { title: 'Run the backend tests', language: 'bash', tags: ['site'],
    body: 'docker compose exec backend npm test' },
  { title: 'Count posts by type', language: 'sql', tags: ['site'],
    body: `SELECT post_type, count(*) AS posts,
       count(*) FILTER (WHERE published_at IS NULL) AS drafts
FROM posts
GROUP BY post_type
ORDER BY post_type;` },
  { title: 'Smoke test dev from Windows', language: 'powershell', tags: ['site'],
    description: 'Swap in the PR number.',
    body: '.\\scripts\\tests\\Test-PR581.ps1 -BaseUrl https://dev.andykeys.me:3001 -Insecure' },
  { title: 'HTML shown as text', language: 'html', tags: ['reference'],
    description: 'Copy gives back exactly this; the page shows it and never runs it.',
    body: '<script>alert("never runs")</script>\n<img src=x onerror="alert(1)">\n<b>not bold</b>' },
];

// Workspace bookmarks (#551). http and https only, like the API.
export const WORKSPACE_BOOKMARKS = [
  { title: 'GitHub repository', url: 'https://github.com/AndyRKeys/MyPortfolioSite', tags: ['site'] },
  { title: 'Open issues', url: 'https://github.com/AndyRKeys/MyPortfolioSite/issues', tags: ['site'],
    description: 'What is planned and what is in progress.' },
  { title: 'Dev site', url: 'https://dev.andykeys.me:3001/', tags: ['site', 'server'] },
  { title: 'Live site', url: 'https://andykeys.me/', tags: ['site'] },
  { title: 'PostgreSQL 16 documentation', url: 'https://www.postgresql.org/docs/16/', tags: ['reference'] },
  { title: 'Router admin page', url: 'http://192.168.1.1/', tags: ['home'],
    description: 'Plain http on the home network.' },
];

// Workspace routines (#552), the chores suggested in the issue. `due` is days
// from today for next_due. One is due today, so the next run of the daily job
// (00:05, or the next restart) makes its task; one is paused. Titles differ
// from every sample task's: a routine's task takes the routine's title, and
// the seed read-back expects each sample task title once.
export const WORKSPACE_ROUTINES = [
  { title: 'Monthly server updates', interval_unit: 'month', interval_count: 1, due: 4, tags: ['server'],
    details: 'Run scripts/ops/server-update.ps1, then check the site and the Stats page.' },
  { title: 'Check the Outlook token', interval_unit: 'day', interval_count: 60, due: 21, lead_days: 7, tags: ['server'],
    details: 'The refresh token expires 90 days after it was last used: see RUNBOOK §6.' },
  { title: 'Weekly backup check', interval_unit: 'week', interval_count: 1, due: 0, tags: ['server'] },
  { title: 'Review Dependabot pull requests', interval_unit: 'week', interval_count: 2, due: 5, tags: ['site'], active: false },
];

// Trips (#731, segments #768): one past, one future, so the Trips page has
// both lists, the timeline shows its zone labels and the map several markers.
// `start` / `end` are days from today's UK date. Each booking lists its
// segments: a segment's `day` is days from its trip's start, at local `time`
// (none: date-only) in `tz` (`checkin` likewise, in the start zone). A
// booking's `days` are its day lines, `offset` from its first segment's date.
// Places carry lat/lng: nothing is geocoded when seeding.
//
// Safe on dev: no trip covers today or tomorrow, and every segment and
// check-in is either past or over 30 days ahead — beyond the longest lead time
// (7 days) and upcoming window (30) — so no trip push, reminder or zone change
// fires by itself. A tour's stays are date-only, so they never push anyway.
// References are SAMPLE1, SAMPLE2 …; providers, hotels and flight numbers are
// made up; places are public ones.
// A booking with `draft` is saved as an emailed draft (status draft, source
// email) with `draft.flags` ({ booking, segments }) as its review flags, so the
// flagged fields can be seen on dev; drafts never fire a push or reminder.
const LGW = { name: 'London Gatwick (LGW)', lat: 51.1537, lng: -0.1821 };
const LIS = { name: 'Lisbon Airport (LIS)', lat: 38.7742, lng: -9.1342 };
const LHR = { name: 'London Heathrow (LHR)', lat: 51.4700, lng: -0.4543 };

export const TRIP_SAMPLES = [
  {
    title: 'Long weekend in Lisbon', start: -70, end: -66,
    note: 'Sample trip: four nights by the river, trams and custard tarts.',
    bookings: [
      { type: 'flight', title: 'Flight to Lisbon', provider: 'Sample Airways', reference: 'SAMPLE1',
        segments: [
          { kind: 'flight',
            start: { day: 0, time: '07:10', tz: 'Europe/London', place: LGW },
            end:   { day: 0, time: '09:55', tz: 'Europe/Lisbon', place: LIS },
            details: { airline: 'Sample Airways', flight_number: 'SA 1234', seat: '14C', terminal: 'South' },
            checkin: { day: -1, time: '07:10' } },
        ] },
      { type: 'stay', title: 'Hotel by Praça do Comércio', provider: 'Sample Hotels', reference: 'SAMPLE2',
        segments: [
          { kind: 'stay',
            start: { day: 0, time: '15:00', tz: 'Europe/Lisbon',
              place: { name: 'Praça do Comércio', address: 'Praça do Comércio, 1100-148 Lisboa, Portugal', lat: 38.7075, lng: -9.1364 } },
            end:   { day: 4, time: '11:00', tz: 'Europe/Lisbon' },
            details: { room_type: 'Double room, river view' } },
        ] },
      { type: 'activity', title: 'Castelo de São Jorge', reference: 'SAMPLE3',
        notes: 'Tram 28 up the hill; walk back down through Alfama.',
        segments: [
          { kind: 'activity',
            start: { day: 1, time: '10:00', tz: 'Europe/Lisbon',
              place: { name: 'Castelo de São Jorge', address: 'R. de Santa Cruz do Castelo, 1100-129 Lisboa, Portugal', lat: 38.7139, lng: -9.1335 } },
            end:   { day: 1, time: '13:00', tz: 'Europe/Lisbon' } },
        ] },
      { type: 'flight', title: 'Flight home from Lisbon', provider: 'Sample Airways', reference: 'SAMPLE4',
        segments: [
          { kind: 'flight',
            start: { day: 4, time: '18:30', tz: 'Europe/Lisbon', place: LIS },
            end:   { day: 4, time: '21:05', tz: 'Europe/London', place: LGW },
            details: { airline: 'Sample Airways', flight_number: 'SA 1235', seat: '15A' },
            checkin: { day: 3, time: '18:30' } },
        ] },
    ],
  },
  {
    title: 'Tokyo and Kyoto', start: 45, end: 55,
    note: 'Sample trip: three nights in Tokyo, then a small-group tour of Kyoto, Fukuoka and Osaka.',
    bookings: [
      // One booking, two flights: out to Tokyo, home from Osaka
      { type: 'flight', title: 'Return flight to Japan', provider: 'Sample Airways', reference: 'SAMPLE5',
        segments: [
          { kind: 'flight',
            start: { day: 0, time: '19:00', tz: 'Europe/London', place: LHR },
            end:   { day: 1, time: '16:45', tz: 'Asia/Tokyo', place: { name: 'Tokyo Haneda (HND)', lat: 35.5494, lng: 139.7798 } },
            details: { airline: 'Sample Airways', flight_number: 'SA 7', seat: '32K', terminal: '5' },
            checkin: { day: -1, time: '19:00' } },
          { kind: 'flight',
            start: { day: 10, time: '11:00', tz: 'Asia/Tokyo', place: { name: 'Kansai International (KIX)', lat: 34.4320, lng: 135.2304 } },
            end:   { day: 10, time: '16:30', tz: 'Europe/London', place: LHR },
            details: { airline: 'Sample Airways', flight_number: 'SA 8', seat: '31K' },
            checkin: { day: 9, time: '11:00' } },
        ] },
      { type: 'stay', title: 'Hotel in Shinjuku', provider: 'Sample Hotels', reference: 'SAMPLE6',
        segments: [
          { kind: 'stay',
            start: { day: 1, time: '18:00', tz: 'Asia/Tokyo',
              place: { name: 'Shinjuku', address: 'Nishi-Shinjuku, Shinjuku City, Tokyo, Japan', lat: 35.6896, lng: 139.6922 } },
            end:   { day: 3, time: '10:00', tz: 'Asia/Tokyo' },   // a night short, so night 3 shows a gap (#759)
            details: { room_type: 'Twin room' } },
        ] },
      { type: 'activity', title: 'Sensō-ji and Asakusa', reference: 'SAMPLE7',
        notes: 'Go early, before the crowds.',
        segments: [
          { kind: 'activity',
            start: { day: 2, time: '09:00', tz: 'Asia/Tokyo',
              place: { name: 'Sensō-ji', address: '2-3-1 Asakusa, Taito City, Tokyo, Japan', lat: 35.7148, lng: 139.7967 } },
            end:   { day: 2, time: '12:00', tz: 'Asia/Tokyo' } },
        ] },
      { type: 'activity', title: 'Fwd: Your tea ceremony booking', reference: 'SAMPLE12',
        segments: [
          { kind: 'activity',
            start: { day: 3, time: '09:00', tz: 'Asia/Tokyo',
              place: { name: 'Sample tea house', address: 'Asakusa, Taito City, Tokyo, Japan', lat: 35.7119, lng: 139.7983 } } },
        ],
        draft: { flags: {
          booking: [{ field: 'title', reason: 'title-subject' }],
          segments: [[
            { field: 'start_time', reason: 'time-unknown' },
            { field: 'start_tz', reason: 'zone-country' },
          ]],
        } } },
      // A tour: a timed joining meeting, three date-only stays on consecutive
      // nights, an internal flight, a date-only transfer and day lines
      { type: 'tour', title: 'Kyoto, Fukuoka and Osaka small-group tour', provider: 'Sample Tours', reference: 'SAMPLE13',
        notes: 'Luggage goes ahead by van between hotels.',
        segments: [
          { kind: 'activity',
            start: { day: 4, time: '11:00', tz: 'Asia/Tokyo', place: { name: 'Tokyo Station', lat: 35.6812, lng: 139.7671 } },
            end:   { day: 4, time: '11:30', tz: 'Asia/Tokyo' } },
          { kind: 'stay',
            start: { day: 4, tz: 'Asia/Tokyo',
              place: { name: 'Sample Ryokan Higashiyama', city: 'Kyoto', country: 'Japan', lat: 35.0037, lng: 135.7788 } },
            end:   { day: 7, tz: 'Asia/Tokyo' } },
          { kind: 'flight',
            start: { day: 7, time: '13:10', tz: 'Asia/Tokyo', place: { name: 'Osaka Itami (ITM)', lat: 34.7855, lng: 135.4382 } },
            end:   { day: 7, time: '14:25', tz: 'Asia/Tokyo', place: { name: 'Fukuoka Airport (FUK)', lat: 33.5859, lng: 130.4510 } },
            details: { airline: 'Sample Air Japan', flight_number: 'SJ 501' } },
          { kind: 'stay',
            start: { day: 7, tz: 'Asia/Tokyo',
              place: { name: 'Sample Hotel Hakata', city: 'Fukuoka', country: 'Japan', lat: 33.5902, lng: 130.4207 } },
            end:   { day: 9, tz: 'Asia/Tokyo' } },
          { kind: 'transport',
            start: { day: 9, tz: 'Asia/Tokyo', place: { name: 'Hakata Station', lat: 33.5897, lng: 130.4207 } },
            end:   { day: 9, tz: 'Asia/Tokyo', place: { name: 'Shin-Osaka Station', lat: 34.7334, lng: 135.5001 } } },
          { kind: 'stay',
            start: { day: 9, tz: 'Asia/Tokyo',
              place: { name: 'Sample Hotel Namba', city: 'Osaka', country: 'Japan', lat: 34.6659, lng: 135.5013 } },
            end:   { day: 10, tz: 'Asia/Tokyo' } },
        ],
        days: [
          { offset: 0, lines: ['Meet the group by the Marunouchi exit', 'Bullet train to Kyoto, welcome dinner'] },
          { offset: 1, lines: ['Fushimi Inari before breakfast', 'Afternoon in Arashiyama'] },
          { offset: 2, lines: ['Free day'] },
          { offset: 3, lines: ['Fly to Fukuoka', 'Evening at the yatai food stalls'] },
          { offset: 5, lines: ['Shinkansen to Osaka', 'Dōtonbori at night'] },
          { offset: 6, lines: ['Tour ends after breakfast'] },
        ] },
      { type: 'car', title: 'Car hire for a day in Nara', provider: 'Sample Car Hire', reference: 'SAMPLE10',
        segments: [
          { kind: 'car',
            start: { day: 6, time: '09:00', tz: 'Asia/Tokyo', place: { name: 'Kyoto Station', lat: 34.9858, lng: 135.7588 } },
            end:   { day: 6, time: '19:00', tz: 'Asia/Tokyo', place: { name: 'Kyoto Station', lat: 34.9858, lng: 135.7588 } },
            details: { pickup_instructions: 'Desk by the Hachijo exit; bring the driving licence and an international driving permit.' } },
        ] },
      { type: 'transport', title: 'Airport train to Kansai', provider: 'Sample Rail', reference: 'SAMPLE8',
        notes: 'Reserved seats; the train leaves from platform 11.',
        segments: [
          { kind: 'transport',
            start: { day: 10, time: '07:45', tz: 'Asia/Tokyo', place: { name: 'Shin-Osaka Station', lat: 34.7334, lng: 135.5001 } },
            end:   { day: 10, time: '08:40', tz: 'Asia/Tokyo', place: { name: 'Kansai International (KIX)', lat: 34.4320, lng: 135.2304 } },
            details: { seat: '12A', coach: '7' } },
        ] },
    ],
  },
];
