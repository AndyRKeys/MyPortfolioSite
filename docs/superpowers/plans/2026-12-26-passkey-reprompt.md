# Passkey prompt in place (#699 part 1) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** When the 1-hour admin login ends, the current admin page shows a "Your session has ended" box with one **Continue with passkey** button; after the passkey check the request that failed is sent again and nothing typed is lost.

**Architecture:** A pure, DOM-free session gate (`resources/js/admin/session-gate.js`) wraps every admin API call: it adds the current token, and on a 401 holds that call and every new one, asks for a sign-in **once**, then retries each held call **once**. `auth.js`'s `authFetch` / `authFetchMultipart` / `requireAuth` go through it, so the 78 existing helper call sites need no edits. The box (`session-box.js`, loaded on demand) runs the passkey sign-in through a module shared with `/login/` (`resources/js/passkey-signin.js`). No backend change.

**Tech Stack:** vanilla ES modules (no build step), `<dialog>`, `@simplewebauthn/browser` 7.4.0 (vendored), `node:test` for frontend units, Puppeteer + CDP WebAuthn virtual authenticator for the admin E2E.

**Spec:** `docs/superpowers/specs/2026-12-26-passkey-reprompt-design.md` (owner-approved, binding).

## Global Constraints

- One button only: **Continue with passkey**. No email-link button in the box. Email links stay on `/login/` (setup and recovery).
- Box copy, verbatim: heading "Your session has ended"; while checking the button reads "Checking…"; on cancel or failure "That didn't work. Try again." (button stays); recovery link "Go to the login page" → `globalThis.PortfolioSafePath.loginUrlFor(location.pathname + location.search + location.hash)`.
- No backend change. `backend/routes/auth.js`, `middleware/authenticate.js`, rate limiters and JWT signing are untouched. The token stays 1 hour (`JWT_EXPIRY`).
- The token is stored only as `localStorage.adminToken`, never logged, never put in a URL. Log lines use the `[session]` prefix and carry the path only (no query string, no token).
- The passkey check starts only from a click on the button, never on its own.
- Escape doesn't close the box (`cancel` event is `preventDefault`ed), the page behind is inert (`showModal()`), focus moves to the button.
- Explicit **Logout** still goes to `/login/` and never shows the box, in this tab or (on the next request or load) any other.
- CSP: no inline `<script>`, no new origin. Markup built in JS.
- Each held request is retried at most once. A retried request that still gets 401 is handed back to its caller as 401.

## Review Focus

1. **Several calls fail at once** (the dashboard and Workspace pages fire 2–4 calls on load): exactly one box and one passkey check, and every held call retried exactly once. Pinned by `concurrent 401s share one prompt and each call retries once` (Task 1).
2. **A retried upload** (travel photo, bulk photos, import, CV): sent again with the same `FormData` body and no `Content-Type` added by the helper; only `Authorization` changes. Pinned by `retry resends the same body and only replaces Authorization` (Task 1).
3. **The retry still gets 401** (e.g. `JWT_SECRET` rotated between sign-in and retry): the 401 goes back to the caller, with no second box for that call and no loop. Pinned by `a 401 after a fresh sign-in is returned, not retried` (Task 1).
4. **Logged out in another tab:** this tab's next 401 or next page load goes to `/login/?next=…`, never the box. Pinned by `logged-out marker sends a 401 to the login page without prompting` (Task 1) and I19 (e) (Task 3).
5. **A storage change that isn't a valid sign-in** (another tab's logout removing the token, an expired or garbage token written by a test or an old build) never closes the box or releases held calls. Pinned by `storageSignal ignores expired, garbage and removed tokens` (Task 1) and I19 (b), where the expired token written in tab 1 must not close tab 2's box (Task 3).

---

## Commands (use exactly these, from the clone root)

