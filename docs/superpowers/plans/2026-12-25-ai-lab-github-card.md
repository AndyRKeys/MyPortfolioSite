# AI Lab GitHub card (#654 stage 1) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Show the repo's open GitHub issues and pull requests, read live from the GitHub API, on the admin AI Lab page, with every row linking back to GitHub.

**Architecture:** A pure fetch-and-shape module (`backend/utils/githubLab.js`) calls the GitHub REST API and returns a small, display-only summary. A new admin-only route `GET /api/ai-lab/github` serves it with a short in-memory cache. The AI Lab page gets one more card, rendered by a new frontend module. Nothing is stored, nothing is written to GitHub, and no session can be started from this card (that is stage 2).

**Tech Stack:** Node 26 / Express 5 (ES modules), global `fetch`, Vitest + supertest, vanilla JS frontend, Puppeteer admin E2E.

**Spec:** GitHub issue #654, sections "Stage 1: read-only GitHub card" and "Security" (`gh api repos/AndyRKeys/MyPortfolioSite/issues/654 --jq .body`). Stages 2 and 3 are out of scope.

## Global Constraints

- **Everything stays on GitHub:** the page reads the GitHub API live (short cache) and links back. No local copy, database table, tracker or sync.
- Route: `GET /api/ai-lab/github`, admin JWT, the existing `aiLabReadLimit` (60/min), placed **before** `authenticate` (CodeQL detector, see `backend/routes/ai-lab.js:24`).
- Token: optional `GITHUB_READ_TOKEN`, a **read-only fine-grained token for this repo only** (Issues, Pull requests, Checks, Metadata: read). Unset → unauthenticated requests (60 req/h) plus a warning in the log and on the page.
- Cache: **60 s** with a token. **Ruling:** 10 min without a token (same as `routes/github.js`), because one uncached refresh costs up to 2 + 3 × 10 requests and 60 req/h would otherwise run out in two page loads.
- **Titles, bodies, labels and branch names are never logged.** Logs carry counts, `authenticated`, status codes and `x-ratelimit-remaining` only.
- Rendering: every title, label, branch and login escaped with `escapeHtml` (`resources/js/utils/html.js`); every row's link is GitHub's `html_url`, and only rendered as a link when it starts with `https://github.com/`; links open with `rel="noopener noreferrer"`.
- No inline styles or label colours (strict CSP). Use existing classes (`admin-card`, `activity-table`, `ai-lab-table-wrap`, `hint`, `hidden`).
- Repo comes from `GITHUB_REPO` in `backend/utils/constants.js`. Never from the request.
- One request flow only: the browser sends no parameters to this route.
- **Ruling (spec "Recent deploy-daemon runs alongside, if cheap"):** left out. It needs the deploy history parser in a second page and the Deploy page already shows it. Cost if wrong: a later small PR.
- Commit footer on every commit:
  ```
  Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>
  Claude-Session: https://claude.ai/code/session_01HUDxquvo3aj5HqQddbfnJw
  ```

## Review Focus

1. **More than 10 open PRs:** details are fetched for the 10 most recently updated only; the rest show "—" for checks/review/mergeable, and the response says `detailsLimited: true`. Task 1 tests it.
2. **GitHub still computing `mergeable` (null):** show "Checking…", not "Conflicts". Task 1 tests the shape, Task 3 the text.
3. **One PR's detail call fails (404, 502, network):** that PR shows "—", the rest still load, `partial: true`, cached 60 s only. Task 1 and Task 2 test it.
4. **Hostile titles/labels/branches** (`<img onerror>`, `"><script>`): rendered as text, never HTML. Task 3 E2E asserts no `img`/`script` elements appear in the card.
5. **Unauthenticated rate limit exhausted (403 with `x-ratelimit-remaining: 0`):** route answers 502 with "GitHub rate limit reached — set GITHUB_READ_TOKEN", page shows it in the card and the rest of the AI Lab page keeps working. Task 2 and Task 3 test it.

