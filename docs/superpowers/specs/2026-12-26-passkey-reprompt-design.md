# Passkey prompt in place when the admin session ends (#699 part 1): short design

**Status:** approved by the owner 2026-12-26. Part 2 of #699 (longer, revocable sessions with a cookie) is separate and later.

## Intent

The admin is now an installed app with push notifications (#549). The login lasts 1 hour (`JWT_EXPIRY`, in `localStorage` as `adminToken`), so opening the app or tapping a notification often means a trip to the login page, then back. The owner wants signing in again to take **one tap and a fingerprint or face check, right where he is**, with nothing lost.

## Goals

- When the session has ended, the current page shows a small box: **"Your session has ended"** with one button, **Continue with passkey**. One tap starts the passkey check; on success the box closes and the page carries on.
- **Nothing is lost:** the admin request that failed because the session ended is sent again after the passkey check, so a note, post or setting being saved goes through. No page reload.
- Works on every admin page and Workspace page, and when the app opens from a notification tap.
- Several tabs: signing in on one closes the box on the others.

## Non-goals

- Longer sessions, refresh tokens, cookies, revocation: #699 part 2.
- Changing the token's life (stays 1 hour) or any backend route. It reuses `POST /api/auth/passkey/login/start` and `/finish`.
- Email magic links in the box. **Owner decision:** email links are for first setup and recovery and stay on `/login/` only.

## Anti-goals

- Typed work lost because the session ended mid-save.
- The box appearing after an explicit **Logout** (that still goes to `/login/`).
- A loop of prompts, or the passkey check starting without a tap (iOS and some browsers block that, so behaviour would differ by device).
- Any new place the token is stored or logged.

## Approaches considered

1. **In-place prompt, one tap.** Chosen by the owner.
2. **Automatic passkey prompt with no tap.** Blocked without a user gesture on iOS Safari and some others: inconsistent.
3. **Silently renewing the token while active.** That is a longer session in effect, which needs revocation first: part 2.

## Design

- **When the box appears:**
  - an admin page loads with no token or an expired one (replacing `requireAuth()`'s redirect to `/login/?next=…`, `resources/js/admin/auth.js`)
  - any admin API call answers **401**
  
  All admin API calls go through one place, so this is caught once. Today `authFetch`/`authUpload` in `admin/auth.js` and `workspace/api.js` exist, and a few modules call `fetch` directly or handle 401 themselves (`ai-lab.js`, `ai-lab-github.js`, `dependabot.js`, about 78 call sites). Route them through the shared helper, which waits for the passkey check and retries the request once.
- **The box:** a modal dialog over the page (focus moved into it, Escape doesn't dismiss it, the page behind is inert). Its text: "Your session has ended". Its button: **Continue with passkey**.
  - While checking: "Checking…".
  - On cancel or failure: "That didn't work. Try again." The button stays. Nothing typed on the page is touched.
  - **Builder's call:** a small "Go to the login page" link for recovery when no passkey is available on this device (e.g. a new browser). It goes to `/login/?next=<this page>`. The owner's decision means no email-link button in the box; a plain link to the login page, where email recovery lives, is consistent with that.
- **After success:** store the new token, close the box, retry each request that was held (once), and resolve the original callers as if nothing had happened. Requests made while the box is open wait and go after sign-in.
- **The same account only:** if the passkey belongs to a different user than the expired token, treat it as a fresh login: reload the page.
- **Other tabs:** listen for the `storage` event on `adminToken`. A new valid token closes the box and releases held requests in that tab.
- **Logout:** unchanged, goes to `/login/`. Logging out in one tab sends the others to `/login/` on their next request, not to the box. Builder's call on the mechanism, e.g. a `loggedOut` marker in storage.
- **Login alerts (#684):** unchanged. A passkey sign-in is a login and alerts only from a new network or browser, as today.
- **CSP:** no inline code. The modal markup is built in JS or is a shared fragment.

## Tests

- Admin E2E, a new self-contained block (next free number on `dev` at build time; I14, I15 and I17 are used, I16 is reserved for #621, I18 for #549 part 3). Use Chrome's **virtual WebAuthn authenticator** (CDP `WebAuthn.addVirtualAuthenticator`) and its own browser profile (`browser.createBrowserContext()`):
  - an expired token on page load shows the box (not `/login/`), and Continue signs in and the page loads
  - a save that hits 401 mid-edit is retried after the passkey and the edit is saved
  - a cancelled passkey keeps the box, and the typed text is still there
  - a second tab's box closes after signing in on the first
  - Logout still goes to `/login/`
  - no console errors and no CSP violations
- Unit (node:test) for the shared helper: holds and retries once, never loops, a 401 after a fresh sign-in isn't retried again.
- Docs: `SECURITY.md` (auth model: re-prompt in place, token life unchanged), `TESTING.md`, `CHANGELOG.md`.

## Left to the builder

The modal's markup and styling (match the admin look, light and dark), the helper's exact API, which modules need migrating to it, and the logout marker.