- Frontend unit test: `docker run --rm -u $(id -u):$(id -g) -v "$PWD":/w -w /w node:26-bookworm-slim node --test scripts/tests/<file>.mjs`
- E2E syntax: `docker run --rm -u $(id -u):$(id -g) -v "$PWD/backend":/w -w /w node:26-bookworm-slim node --check scripts/tests/test-admin-e2e.js`
- Backend Vitest (no backend change, run once at the end as a guard): `docker run --rm -u $(id -u):$(id -g) -e HOME=/tmp -e NO_COLOR=1 -e DEPLOY_ENV=dev -v "$PWD/backend":/w -w /w node:26-bookworm-slim sh -c 'npm ci --ignore-scripts --no-audit --no-fund >/dev/null 2>&1; npx vitest run'` then `rm -rf backend/node_modules`. Expect only the 11 known failures (upload 1, auditLogRetention 3, migrate 7).
- The admin E2E only runs during a dev deploy (owner). The I19 block is self-contained (own `browser.createBrowserContext()`), so it doesn't depend on the blocks before it; it runs after the suite's opening section as usual.

---

### Task 1: Session gate core (pure, no DOM)

**Files:**
- Create: `resources/js/admin/session-gate.js`
- Create: `scripts/tests/test-session-gate.mjs`
- Modify: `.github/workflows/pwa.yml` (add a step `Admin session gate (#699)` running `node --test scripts/tests/test-session-gate.mjs`, after "Admin push helpers")