---

### Task 1: GitHub fetch-and-shape module

**Files:**
- Create: `backend/utils/githubLab.js`
- Modify: `backend/utils/constants.js` (next to the `AI_LAB_*` constants, ~line 172)
- Test: `backend/tests/utils/githubLab.test.js`

**Interfaces:**
- Consumes: `GITHUB_REPO` from `backend/utils/constants.js`; `logger` from `backend/utils/logger.js`.
- Produces:
  - constants `AI_LAB_GITHUB_CACHE_MS = 60 * 1000`, `AI_LAB_GITHUB_CACHE_ANON_MS = 10 * 60 * 1000`, `AI_LAB_GITHUB_ISSUE_LIMIT = 50`, `AI_LAB_GITHUB_PR_LIMIT = 30`, `AI_LAB_GITHUB_PR_DETAIL_LIMIT = 10`
  - `summariseChecks(checkRuns: object[]) -> 'success'|'failure'|'pending'|'none'`
  - `summariseReviews(reviews: object[]) -> 'approved'|'changes_requested'|'commented'|'none'`
  - `fetchRepoView({ token?: string, fetchImpl?: typeof fetch }) -> Promise<RepoView>` where
    ```
    RepoView = {
      repo: string, authenticated: boolean, fetchedAt: string (ISO),
      partial: boolean, detailsLimited: boolean,
      issues: [{ number, title, url, labels: string[], assignee: string|null, author: string, updatedAt }],
      pulls:  [{ number, title, url, branch, draft: boolean, author: string, updatedAt,
                 checks: 'success'|'failure'|'pending'|'none'|null,
                 review: 'approved'|'changes_requested'|'commented'|'none'|null,
                 mergeable: true|false|null, mergeableState: string|null }]
    }
    ```
  - On a failed issues or pulls **list** call it throws `Error` with `.status = 502` and `.rateLimited = true` when GitHub answered 403/429 with `x-ratelimit-remaining: 0`.

GitHub calls (all with `Accept: application/vnd.github+json`, `X-GitHub-Api-Version: 2022-11-28`, `User-Agent: MyPortfolioSite-ai-lab`, `Authorization: Bearer <token>` only when a token is given, `AbortSignal.timeout(10_000)`):
- `GET /repos/{repo}/issues?state=open&sort=updated&direction=desc&per_page=50` — drop items that have a `pull_request` key.
- `GET /repos/{repo}/pulls?state=open&sort=updated&direction=desc&per_page=30`
- For each of the first 10 PRs, in parallel: `GET /repos/{repo}/pulls/{n}` (`mergeable`, `mergeable_state`), `GET /repos/{repo}/commits/{head.sha}/check-runs?per_page=100`, `GET /repos/{repo}/pulls/{n}/reviews?per_page=100`. Any of the three failing sets **that** field to `null` and `partial: true`.

Rules the tests pin:
- `summariseChecks`: empty → `'none'`; any `status !== 'completed'` → `'pending'` unless some completed run has conclusion `failure`, `timed_out`, `cancelled`, `action_required` or `startup_failure` → `'failure'` (failure wins over pending); otherwise `'success'` (`success`, `neutral`, `skipped` all count).
- `summariseReviews`: keep each reviewer's **latest** review that is `APPROVED`, `CHANGES_REQUESTED` or `COMMENTED` (ignore `PENDING`, `DISMISSED` clears that reviewer); any `CHANGES_REQUESTED` → `'changes_requested'`; else any `APPROVED` → `'approved'`; else any `COMMENTED` → `'commented'`; else `'none'`.

- [ ] **Step 1: Write the failing tests** in `backend/tests/utils/githubLab.test.js`, using an injected `fetchImpl` stub that routes by URL path (no real HTTP):
  - `summariseChecks`: `[]`→`'none'`; `[{status:'completed',conclusion:'success'},{status:'completed',conclusion:'skipped'}]`→`'success'`; `[{status:'in_progress',conclusion:null}]`→`'pending'`; `[{status:'in_progress'},{status:'completed',conclusion:'failure'}]`→`'failure'`.
  - `summariseReviews`: `[]`→`'none'`; alice CHANGES_REQUESTED then alice APPROVED → `'approved'`; alice APPROVED + bob CHANGES_REQUESTED → `'changes_requested'`; alice APPROVED then alice DISMISSED → `'none'`; only COMMENTED → `'commented'`.
  - `fetchRepoView` shape: issue list containing one real issue and one item with `pull_request` returns one issue with `{number, title, url: html_url, labels: ['bug','UI'], assignee: 'AndyRKeys', author, updatedAt}`; a PR with `draft: true`, `head.ref: 'feature/x'` and detail `mergeable: false, mergeable_state: 'dirty'` returns `{branch:'feature/x', draft:true, mergeable:false, mergeableState:'dirty'}`.
  - `mergeable: null` from GitHub stays `null` (Review Focus 2).
  - 12 open PRs → exactly 10 × 3 detail calls, PRs 11–12 have `checks/review/mergeable` all `null`, `detailsLimited: true` (Review Focus 1).
  - one PR's check-runs call answers 404 → that PR `checks: null`, others filled, `partial: true` (Review Focus 3).
  - pulls list answers 403 with header `x-ratelimit-remaining: 0` → rejects with `status: 502`, `rateLimited: true` (Review Focus 5).
  - token given → every call has `Authorization: Bearer t0k`; no token → no `Authorization` header and `authenticated: false`.
  - no title, label or branch text appears in any `logger` call (spy on `logger.info/warn/error`, serialise the calls, assert the fixture strings `SECRET TITLE` and `secret-branch` are absent).

- [ ] **Step 2: Run to verify they fail**

  Run (from `backend/`): `docker run --rm -u $(id -u):$(id -g) -e HOME=/tmp -v "$PWD":/w -w /w node:26-bookworm-slim sh -c 'npm ci --ignore-scripts --no-audit --no-fund >/dev/null 2>&1; npx vitest run tests/utils/githubLab.test.js'`
  Expected: FAIL, cannot resolve `../../utils/githubLab.js`.

- [ ] **Step 3: Add the constants and implement `githubLab.js`** with the signatures above. Log one `logger.info({ authenticated, issues, pulls, detailCalls, partial, rateLimitRemaining }, '[ai-lab/github] fetched repo view')` per successful fetch, and `logger.warn({ path, status, rateLimitRemaining }, '[ai-lab/github] GitHub request failed — <list|detail>')` per failure, with `path` using the PR **number** only.

- [ ] **Step 4: Run to verify they pass** (same command). Expected: all pass.

- [ ] **Step 5: Commit**
  ```bash
  git add backend/utils/githubLab.js backend/utils/constants.js backend/tests/utils/githubLab.test.js
  git commit -m "feat(ai-lab): fetch open issues and PRs from GitHub (#654)"
  ```

---

### Task 2: `GET /api/ai-lab/github` route, token config and security docs

**Files:**
- Modify: `backend/routes/ai-lab.js` (new route after `GET /status`, ~line 124)
- Modify: `backend/utils/validateEnv.js` (add `RECOMMENDED_ENV` + `warnRecommendedEnv`), `backend/server.js:16` (call it after `validateEnvOrExit`)
- Modify: `docker-compose.yml` (backend `environment:` next to `GITHUB_TOKEN`, ~line 89), `.env.example`, `.env.dev-server.example` (GitHub section, next to `GITHUB_REPO`)
- Modify: `docs/SECURITY.md` (AI Lab section: token scope, read-only, titles never logged, prompt-injection note that stage 1 only displays), `docs/DEPENDENCIES.md` (GitHub REST API as an external service for the AI Lab), `docs/RUNBOOK.md:447` secrets table (add `GITHUB_READ_TOKEN` row: where to create, exact permissions, rotate)
- Test: `backend/tests/routes/ai-lab-github.test.js`, `backend/tests/utils/validateEnv.test.js` (extend)