**Interfaces:**
- Produces (all named exports of `session-gate.js`, zero imports):
  - `TOKEN_KEY = 'adminToken'`, `LOGGED_OUT_KEY = 'adminLoggedOut'`
  - `tokenClaims(token: string|null) → object|null` (decoded payload, `null` on garbage)
  - `tokenIsValid(token: string|null, now = Date.now()) → boolean` (same rule as today's `isAuthenticated`: `exp * 1000 > now`)
  - `sameAccount(previousToken: string|null, newToken: string) → boolean`: compares `claims.id ?? claims.sub`; `true` when there was no previous token or its claims are unreadable
  - `storageSignal(key: string|null, newValue: string|null, now = Date.now()) → 'signed-in' | 'logged-out' | null`: `'signed-in'` only for `key === TOKEN_KEY` and a valid token; `'logged-out'` for `key === LOGGED_OUT_KEY && newValue === '1'`; else `null`
  - `createSessionGate({ fetchImpl, getToken, isLoggedOut, prompt, goToLogin, log = console }) → { fetch(url: string, init?: object): Promise<Response>, signIn(): Promise<'same'|'reload'> }`
    - `prompt(previousToken) → Promise<'same'|'reload'>`, resolves after the new token is stored; `signIn()` shares one in-flight prompt
    - `fetch` waits for an open prompt before sending; sets `headers.Authorization = 'Bearer ' + getToken()` on each attempt (merging `init.headers`, adding nothing else); on 401: if `isLoggedOut()` → `goToLogin()` and return the 401; else await `signIn()`; `'reload'` → return a promise that never settles (the page is going away; nothing is sent with the other account's token); `'same'` → retry once and return that response whatever it is
    - logs: `log.info('[session] 401 — holding requests until sign-in path=<path>')`, `log.warn('[session] retry still 401 — not retrying again path=<path>')`, `log.info('[session] logged out — going to the login page')`; `<path>` is `url` without `?…`

- [ ] **Step 1: Write the failing tests** in `scripts/tests/test-session-gate.mjs` (`node:test` + `node:assert/strict`, header comment with the usage line like `test-push-client.mjs`). Tokens are built in the test as `header.base64url(JSON payload).sig`. A fake `fetchImpl` records `(url, init)` and answers from a queue of statuses.
  - `tokenIsValid and tokenClaims`: valid future `exp` → true; past `exp` → false; `'garbage'`, `null`, `'a.b'` → false / `null`
  - `sameAccount compares id, then sub`: `{id:'u1'}` vs `{id:'u1'}` → true; `{id:'u1'}` vs `{id:'u2'}` → false; `{sub:'admin-e2e'}` vs `{sub:'admin-e2e'}` → true; `null` previous → true; garbage previous → true
  - `storageSignal ignores expired, garbage and removed tokens` (RF5): `('adminToken', validToken)` → `'signed-in'`; `('adminToken', expiredToken)`, `('adminToken', 'x')`, `('adminToken', null)`, `(null, null)` (localStorage.clear) → `null`; `('adminLoggedOut', '1')` → `'logged-out'`; `('pushEndpointHash', validToken)` → `null`
  - `a 2xx passes straight through`: one call, `prompt` never called, `Authorization` is `Bearer <token>`
  - `concurrent 401s share one prompt and each call retries once` (RF1): three `gate.fetch` calls answer 401, then 200 ×3; `prompt` called once; `fetchImpl` called 6 times; each retry carries the new token; all three resolve with status 200
  - `calls made while the prompt is open wait and go after sign-in`: open `signIn()` (unresolved), call `gate.fetch` → `fetchImpl` not called yet; resolve prompt `'same'` → called once with the new token
  - `retry resends the same body and only replaces Authorization` (RF2): `init = { method:'POST', body: formDataLike, headers:{ 'X-Keep':'1' } }`; the retry's `init.body` is the same object (`assert.equal`), `X-Keep` kept, no `Content-Type` key, `Authorization` = new token
  - `a 401 after a fresh sign-in is returned, not retried` (RF3): statuses 401, 401 → result status 401; `prompt` called once; `fetchImpl` called twice; `log.warn` called with a string starting `[session] retry still 401`
  - `logged-out marker sends a 401 to the login page without prompting` (RF4): `isLoggedOut: () => true`, status 401 → `goToLogin` called once, `prompt` never, result status 401
  - `a different account reloads and drops held calls`: prompt resolves `'reload'` → `fetchImpl` called once only (no retry); the returned promise is still pending after a `setImmediate` tick
  - `network errors reach the caller`: `fetchImpl` rejects `TypeError('Failed to fetch')` → `gate.fetch` rejects with it, `prompt` never called
  - `log lines never carry the token or the query string`: after a 401 on `/api/workspace/notes?q=secret`, no logged string contains the token or `q=secret`

- [ ] **Step 2: Run, expect FAIL** (`Cannot find module …/session-gate.js`): `docker run --rm -u $(id -u):$(id -g) -v "$PWD":/w -w /w node:26-bookworm-slim node --test scripts/tests/test-session-gate.mjs`

- [ ] **Step 3: Implement `resources/js/admin/session-gate.js`** with the exports above. Header comment: what it is, that it has no imports so `node:test` loads it, #699.

- [ ] **Step 4: Run, expect PASS** (`pass 12, fail 0`), same command. Add the `pwa.yml` step.

- [ ] **Step 5: Commit** `feat: add the admin session gate core (#699)`

---

### Task 2: Shared passkey sign-in, used by `/login/`

**Files:**
- Create: `resources/js/passkey-signin.js`
- Create: `scripts/tests/test-passkey-signin.mjs`
- Modify: `resources/js/login.js` (passkey click handler, magic-link success)
- Modify: `.github/workflows/pwa.yml` (step `Shared passkey sign-in (#699)`)

**Interfaces:**
- Consumes: `TOKEN_KEY`, `LOGGED_OUT_KEY` from `./admin/session-gate.js`; `API_BASE` from `./config.js`
- Produces:
  - `passkeySignIn({ authenticate, fetchImpl = fetch }) → Promise<{ token: string, user: object }>`: `POST ${API_BASE}/auth/passkey/login/start` with body `{}` → `authenticate(options)` → `POST …/finish` with `{ response, session_key }`; throws `Error(data.error || 'Authentication failed')` when either answer isn't ok; an `authenticate` rejection (e.g. `NotAllowedError`) propagates unchanged. `authenticate` is injected (callers pass the vendored `startAuthentication`) so the module has no absolute-path import and `node:test` can load it.
  - `storeToken(token: string) → void`: `localStorage.setItem(TOKEN_KEY, token)` and `localStorage.removeItem(LOGGED_OUT_KEY)`
- Backend contract (read-only, confirmed in `backend/routes/auth.js:234-341`): start answers `{ options, session_key }`; finish answers `{ token, user: { id, email, username } }`, 400 `{ error }` for a bad challenge or unknown credential, 401 `{ error: 'Authentication failed' }`. Token claims `{ id, email, username }`.

- [ ] **Step 1: Write the failing tests** (`node:test`; stub `globalThis.localStorage` with a Map-backed object; fake `fetchImpl` records calls):
  - `passkeySignIn sends start, the ceremony, then finish`: start URL ends `/api/auth/passkey/login/start`, body `'{}'`; `authenticate` receives exactly the start's `options`; finish body is `{ response: <authenticate result>, session_key: 'k1' }`; resolves `{ token: 't', user: { id: 'u1' } }`
  - `a refused finish throws the server's message`: finish 400 `{ error: 'Unknown credential' }` → rejects with message `'Unknown credential'`; 401 with no body → `'Authentication failed'`
  - `a cancelled ceremony propagates and finish is never called`: `authenticate` rejects an error with `name: 'NotAllowedError'` → same error, `fetchImpl` called once
  - `storeToken stores the token and clears the logout marker`: marker `'1'` before → after, `adminToken === 't'` and marker absent

- [ ] **Step 2: Run, expect FAIL**: `docker run --rm -u $(id -u):$(id -g) -v "$PWD":/w -w /w node:26-bookworm-slim node --test scripts/tests/test-passkey-signin.mjs`

- [ ] **Step 3: Implement `passkey-signin.js`; switch `login.js`** to `passkeySignIn({ authenticate: startAuthentication })` + `storeToken(data.token)` in the passkey handler, and `storeToken(data.token)` on magic-link success. Keep `login.js`'s messages, button text and `location.replace(next)` exactly as they are.

- [ ] **Step 4: Run, expect PASS** (`pass 4, fail 0`). Re-run Task 1's test (still passes).

- [ ] **Step 5: Commit** `refactor: share the passkey sign-in with /login/ (#699)`

---

### Task 3: The box, wired into `auth.js`, with E2E I19

**Files:**
- Create: `resources/js/admin/session-box.js`
- Modify: `resources/js/admin/auth.js` (`isAuthenticated`, `requireAuth`, `setLogout`, `authFetch`, `authFetchMultipart`)
- Modify: `resources/css/styles.css` (append a `/* ── Session box (#699) */` section using existing tokens, so light and dark both work)
- Modify: `backend/scripts/tests/test-admin-e2e.js` (new block **I19** after I17; update I15 (i); header comment)

**Interfaces:**
- Consumes: Task 1 exports; `passkeySignIn`, `storeToken` (Task 2); `startAuthentication` from `/resources/vendor/simplewebauthn-browser@7.4.0/index.js`; `globalThis.PortfolioSafePath.loginUrlFor`
- Produces:
  - `openSessionBox(previousToken: string|null) → Promise<'same'|'reload'>` (default export not used; named export). One `<dialog class="session-box" aria-labelledby="session-box-title">` with `<h2 id="session-box-title">`, `<button type="button" class="btn-primary session-box-continue">`, `<p class="session-box-message" role="alert">`, `<a class="session-box-login">`. Calling it while open returns the same promise.
    - Continue: button disabled, "Checking…"; `passkeySignIn` → if `sameAccount(previousToken, token)`: `storeToken`, close, resolve `'same'`; else `storeToken`, `location.reload()`, resolve `'reload'`. On error: message "That didn't work. Try again.", button re-enabled with its label, `console.warn('[session] passkey sign-in failed — ' + err.name)`.
    - `storage` listener while open: `storageSignal(...)` `'signed-in'` → close, resolve `'same'`; `'logged-out'` → `location.replace(loginUrlFor(here))`.
  - `auth.js` (signatures unchanged): `isAuthenticated()` uses `tokenIsValid(getToken())`; `authFetch(path, opts)` and `authFetchMultipart(path, formData)` return `gate.fetch(...)` with the same headers as today minus `Authorization` (the gate adds it); `requireAuth()`: valid token → nothing; else marker set → `location.replace(loginUrlFor(here))`; else `gate.signIn()` (not awaited); `setLogout()` sets `adminLoggedOut = '1'` before removing the token, then `/login/` as today. The gate's `prompt` is `(prev) => import('./session-box.js').then(m => m.openSessionBox(prev))`: loaded only when needed, so the vendor module isn't fetched on every admin page.

- [ ] **Step 1: Write the E2E block I19 first** (`// ── I19 (#699): passkey prompt in place`, `console.log('\n🔑 I19 — passkey prompt in place')`). Own profile: `const ctx = await browser.createBrowserContext()`, closed in the block's `finally`. Setup:
  - virtual authenticator on each page that signs in: `cdp.send('WebAuthn.enable')`, `addVirtualAuthenticator({ options: { protocol: 'ctap2', transport: 'internal', hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true } })`, `addCredential({ authenticatorId, credential: { credentialId: <base64 of 16 random bytes>, isResidentCredential: true, rpId: new URL(baseUrl).hostname, privateKey: <base64 PKCS#8 DER of generateKeyPairSync('ec', { namedCurve: 'P-256' })>, userHandle: <base64 of 'admin-e2e'>, signCount: 0 } })`
  - request interception on those pages answers only `POST /api/auth/passkey/login/start` → `{ options: { challenge: <base64url 32 bytes>, rpId, allowCredentials: [], userVerification: 'preferred', timeout: 5000 }, session_key: 'e2e-i19' }` and `POST /api/auth/passkey/login/finish` → records the body, answers `{ token: jwt.sign({ sub: finishSub }, JWT_SECRET, { expiresIn: '5m' }), user: {} }` (`finishSub` defaults to `E2E_ACTOR`). Everything else `continue()`s to the real backend, so the 401s, retries and saves are real.
  - `expiredToken = jwt.sign({ sub: E2E_ACTOR, exp: Math.floor(Date.now() / 1000) - 60 }, JWT_SECRET)`
  - `evaluateOnNewDocument` pushes `securitypolicyviolation` events to `window.e2eCsp`; console errors collected per page

  Assertions (each an `interact('Passkey I19 (x) — …', ok, detail)`):
  - (a) expired token, load `/admin/workspace/notes.html` → URL unchanged; `dialog.session-box[open]` with heading "Your session has ended", exactly one button "Continue with passkey", link "Go to the login page" with `href === '/login/?next=%2Fadmin%2Fworkspace%2Fnotes.html'`; `document.activeElement` is the button; after `keyboard.press('Escape')` still open; click Continue → closed within 8 s, `#note-list` drawn from a held `GET /api/workspace/notes` answered 200, `adminToken` is the finish token, finish called once with `session_key === 'e2e-i19'` and `response.id` equal to the credential id (base64url)
  - (b) mid-edit 401, two tabs: a second page `p2` in `ctx` on the notes page, signed in; in tab 1 open New note, type title `${TEST_PREFIX} I19 note`, write `expiredToken` into tab 1's `localStorage` → tab 2 shows no box (RF5); click save → box; Continue → the `POST /api/workspace/notes` responses are 401 then 201, the note is in the list, the title input value was never cleared
  - (c) cancel keeps the box and the text: expired token, edit the note's body to `I19 kept text`, `WebAuthn.removeCredential` → save → Continue → message "That didn't work. Try again.", box open, button enabled with "Continue with passkey", textarea still `I19 kept text`; `addCredential` back, Continue → saved (PUT 200)
  - (d) other tab closes: both tabs reloaded with `expiredToken` → both show the box; Continue in tab 1 → tab 2's box closes within 5 s and its notes list loads, with no click in tab 2
  - (e) logout: click `#logout-link` in tab 1 → `/login/`, no box; reload tab 2 → `/login/?next=%2Fadmin%2Fworkspace%2Fnotes.html`, no box (RF4)
  - (f) another account: expired token, reload, `finishSub = 'i19-other'`, Continue → a navigation happens (page reloads) and the token's `sub` is `i19-other`
  - (g) no CSP violations (`window.e2eCsp` empty on every page) and no console errors other than the expected `status of 401` resource lines
  - cleanup: delete the `${TEST_PREFIX} I19 note` via the API (`deleteTestData` also catches the `[E2E]` prefix)

  Update **I15 (i)**: a never-logged-in profile on `/admin/settings.html` now shows the box; assert the box's "Go to the login page" `href === '/login/?next=%2Fadmin%2Fsettings.html'`, click it, then keep the existing `/login/?next=` checks unchanged. Update the header comment (line 17) to say I19 uses a virtual authenticator with the passkey endpoints answered by the test.

- [ ] **Step 2: Check syntax**: `docker run --rm -u $(id -u):$(id -g) -v "$PWD/backend":/w -w /w node:26-bookworm-slim node --check scripts/tests/test-admin-e2e.js` → no output, exit 0. (It can't run here; it fails at the next dev deploy if the box isn't built.)

- [ ] **Step 3: Implement `session-box.js`, the `auth.js` wiring and the CSS.** The dialog's `cancel` listener calls `event.preventDefault()`. No inline `style=` for layout; classes only.

- [ ] **Step 4: Verify**: Task 1 and 2 tests pass; `node --check` on `resources/js/admin/session-box.js` and `auth.js` in the same container; optional page check with the Chromium in `portfolio_dev-backend:latest` against a read-only `nginx:alpine` serving the clone: `/admin/workspace/notes.html` with no token shows the box, Escape keeps it, no CSP violation (remove the containers after).

- [ ] **Step 5: Commit** `feat: show the passkey prompt in place when the session ends (#699)`

---

### Task 4: Modules that bypass or redirect around the helper

**Files:**
- Modify: `resources/js/admin/ai-lab.js:33-38` (delete the local `authFetch` wrapper that sends a 401 to `/login/`; call the imported helper directly)
- Modify: `resources/js/admin/ai-lab-github.js:123-126`, `resources/js/admin/dependabot.js:106-109` (delete the `if (res.status === 401) { location.replace('/login/'); return; }` branch; a 401 that survives the retry falls into the existing `!res.ok` error path)
- Modify: `resources/js/admin/cv.js:143-147` (upload via `authFetchMultipart('/cv', fd)`; drop the `getToken` import if unused)
- Modify: `scripts/tests/test-session-gate.mjs` (guard test)

**Interfaces:**
- Consumes: `authFetch`, `authFetchMultipart` (Task 3). No new exports.
- Unchanged on purpose: `push.js` and every Workspace module already call `authFetch` (via `workspace/api.js`), so they are covered with no edit. `workspace/api.js`'s `showError` 401 text stays: a 401 now reaches it only when the retry also failed.

- [ ] **Step 1: Write the failing guard test** `no admin module bypasses the session helper` in `test-session-gate.mjs`: read every `.js` under `resources/js/admin/` plus `resources/js/admin.js` and `resources/js/admin-*.js`; outside `admin/auth.js`, none contains `Bearer` and none contains `location.replace('/login/')` or `location.href = '/login/'`. Failure message names the file.
- [ ] **Step 2: Run, expect FAIL** naming `cv.js`, `ai-lab.js`, `ai-lab-github.js`, `dependabot.js`.
- [ ] **Step 3: Make the four edits.**
- [ ] **Step 4: Run, expect PASS** (`pass 13, fail 0`); `node --check` the four files; the existing E2E I5f and I14 have no 401 assertions (checked), so no E2E edit.
- [ ] **Step 5: Commit** `refactor: route the last admin calls through the session helper (#699)`

---

### Task 5: Docs and final checks

**Files:**
- Modify: `docs/SECURITY.md` (Authentication Flows → passkeys: "Signing in again in place"; token life unchanged; the box never offers email; logout marker; the box runs only from a click; nothing new stored)
- Modify: `docs/TESTING.md` (the two `node --test` lines with expected counts next to `test-push-client.mjs`; I19 paragraph, saying the two passkey endpoints are answered by the test and why; I15 (i) change)
- Modify: `docs/CHANGELOG.md` (`## Unreleased (dev)` → `- **#699:** …` under Added)
- Modify: `CLAUDE.md` (Frontend JS structure: `passkey-signin.js`, `admin/session-gate.js`, `admin/session-box.js`; Auth Model → Login: the in-place prompt)
- Modify: `backend/tests/e2e/pwa.spec.js:143-145` comment only ("it redirects to /login/" → "it shows the sign-in box")

- [ ] **Step 1: Write the docs.**
- [ ] **Step 2: Run all checks**: both `node --test` files (13 and 4 passing), `node --test scripts/tests/test-safe-path.mjs` (unchanged, still passes), `node --check` on the E2E, backend Vitest command (11 known failures only), `git grep -n "setItem('adminToken'" resources/js` shows nothing (every write goes through `storeToken`).
- [ ] **Step 3: Commit** `docs: document the passkey prompt in place (#699)`

---

## Declared area

**Files this branch may change:** `resources/js/admin/session-gate.js` (new), `resources/js/admin/session-box.js` (new), `resources/js/passkey-signin.js` (new), `resources/js/admin/auth.js`, `resources/js/login.js`, `resources/js/admin/ai-lab.js`, `resources/js/admin/ai-lab-github.js`, `resources/js/admin/dependabot.js`, `resources/js/admin/cv.js`, `resources/css/styles.css` (own section), `scripts/tests/test-session-gate.mjs` (new), `scripts/tests/test-passkey-signin.mjs` (new), `.github/workflows/pwa.yml` (two steps), `backend/scripts/tests/test-admin-e2e.js` (I19 + I15 (i) + header comment), `backend/tests/e2e/pwa.spec.js` (comment), `docs/SECURITY.md`, `docs/TESTING.md`, `docs/CHANGELOG.md`, `CLAUDE.md`, this plan.

**Behaviour:** the admin's reaction to a missing, expired or refused token (box in place of a redirect, hold and retry once); logout marker; the login page's token storing (same values, plus clearing the marker).

**Not touched (security core):** `backend/routes/auth.js`, `backend/middleware/authenticate.js`, `backend/utils/serviceToken.js`, rate limiters, JWT signing or expiry, `scripts/config/nginx-security-headers.conf`, `.env` handling. #699 is labelled security, but this part is frontend only and reuses the existing passkey endpoints unchanged.

**Overlap with parallel work:**
- **#549 part 3** (`feature/issue-549-reminders`, backend only so far): this plan doesn't edit `push.js`, `admin/settings.html` or any Workspace editor; they're covered through `authFetch` with no change. Shared files: `test-admin-e2e.js` (I19 appended after I17, I18 is theirs; the **I15 (i)** edit is in #549's block, so if part 3 also edits I15 the merge needs a look), `docs/CHANGELOG.md`, `docs/TESTING.md`, `docs/SECURITY.md` (separate sections), `resources/css/styles.css` and `.github/workflows/pwa.yml` (append-only). All mechanical.
- **#707 batch 2** (PR #718, pino): no shared code; `docs/CHANGELOG.md` only.
- **#715** (merged, header of every HTML page): no HTML change here; the box is built in JS.

---

## Self-review

- **Spec coverage:** box on load and on 401 → T3 (a), T1; one button, exact copy, Checking…, failure text, recovery link → Global Constraints, T3 (a)/(c); nothing lost, retry once, no reload → T1, T3 (b)/(c); calls during the box wait → T1; same account / reload → T1, T3 (f); other tabs → T1 `storageSignal`, T3 (d); logout unchanged + other tabs → T3 `setLogout`, T1, T3 (e); no auto prompt → button-only, Global Constraints; login alerts unchanged → no backend change; CSP → T3 (g); all admin and Workspace pages → gate inside `authFetch` + T4 guard; notification tap → same load path as (a); docs → T5; unit tests (holds, retries once, never loops) → T1.
- **Spec deviation (owner sign-off needed):** the E2E answers `/api/auth/passkey/login/start` and `/finish` itself instead of a real backend sign-in. Reasons: the E2E token has only `sub: 'admin-e2e'` and no user `id`, so `/passkey/register/*` (which reads `req.user.id`) can't register a credential for it; the suite has no database access to create a user; and the admin E2E runs on **prod** deploys too, where a real passkey login writes `auth.login` and can send a login alert (#684) every deploy. The browser side is real (Chromium's virtual authenticator signs a real challenge through the real `startAuthentication`, probed working in `portfolio_dev-backend` with the self-signed cert), and the 401s, retries and saves hit the real backend. The backend passkey login stays covered by `tests/routes/auth-passkey-v13.test.js`.
- **Types:** `openSessionBox(prev) → 'same'|'reload'` matches the gate's `prompt`; `storeToken`, `passkeySignIn`, `TOKEN_KEY`, `LOGGED_OUT_KEY` match across T1–T3.
- **Proportion:** signatures, test names and assertions only; no bodies.