**Interfaces:**
- Consumes: `fetchRepoView`, `AI_LAB_GITHUB_CACHE_MS`, `AI_LAB_GITHUB_CACHE_ANON_MS` from Task 1.
- Produces:
  - `GET /api/ai-lab/github` → `200 RepoView & { cached: boolean }`; `502 { error }` on a list failure (`"GitHub rate limit reached — set GITHUB_READ_TOKEN"` when `rateLimited`, else `"Could not reach GitHub"`); `401` without a JWT.
  - `export function resetGithubCache()` from `backend/routes/ai-lab.js` (for tests).
  - `RECOMMENDED_ENV = ['GITHUB_READ_TOKEN']`, `warnRecommendedEnv(logger, env = process.env) -> string[]` (logs one `logger.warn('[startup] Recommended env var GITHUB_READ_TOKEN is not set — <reason>')` per missing var and returns the list; never exits).

Cache rules: a full result is cached `AI_LAB_GITHUB_CACHE_MS` with a token, `AI_LAB_GITHUB_CACHE_ANON_MS` without; a `partial` result 60 s either way; failures are never cached. Token is read from `process.env.GITHUB_READ_TOKEN` at request time (trimmed; empty counts as unset). The route works on both dev and prod: it reads GitHub only, so `ALLOW_ENVS` does not apply (stage 2's start buttons will obey it).

- [ ] **Step 1: Write the failing route tests** in `backend/tests/routes/ai-lab-github.test.js`, following `backend/tests/routes/ai-lab.test.js` (same `SECRET`, pool and audit mocks, `createApp`), with `vi.mock('../../utils/githubLab.js')` so `fetchRepoView` is a spy:
  - no JWT → 401 and `fetchRepoView` not called.
  - JWT → 200 with the stubbed view and `cached: false`; second call within the TTL → `cached: true`, `fetchRepoView` called once.
  - `GITHUB_READ_TOKEN='t0k'` → `fetchRepoView` called with `{ token: 't0k' }`; unset or `'  '` → called with `{ token: undefined }`.
  - partial result is refetched after 61 s (`vi.useFakeTimers` / `vi.setSystemTime`) even with no token; a full anonymous result is **not** refetched at 61 s but is at 10 min + 1 s.
  - `fetchRepoView` rejects with `{status:502, rateLimited:true}` → 502 `{ error: 'GitHub rate limit reached — set GITHUB_READ_TOKEN' }`; plain rejection → 502 `{ error: 'Could not reach GitHub' }`; the next request calls `fetchRepoView` again (failures not cached).
  - 61 requests in a minute → the 61st is 429 (read limiter applies).
  - response has `Cache-Control: no-store`.
- [ ] **Step 2: Write the failing `warnRecommendedEnv` tests:** missing → returns `['GITHUB_READ_TOKEN']` and warns once; set → returns `[]`, no warn; empty string counts as missing; never calls an injected `exit`.
- [ ] **Step 3: Run both files to verify they fail** (Task 1's docker command with `tests/routes/ai-lab-github.test.js tests/utils/validateEnv.test.js`). Expected: FAIL (404 for the route, missing export for the helper).
- [ ] **Step 4: Implement** the route (`router.get('/github', aiLabReadLimit, authenticate, …)`), `resetGithubCache`, `warnRecommendedEnv` and its call in `server.js`. Route logs: `logger.info({ cached, authenticated }, '[ai-lab/github] served')` on success and `logger.warn({ status, rateLimited }, '[ai-lab/github] GitHub unavailable')` on failure.
- [ ] **Step 5: Run to verify they pass**, then run the whole of `tests/routes/ai-lab.test.js` too. Expected: all pass.
- [ ] **Step 6: Add `GITHUB_READ_TOKEN: ${GITHUB_READ_TOKEN:-}` to `docker-compose.yml`** and, in both env examples:
  ```
  # Read-only fine-grained token for the AI Lab GitHub card (#654): this repo only,
  # Issues / Pull requests / Checks / Metadata: read. Unset → 60 requests an hour, cached 10 min.
  GITHUB_READ_TOKEN=
  ```
  Check: `docker compose config --quiet` exits 0 (run with a throwaway env file if `.env` is absent in the clone: `cp .env.example .env.tmp && docker compose --env-file .env.tmp config --quiet; rm .env.tmp`).
- [ ] **Step 7: Update the three docs** listed under Files.
- [ ] **Step 8: Commit**
  ```bash
  git add backend/routes/ai-lab.js backend/utils/validateEnv.js backend/server.js backend/tests/routes/ai-lab-github.test.js backend/tests/utils/validateEnv.test.js docker-compose.yml .env.example .env.dev-server.example docs/SECURITY.md docs/DEPENDENCIES.md docs/RUNBOOK.md
  git commit -m "feat(ai-lab): serve the GitHub view to the admin page (#654)"
  ```

---

### Task 3: GitHub card on the AI Lab page, E2E and smoke test

**Files:**
- Modify: `admin/ai-lab.html` (new `admin-card` with id `ai-lab-github-card`, after `ai-lab-recent-card`)
- Create: `resources/js/admin/ai-lab-github.js`
- Modify: `resources/js/admin-ai-lab-page.js` (import and call `initAiLabGithub()` next to `initAiLab()`, line 6)
- Modify: `resources/css/styles.css` only if the existing `.activity-table` / `.ai-lab-table-wrap` classes are not enough (append next to `.ai-lab-status`, ~line 3649)
- Modify: `backend/scripts/tests/test-admin-e2e.js` (AI Lab section, ~line 867; extend the existing `/api/ai-lab/` interception with a `aiLabGithubReply`)
- Create: `scripts/tests/Test-PR<N>.ps1` (N = the PR number when opened; predict as newest issue/PR number + 1)
- Modify: `docs/TESTING.md` (new Vitest files and counts, E2E checks, the smoke test), `docs/CHANGELOG.md` (Unreleased → Added: `**#654:** **The AI Lab page lists open GitHub issues and pull requests.** …`)

**Interfaces:**
- Consumes: `GET /api/ai-lab/github` and `RepoView` from Task 2; `authFetch` from `resources/js/admin/auth.js`; `escapeHtml` from `resources/js/utils/html.js`; `formatRelativeDate` from `resources/js/utils/date.js`.
- Produces: `export function initAiLabGithub()` in `resources/js/admin/ai-lab-github.js`.

Card content (exact ids, used by the E2E):
- `h2.admin-card-title`: `GitHub`; a `p#ai-lab-github-meta.hint` showing `AndyRKeys/MyPortfolioSite · updated 2 minutes ago` (from `repo`, `fetchedAt`), plus ` · no token: 60 requests an hour, refreshed every 10 minutes (set GITHUB_READ_TOKEN)` when `authenticated` is false.
- `button#ai-lab-github-refresh.btn-small` `Refresh` (re-requests; the server cache still applies).
- `p#ai-lab-github-error.admin-message` for the 502 text (`error` from the body).
- Issues: `h3` `Open issues (N)`, `table#ai-lab-github-issues.activity-table` with columns `#`, `Title`, `Labels`, `Assignee`, `Updated`; `p#ai-lab-github-issues-empty.hint` `No open issues.`
- Pull requests: `h3` `Open pull requests (N)`, `table#ai-lab-github-pulls.activity-table` with columns `#`, `Title`, `Branch`, `Checks`, `Review`, `Merge`, `Updated`; `p#ai-lab-github-pulls-empty.hint` `No open pull requests.`
- Cell text: checks `success→Passing`, `failure→Failing`, `pending→Running`, `none→No checks`, `null→—`; review `approved→Approved`, `changes_requested→Changes requested`, `commented→Commented`, `none→No review`, `null→—`; merge `true→Ready`, `false→Conflicts` (or `Blocked` when `mergeableState` is `blocked`), `null→Checking…` (but `—` when the PR is past the detail limit, i.e. `checks`, `review` and `mergeable` are all `null`); draft PRs get ` (draft)` after the title.
- `#N` and the title link to `url` (only if it starts with `https://github.com/`; otherwise plain text), `target="_blank" rel="noopener noreferrer"`.
- A `p.hint` under the PR table when `detailsLimited`: `Checks, reviews and merge state are shown for the 10 most recently updated pull requests.`

- [ ] **Step 1: Write the failing E2E checks** in `test-admin-e2e.js` (stub `/api/ai-lab/github` like `aiLabStatusReply`): one issue titled `<img src=x onerror=alert(1)>` with labels `['bug','"><script>x</script>']`, two PRs (one `draft:true, mergeable:null`, one `mergeable:false, mergeableState:'dirty', checks:'failure', review:'changes_requested'`), `authenticated:false`. Assert via `interact(…)`:
  - `#ai-lab-github-card img` and `script` counts are 0 and the first issue title cell's `textContent` equals the hostile string (Review Focus 4)
  - issue `#N` link `href` is the stubbed `html_url` and `rel` contains `noopener`
  - PR cells read `Checking…`, `Conflicts`, `Failing`, `Changes requested`, and the draft row title ends `(draft)`
  - `#ai-lab-github-meta` contains `set GITHUB_READ_TOKEN`
  - the GitHub request was a GET with no body or query string
  - with the stub switched to `502 {error:'GitHub rate limit reached — set GITHUB_READ_TOKEN'}` and Refresh clicked: `#ai-lab-github-error` shows it and `#ai-lab-wake-btn` still renders (Review Focus 5)
- [ ] **Step 2: Run to verify they fail.** The admin E2E needs the running dev stack, so instead run `node --check backend/scripts/tests/test-admin-e2e.js` (expected: OK) and confirm by reading that the new assertions reference ids that do not exist yet. The real run happens on the dev deploy.
- [ ] **Step 3: Implement** the HTML card, `ai-lab-github.js` (build rows with `escapeHtml` and template strings, as `resources/js/admin/ai-lab.js` does) and the entry call. Log nothing user-visible to the console except `console.warn('[ai-lab/github] load failed', status)` on failure.
- [ ] **Step 4: Check** `node --check` on both JS files, then reuse the Puppeteer repro pattern (image `portfolio_dev-backend`, `createRequire('/app/package.json')('puppeteer')`) **only if** a dev stack is up; otherwise leave it to the deploy's admin E2E and say so in the report.
- [ ] **Step 5: Write `scripts/tests/Test-PR<N>.ps1`** (pattern: `scripts/tests/Test-PR659.ps1`; params `-BaseUrl`, `-Insecure`, `-Token`): no token → 401; with token → 200, has `issues`/`pulls` arrays and `authenticated` boolean; second call `cached: true`; response has `Cache-Control: no-store`. Parse-check it with the pwsh container (`$t=$null;$e=$null; [System.Management.Automation.Language.Parser]::ParseFile(...)`, expect 0 errors).
- [ ] **Step 6: Update `docs/TESTING.md` and `docs/CHANGELOG.md`.**
- [ ] **Step 7: Commit**
  ```bash
  git add admin/ai-lab.html resources/js/admin/ai-lab-github.js resources/js/admin-ai-lab-page.js backend/scripts/tests/test-admin-e2e.js scripts/tests/Test-PR*.ps1 docs/TESTING.md docs/CHANGELOG.md
  git commit -m "feat(ai-lab): GitHub issues and PRs card (#654)"
  ```
