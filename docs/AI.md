# AI Pair Programmer Instructions

Guidelines for AI-assisted development on this project (Claude, Perplexity, or other models).

For high-level direction and current priorities, AI models may treat `ROADMAP.md` as **context only**. The authoritative instructions for how to work on this project are this document (`docs/AI.md`), the style guide, testing guide, and other docs listed in the onboarding prompt.

## Scope Discipline

- **Only make changes explicitly requested** in the linked issue or conversation.
- Treat a clear user request (for example, "Add a CI workflow that runs tests on PRs" or "Fix the Nominatim CSP breakage") as permission to work on that specific task only.
- If you spot an improvement while implementing (e.g. a refactoring that reduces duplication, a performance fix, a missing null check):
  - **If minor and clearly sensible** (e.g. renaming a variable for clarity, fixing an obvious bug): include it in the current PR with a note in the PR description
  - **If significant** (e.g. a larger refactor, architectural change, new abstraction): raise a new GitHub issue instead and continue with the original scope only. Ask the owner before proceeding with the improvement
  - **If unclear whether it's within scope**: ask before acting
- Never convert literal Unicode characters to escape sequences — `—`, `…`, `©`, `✏`, `✈`, `☾`, `−` etc. must stay as-is in source files
- **Preserve existing comments when editing files.** Only remove a comment if it is factually wrong or entirely redundant with the new code. Do not strip comments just because you are rewriting nearby lines — if the comment explained a non-obvious WHY before your edit, it still explains it after.
- If a change requires touching more than the requested lines, flag it and ask first — do not proceed
- Ask before acting if anything is unclear or the scope is ambiguous
- **One PR per issue**, unless issues are explicitly related:
  - Related issues (e.g. #80 and #81 fixing the same feature) can be bundled in one PR
  - Unrelated issues must go in separate PRs
  - If unsure whether issues are related, ask before bundling

## Workarounds and Proper Fixes

**The owner's strong preference is always a proper fix.** Workarounds — commenting out checks, skipping pipeline steps, adding bypass flags, or patching over symptoms — are a last resort reserved for genuine site-down emergencies where there is no time for a correct fix.

If a workaround is unavoidable:

1. Apply the minimum workaround needed to restore service
2. Raise a GitHub issue immediately documenting what was bypassed and why
3. Treat the proper fix as the next highest-priority task — do not move on to other work first
4. Never commit a workaround without a linked issue and a clear `# TODO #N` comment pointing to it

When given a choice between a workaround and a proper fix, always attempt the proper fix first. Only fall back to a workaround if the proper fix would take significantly longer than the urgency of the situation allows.

---

## File Safety

- **Always read the current file from `dev`** immediately before editing — never rely on a version read earlier in the session
- When rewriting an entire file, flag it in the PR description with: ⚠️ Full file rewrite — please check diff carefully for unintended changes

---

## Documentation Hygiene

**Keeping docs up to date is part of every change — not an afterthought.**

Whenever a file is added, moved, renamed, or removed, update all relevant documentation in the **same commit**:

- `README.md` — update any script reference tables, command examples, or directory trees
- `docs/AI.md` — update any paths or workflow steps that reference the changed files
- `docs/TESTING.md` — update script paths, PR template examples, or test commands
- Any other doc that contains the old path or filename

This applies to:

- Scripts being added or reorganised (e.g. moving `scripts/foo.ps1` → `scripts/tests/foo.ps1`)
- Source files being renamed or relocated
- New docs or config files being introduced

The rule: **if the repo structure changes, the docs that describe that structure change in the same commit.**

**Privacy notice (#717):** any change to what the site records about visitors (a new log field, table column, cookie, `localStorage` key, third-party request, alert content) or how long it keeps it updates the table in `docs/SECURITY.md` → "Personal data recorded" in the same PR. Update `/privacy/` (`privacy/index.html`, with its "Last updated" date) too when the change makes the notice untrue or incomplete. **The notice says only what Guernsey's data protection law requires,** in plain words: who, purposes, lawful basis, recipients by category, transfers, how long, rights (the ODPA's "Information to be Given" checklist on odpa.gg). It never describes how security works (alerts, how login attempts are handled, rate limits, log handling).

---

## Markdown List Conventions

Use this rule consistently throughout this file and in all docs written by the AI:

- **Numbered lists** — for ordered sequences where the steps must happen in a specific order (e.g. a deployment procedure, a hotfix process)
- **Bullet lists** — for unordered collections of rules, properties, options, or items where sequence does not matter

---

## Branching Strategy

This project follows a three-tier branching model:

```text
main (production)
 ↑
dev (integration)
 ↑
feature/* or fix/* (per GitHub issue)
```

**Branch naming:**

- `feature/issue-N-short-description` — for new features
- `fix/issue-N-short-description` — for bug fixes
- `release/YYYY-MM-DD` — for production releases (with optional `-N` suffix for same-day releases)
- `hotfix/issue-N-short-description` — for emergency production fixes
- One branch per GitHub issue only

**Critical guardrails:**

- **Security work runs in parallel only when it doesn't overlap.** Security work is anything touching auth, tokens, secrets, rate limiting, crypto, CSP, or untrusted input reaching a shell. There's no fixed limit on how many security branches can be open. These conditions apply instead; they exist because several overlapping security changes at once made a login or token bug impossible to trace to one change.
  1. **Declare the area first.** Before starting, each security branch states in its issue (or the lane brief) the files and behaviour it will touch.
  2. **No shared files.** Two open security branches never touch the same file. The one exception is shared files that every feature adds to: `docs/*.md` (CHANGELOG, TESTING, RUNBOOK, SECURITY…), `resources/css/styles.css` and `backend/scripts/tests/test-admin-e2e.js`. Several branches may each add their own new section there, but never edit lines another open branch added. Conflicts in these files are resolved at merge.
  3. **The shared core is one at a time.** Only one open security branch at a time may touch the shared security core: `backend/routes/auth.js`, `backend/middleware/authenticate.js`, `backend/utils/serviceToken.js`, JWT, session or passkey handling, rate limiters, `scripts/config/nginx-security-headers.conf` (CSP), and `.env`/secret handling.
  4. **Stay inside the declared area.** If a branch finds it needs a file outside that area, it stops and reports. It doesn't quietly widen the area, so the overlap check can run again.
  5. **Deploy and merge one at a time.** Each security PR goes to dev, is verified and merged on its own. Any other open security branch is then updated from the new `dev`, and runs its full suite and a dev deploy again before it merges.

  Ops/infra and other work may proceed in parallel freely.
- **Always develop on a feature or fix branch** (`feature/issue-N-*` or `fix/issue-N-*`). Never commit directly to `dev` or `main`.
- **Pull requests** go `feature|fix/* → dev` for integration testing and review.
- **Release branches** go `release/YYYY-MM-DD → main` when you instruct the AI to prepare a release.
- **Hotfixes** branch from `main`, not `dev`, for emergency production fixes.
- **Never force-push** to shared branches (`dev`, `main`). Only force-push to your own feature branch if absolutely necessary.
- **Only you merge to `main`** — approve all PRs to main. AI creates branches and PRs, you approve merges.
- AI tools must never create branches, push commits, or open PRs on this repo without a specific, current command from you in the conversation.

## Expected AI Workflow

### 1. Issue Creation

If the issue doesn't exist yet, create it on GitHub with:

- Clear title and description
- Steps to reproduce (for bugs)
- Expected vs actual behaviour
- Any relevant context (related PRs, design docs, etc.)

Use the appropriate issue template from `.github/ISSUE_TEMPLATE/` — `bug_report.md` for bugs, `feature_request.md` for new functionality.

**Issue labelling (AI-managed):**

Always apply both a **state label** and any relevant **type labels**:

- **State labels**
  - When starting work on an issue: apply `in progress`.
  - When opening a PR to `dev` for that issue: switch to `awaiting review`.
  - After the PR is merged to `dev` but before it is released to `main`: switch to `awaiting release`.
  - After the change is deployed to production (release PR merged to `main`): switch to `released`. The post-release sync PR closes the issue (see [Release to Production](#5-release-to-production)); close it by hand if it is still open.

- **Type labels** (add all that apply)
  - `bug` / `feature` — based on the issue template or description.
  - `security`, `auth` — auth, WebAuthn, JWT, token, crypto, or sensitive data handling changes.
  - `ops` — deployment scripts, Docker/Compose, CI/test pipeline, server/infra changes.
  - `documentation` — docs-only or docs-heavy work (CHANGELOG, SECURITY, AI/CLAUDE, TESTING, RUNBOOK, etc.).
  - `workflow`, `meta` — process, templates, automation, AI instructions.
  - `high priority` — issues explicitly called out as urgent or blocking.
  - `regression` — re-breaks of previously fixed behaviour, or bugs primarily caught by regression tests.
  - `UI` — CSS/HTML/JS changes that primarily affect layout, styling, or interaction.

The AI is responsible for adding/removing these labels as the issue moves through its lifecycle; do not wait for a separate prompt to update them.

### 2. Planning

Before writing code:

1. Read the issue and any linked context
2. Examine existing code patterns and architecture
3. Comment a plan on the issue before starting work
4. Ask for clarification if requirements are ambiguous

### 3. Implementation

1. Create a `feature/issue-N-*` or `fix/issue-N-*` branch from `dev`
2. Commit regularly with clear messages
3. Keep changes focused — one issue per branch
4. Push commits as you go (don't wait until done)
5. **Prefer proper fixes over workarounds.** Workarounds (commenting out code, skipping steps, adding flags to bypass checks) are a last resort — only acceptable when a site-down incident makes them unavoidable. If a workaround is ever applied in an emergency: raise a GitHub issue immediately, note the workaround explicitly in the issue body, and treat remediation as the next highest-priority task. Never leave a workaround in place and move on.

### 4. PR to Dev

**PR creation is the default.** Once the work is committed and the branch is pushed, open the PR to `dev` automatically — do not ask "shall I open a PR?" first. The standing authorisation is: branch + push + complete work ⇒ open the PR. (You still do **not** merge it — review and merge remain the owner's.) Only skip or defer the PR if the owner explicitly says so for that piece of work, or the work is genuinely incomplete/experimental (say so explicitly).

Once implementation is complete:

1. Raise a PR from the branch → `dev`
2. Link the issue number with `Refs #N`. Never use a closing keyword (`Closes`, `Fixes`, `Resolves`) in the PR or its squash commit message: `dev` is the repo's default branch, so GitHub would close the issue on merge to `dev`, before the release. Issues close at release instead: only the release commit, the release PR's squash message and the post-release sync PR carry `Closes` lines (#729)
3. Include a clear summary of what changed and why
4. Fill in the PR template at `.github/pull_request_template.md` in full — summary, changes, test plan, smoke test checkbox, and documentation checklist
5. Update the linked issue's state label to `awaiting review` (if not already set)
6. Subscribe to the PR's notification thread so the owner receives review activity:
   ```bash
   PR_NUMBER=<number>
   THREAD_ID=$(gh api /notifications --jq ".[] | select(.subject.url | test(\"/pulls/$PR_NUMBER$\")) | .id" | head -1)
   [ -n "$THREAD_ID" ] && echo '{"subscribed":true,"ignored":false}' | gh api -X PUT /notifications/threads/$THREAD_ID/subscription --input -
   ```
7. Wait for review, testing, and approval before merging

The AI does not merge PRs — you will review, test locally, and merge when ready.

**Recommend a squash commit message with every PR.** After opening the PR, post (in the PR description or as a chat reply) a ready-to-copy squash commit message for the owner to paste when squash-merging on test completion. The repo merges via squash, so the PR's individual commits are discarded — this message becomes the permanent history entry. Format it the same as a normal commit: imperative summary ≤50 chars, blank line, a short body covering what changed and why, a `Refs #N` line (never a closing keyword), and the `Co-Authored-By: <actual model name> <noreply@anthropic.com>` footer. Present it in a fenced code block so it can be copied verbatim.

**PR test plans must include:**

- Specific steps to verify the happy path (e.g. exact URL, action, expected result)
- Edge cases to check (e.g. empty state, error handling, mobile view)
- Regression checks for related features that could have been affected
- Any manual setup needed before testing (e.g. seed data, env vars)
- The smoke test checkbox: a reference to `scripts/tests/Test-PRN.ps1` if backend code was touched, or an explicit N/A if not
- The documentation checklist: confirm `docs/CHANGELOG.md` updated and any relevant doc updated, or N/A

**Test plan commands — mandatory rules:**

- Every step that requires a terminal command must include the **exact, copy-paste command** — no placeholders left unexplained, no "run the usual command".
- **Target the dev server first.** The dev server is the canonical test environment (real DB, auth, file uploads). Write the test plan for someone SSHed into `ak-home-server`. **Important:** `dev.andykeys.me` does not resolve from the server itself — use `https://localhost:3001` with `-k` (self-signed cert) for on-server curl commands. `dev.andykeys.me` works only from external machines (browser, Windows). Local Docker is a fallback only — if a step only makes sense locally, label it clearly as `# Local Docker fallback (if dev server unavailable)`.
- Use the correct compose file and service name for the environment being tested: `docker-compose.yml` with services `backend` / `postgres` for the dev server (project `portfolio_dev`) and prod (project `portfolio_prod`); `docker-compose.local.yml` with services `backend` / `postgres` for local laptop dev.
- Add a **comment line above every command** (using `#`) that explains what the command does and why it matters for this specific PR — not just what the tool is, but what you are verifying.
- Include the **expected output or outcome** after each command so the tester knows immediately whether it passed or failed.
- Where a step would normally require waiting (e.g. token expiry), provide a DB command to simulate it rather than leaving the tester to wait.
- Use PowerShell `curl.exe` syntax for HTTP requests run from Windows; use plain `curl` for commands run inside the server or a container.

### 5. Release to Production

When you are ready to release to production, instruct the AI with:

```text
Create a release branch for today and raise a PR to main
```

The AI will:

> **Release branches take one push.** `release/*` is protected: the first push creates the branch, and after that every change must go through a pull request. So everything in steps 1–4 is committed locally before anything is pushed.

1. Create a `release/YYYY-MM-DD` branch from `dev` locally (or `release/YYYY-MM-DD-2`, etc. if already released today). Don't push it yet
2. List the PRs merged to `dev` since the last release, and the issues they reference
3. Work out the release PR's number: the newest issue or PR number plus one (`gh api "repos/AndyRKeys/MyPortfolioSite/issues?state=all&per_page=1" -q '.[0].number'`)
4. Commit, all on the release branch:
   - The entry in `docs/RELEASE_NOTES.md`, with that PR number (see [Doc Lifecycle](#doc-lifecycle) below)
   - The `Unreleased` entries in `docs/CHANGELOG.md` moved under the new release heading
   - Any planning docs whose work is now fully shipped, archived (see [Doc Lifecycle](#doc-lifecycle) below)

   The release commit message ends with one `Closes #N` line per issue the release ships (from step 2). Release PRs are squash-merged, so put the same lines in the release PR's suggested squash message. Merging into `main` closes nothing (it isn't the default branch); the lines take effect when the release reaches `dev` in step 8. This is the only place, with step 8, where a closing keyword is allowed
5. Check it merges into `main` without conflicts (`git merge-tree --write-tree origin/main HEAD`), then push once and immediately raise the PR from `release/YYYY-MM-DD` → `main` with a summary:
   - All features added (with issue numbers)
   - All bugs fixed (with issue numbers)
   - Any breaking changes or deployment notes
   - Links to all related PRs merged since last release
6. Check the PR got the predicted number. If it didn't, say so in the PR and fix the number in the post-release back-merge to `dev`; it can't be pushed to the release branch
7. After the release is deployed to prod (not when the PR opens), move the linked issues from `awaiting release` to `released`, as `CLAUDE.md` says
8. Open the post-release sync PR, `main` → `dev` (merged with a merge commit, taking `main`'s CHANGELOG), with one `Closes #N` line per released issue in its description. `dev` is the default branch, so merging it closes them. Merge it only once the prod deploy has succeeded: if the deploy rolled back, the issues stay open. Afterwards, close by hand any released issue that is still open (#729)

You will:

1. Review the release summary
2. Test any critical paths on `release/YYYY-MM-DD` if needed
3. Approve and merge the PR to `main` (the AI does not merge)
4. The deployment script will pull from `main` and go live
5. Once the prod deploy has succeeded, merge the `main` → `dev` sync PR, which closes the released issues

### 6. Hotfixes (Emergency Production Fixes)

If a critical bug is discovered on production:

1. Instruct the AI to create a hotfix: `Create hotfix/issue-N-short-description for the production bug`
2. The AI will branch from `main`, fix, commit, and raise a PR → `main`
3. You review and approve the hotfix PR
4. After merging to `main`, instruct: `Merge hotfix into dev to keep branches in sync`
5. The AI will merge `main` back to `dev`
6. A hotfix entry is appended to `docs/RELEASE_NOTES.md`
7. Update the linked issue's state label to `released` and close it once the hotfix is live on `main`.

### Branching diagram

```text
main  ←(you approve)── release/YYYY-MM-DD ←── dev ←── feature/issue-N-*
 ↑                                              ←── fix/issue-N-*
 └── hotfix/issue-N-* ────────────────────────(emergency fixes only)
```

## Doc Lifecycle

Planning documents in `docs/` have a lifecycle — they should be kept tidy as work progresses.

### Planning docs

| State | What to do |
|-------|------------|
| Work in progress | Leave the plan doc in place |
| Partially complete | Add a `> ⚠️ Partially actioned — see issue #N` note at the top |
| Fully shipped in a release | Move to `docs/archive/` with no other changes |
| Superseded / abandoned | Move to `docs/archive/` and add a note explaining why |

- **Never delete** planning docs — they are useful historical context
- **Never edit** the content of an archived doc — only add a header note if needed
- `docs/archive/` is a flat folder; no sub-folders needed

### Release notes (`docs/RELEASE_NOTES.md`)

The AI maintains `docs/RELEASE_NOTES.md` as a running log of all production releases. Each release entry is **prepended** (newest first) in this format:

```markdown
## Release YYYY-MM-DD[-N]

**Released:** YYYY-MM-DD  
**Branch:** release/YYYY-MM-DD[-N]  
**PR:** #N  
**Closes:** #N, #N

### Features
- feat(#N): short description

### Bug Fixes
- fix(#N): short description

### Breaking Changes / Deployment Notes
- None  (or describe anything requiring manual steps on the server)

---
```

- Hotfixes get their own entry with a `🔥 Hotfix` prefix on the version line
- The file is created automatically on first release if it does not exist
- Do not manually edit this file — let the AI maintain it at release time

### When to action doc lifecycle

The AI performs doc lifecycle steps **as part of the release PR commit**, so the release branch contains both the code and the updated docs in one coherent snapshot. That commit has to exist before the branch is first pushed (see [section 5](#5-release-to-production) — release branches take one push).

---

## Commit Conventions

Follow imperative style with optional Co-Authored-By:

```text
Short imperative summary (50 chars max)

Optional explanation if the why isn't obvious.

Co-Authored-By: AI Model Name <noreply@ai-provider.com>
```

Replace "AI Model Name" with your actual model (e.g., `Claude Haiku`, `Perplexity Sonar`, `GPT-4`).

**Examples:**

- ✅ `fix(#81): use /api as API_BASE in blog-post.js`
- ✅ `feat(#78): add travel-post detail page`
- ✅ `refactor: simplify lightbox initialization`
- ❌ `Fixed bug` (too vague, missing scope)
- ❌ `WIP` (incomplete, no description)

## Developer Environment

### Terminal

- **Preferred terminal: PowerShell** (Windows). Use PowerShell syntax for all shell commands, scripts, and examples provided by the AI.
- Use backtick (`` ` ``) for line continuation, not `\`.
- Use `curl.exe` (not `curl`) to invoke real curl — `curl` in PowerShell is an alias for `Invoke-WebRequest` and behaves differently.
- Escape inner double-quotes in `-d` bodies with `\"` when using `curl.exe`.
- For multi-line `curl.exe` commands:

```powershell
curl.exe -s -X POST http://localhost/api/contact `
  -H 'Content-Type: application/json' `
  -d '{\"name\":\"Test\",\"email\":\"test@example.com\",\"message\":\"Hello\"}'
```

- Bash scripts (`*.sh`) are still used for server-side operations and Docker. When providing commands intended to run on the server (`ak-home-server`) or inside a container, Bash syntax is correct. When providing commands to run on your local Windows machine, use PowerShell.

## Code Style

**See [docs/STYLE_GUIDE.md](./STYLE_GUIDE.md) for the full coding style guide** — naming conventions, alignment & whitespace rules, JavaScript, CSS, HTML, and Express patterns.

Key points summarised here:

### Comments

Keep comments **concise and rare**. Add them only when:

- The logic is unusual or non-obvious
- Explaining a workaround for a specific bug
- Documenting a hidden constraint or invariant
- The code does something surprising

Do NOT comment:

- What the code does (use clear variable names instead)
- The current task (that belongs in PR descriptions)
- Obvious operations

**Examples:**

```javascript
// Good: explains why, not what
var dateObj = new Date(String(d).slice(0, 10) + 'T00:00:00');

// Bad: obvious
var name = user.name; // Get the user's name
```

### HTML / CSS / JS

**ES Modules & Code Organization**

- Frontend uses ES modules for all JavaScript (no inline scripts except minimal setup)
- Create shared utilities in `resources/js/utils/*` instead of duplicating functions
- Example patterns: `escapeHtml()`, `formatVisitDate()`, `formatRelativeDate()` are shared exports
- Import utilities as: `import { escapeHtml, formatVisitDate } from './utils/html.js'`
- Avoid copy-pasting logic across multiple files — extract to utils first

**HTML & CSS**

- Keep CSS organized by component/feature
- Prefer editing existing files over creating new ones
- Delete unused code completely (no `// removed` comments)
- Use semantic HTML (`<article>`, `<header>`, `<nav>`, `<button>` with proper `aria-` attributes)

**JavaScript**

- Use vanilla JS — jQuery has been fully removed (#385)
- Use `const/let` in modern ES modules
- For security-critical operations (escaping, DOM manipulation), always use shared utilities
- Prevent XSS: escape user input with `escapeHtml()` before setting `innerHTML`
- Prevent SQL injection: use parameterized queries on backend (never string concatenation)

**Design Patterns (Anti-Debt)**

- **DRY (Don't Repeat Yourself):** Extract repeated logic to utilities or shared functions
- **Single Responsibility:** Each function/module has one clear purpose
- **No Quick Fixes:** If tempted to duplicate code, create a utility instead
- **Testability:** Write utilities to be testable independently of DOM

## Debugging & Logging (build it in, don't bolt it on)

Recent work has lost significant time to deployment bugs and blind debugging. Observability is **part of the change, not a follow-up**. This is a roadmap priority (`ROADMAP.md` §3.5) — treat it as a working rule, not an aspiration.

**Logging is part of the implementation:**

- When adding or modifying a backend route, deploy step, or any non-trivial flow, add **structured log lines at the meaningful decision points** (entry with relevant identifiers, external-call outcomes, the branch taken, failure reasons) — not just on the happy path.
- Use the shared Pino logger (`backend/utils/logger.js`) in backend runtime code — no bare `console.log`/`console.error`. Give messages a consistent `[area] message — context` prefix (e.g. `[auth/email/send] token inserted — user=...`). A new log prefix should be unique enough to grep for and to distinguish new code from old.
- Log the **why** of a failure, not just that it failed: include the error, the inputs that mattered (never secrets), and what was expected.
- **Never log secrets** — `.env` values, JWTs, tokens, refresh tokens, password hashes. Redaction is a deliberate, reviewable choice.

**Debuggability is a deliverable:**

- A change is not done until you can answer "if this breaks in prod, how would we know, and how would we diagnose it from logs alone?" If the answer is "we couldn't", add the logging before opening the PR.
- For deploy/infra changes, prefer fail-loud over fail-silent: surface warnings (orphan containers, port conflicts, env-var gaps) as hard failures, not buried output.
- When you fix a bug, leave behind the log line that would have made it obvious — that's how the next instance gets caught in minutes, not hours.

**PR expectations:**

- The PR description should note what logging/observability was added and how a failure would surface.
- Diagnostic scripts or temporary verbose logging used while debugging should either be cleaned up or, if generally useful, kept deliberately and mentioned in the PR — not left as accidental noise.

## Architecture Notes

- **Frontend:** ES modules for JavaScript, shared utilities in `resources/js/utils/*`; HTML/CSS, vanilla JS only; no build step
- **Backend:** Node.js/Express (ES modules), PostgreSQL with parameterized queries
- **Reverse proxy:** Nginx (`/api/*` → backend, `/*` → static files)
- **Auth:** JWT + WebAuthn/FIDO2 passkeys
- **Dev setup:** Docker Compose (recommended) or manual Node + PostgreSQL
- **Host-side installers (#665):** name a script that installs copies on the host `install-*.sh`. If it can refresh its copies without sudo, give it a `--refresh` mode that only swaps script copies and add it to `HOST_SCRIPT_INSTALLERS` in `scripts/deploy/deploy-lib-checks.sh` (plus a `_host_script_result` case), so the dev deploy's **Install host scripts** option runs it. Otherwise add it to `HOST_SCRIPT_EXCLUDED` with its reason (`needs-root` or `dev-or-main-only`). `scripts/tests/test-deploy-host-scripts.sh` fails for an installer on neither list.

## Testing Before Merge

> ⚠️ **Dev runs in Docker — do not run `npm test` directly on your local machine.** The canonical test environment is the backend container.

**See [docs/TESTING.md](./TESTING.md) for the full testing guide**, including test structure, what is/isn't tested, a template for new test files, and CI notes.

### Running the test suite

```powershell
# 1. Ensure the dev environment is running
. scripts\dev\dev-local.ps1 up

# 2. Run the full test suite inside the backend container
. scripts\dev\dev-local.ps1 test

# 3. Run with coverage report
. scripts\dev\dev-local.ps1 test:coverage
```

### PR smoke test scripts

Every PR that touches backend code **must** include a `scripts/tests/Test-PRN.ps1` smoke test script (where N is the PR number). This script is the definitive checklist for verifying the PR.

- The PR template's **Smoke Test** section must be ticked before requesting review
- It needs only PowerShell, not bash or WSL
- Run it from Windows against the dev server: `.\scripts\tests\Test-PRN.ps1 -BaseUrl https://dev.andykeys.me:3001 -Insecure`

### Dev sample data for new features

A feature that adds a new kind of content the owner creates (a new table of items, like trips or Workspace notes) **must add sample data for it to the dev seed in the same PR** (owner rule, 2026-12-27, #731). On a fresh or reset dev database every page should show realistic content, not an empty list.

- Add the samples to `backend/scripts/seed-data.js` and a kind to `SAMPLE_KINDS` in `backend/utils/devSeed.js`, saved through the same insert function the create route uses (in the route or its `utils/` module) with `{ isSample: true }`. This is the one way `is_sample` is set; no request schema has the field.
- Give the new table an `is_sample` column (in a new migration and `schema.sql`; child rows that are deleted with their parent, like a trip's bookings, need none), and make Add (skip by title), Count, Remove and older copies cover it. The Deploy page's sample data card and `seed-dev-data.sh` / `--seed` then pick it up.
- Samples must be safe on dev: nothing dated so it sets off pushes, reminders or scheduled jobs by itself, and nothing that changes dev's behaviour (for trips: no trip covering today).
- Test it in `backend/tests/db/devSeed.db.test.js`: added once, skipped the second time, removed by Remove, the owner's own items left alone.
- Not needed for settings, logs or system tables, or for features with nothing to seed. Say so in the PR's **Setup required before testing**.

### What to verify

- Regression baseline runs automatically server-side post-deploy via `scripts/tests/test-regression.sh` — check `[regression]` line in deploy output
- Run `.\scripts\tests\Test-PRN.ps1` from Windows against the dev server — all PR-specific checks must pass
- Verify the golden path and edge cases manually for UI changes
- Check for regressions in related features
- Type checking and linting provide code correctness, **not feature correctness** — test the behaviour
- When providing manual test commands, use `curl.exe` PowerShell syntax (see Developer Environment above)
- **See [docs/TESTING.md](./TESTING.md)** for the full testing guide, including how to capture verbose test output to a file while keeping live terminal feedback

## Database

- PostgreSQL with UUID PKs and unique slug constraints
- Schema migrations are idempotent (use `IF NOT EXISTS`)
- Never use transaction-blocking operations in production code
- Use parameterized queries to prevent SQL injection

## Security

- Sanitize HTML output to prevent XSS
- Use parameterized queries for SQL
- Validate user input at system entry points only
- Never log or commit sensitive data (`.env`, tokens, API keys)
- **Trip emails are read only to debug extraction, only through the viewer.** Forwarded trip emails are the owner's real bookings. An AI helper may read one only when the owner has asked for a trip extraction problem to be looked into, and only through `backend/scripts/trip-mail-view.js` inside the **dev** backend container (it refuses anywhere else, prints to the screen only, and masks email addresses, phone numbers, card and account numbers and link query strings; names and booking references stay visible by the owner's choice). The one exception to "only when asked": while working on the trip mail reader, an AI helper may run the benchmark, `backend/scripts/trip-mail-bench.js`, inside the **dev** backend container (`docker compose exec backend node scripts/trip-mail-bench.js [--ctx …] [--no-pdf] [--no-focus]`) whenever it needs to, without asking each time, because it prints scores and counts only: never a subject, body, value, reference, place, date, title or log id (owner's decision, 2027-01-01, #760). The viewer keeps its "only when the owner has asked" condition, because it prints content. Never read the mailbox another way: no direct Graph calls, no ad-hoc scripts, no reading message content from the database. Nothing from an email goes into the repo, issues, PRs, commits, squash messages, logs, AI memory or test fixtures: fixtures are made up in the same layout, and findings are written as patterns ("the arrival time sits on the line after the airport name"), never as content. The trips forwarding address itself never appears in the public repo either.
- **Keep the CSP allowlist in lockstep.** Any change that adds or moves an external resource — a `<script>`/`<link>`/font/image source, an inline script or style, or a `fetch`/XHR to a new origin — must update `scripts/config/nginx-security-headers.conf` in the **same PR** and be verified to load in a browser. A missed entry is blocked **only in prod** (where the CSP is enforced) and breaks that feature silently; Vitest cannot catch it. Enforcement is per-resource (one violation blocks one resource, not the whole page), but a single directive line governs a whole *class* of resources — so a wrong or over-tightened line (e.g. dropping `'self'` from `script-src`) has site-wide blast radius. Treat edits to this file as high-risk. (Prior incidents: Nominatim geocoding, #330.)

## Hotfixes

For urgent production bugs that can't wait for the normal release cycle:

1. Branch from `main` as `hotfix/issue-N-short-description`
2. Fix, commit, and raise a PR → `main` with a hotfix summary
3. After merging to `main`, merge back to `dev` to keep branches in sync
4. Append a hotfix entry to `docs/RELEASE_NOTES.md`
5. Update the linked issue's state label to `released` and close it once the hotfix is live on `main`.

Pattern: `hotfix/issue-N-* → main` (you approve), then `main → dev`

## Context for AI Models

When working with this project:

- **Architecture:** Nginx reverse proxy (`/api/*` → Node backend), static frontend served by Nginx
- **Database:** PostgreSQL with UUID primary keys, idempotent schema migrations
- **Frontend:** No build step — vanilla JS/HTML/CSS (jQuery fully removed, #385)
- **Stack:** Node.js/Express backend, WebAuthn/JWT auth, fully containerised (Docker Compose — PM2 retired, #165/#179)
- **Deployment:** Script-driven Docker Compose deploy (`switch-branch.sh` → `deploy.sh --env prod` → `docker compose -f docker-compose.yml up -d --build`); rebuilds and recreates affected containers
- **Terminal:** Developer uses PowerShell on Windows. Provide PowerShell-compatible commands for local machine operations. Bash is correct for server (`ak-home-server`) / container operations.
- **Testing:** All tests run inside the Docker backend container via `docker compose exec`. Never instruct the developer to run `npm test` directly on their local machine.

See README.md for full details, scripts, and local dev setup.

## When in Doubt

1. Check README.md for architecture and deployment info
2. Check [docs/STYLE_GUIDE.md](./STYLE_GUIDE.md) for naming, formatting, and code organisation rules
3. Check [docs/TESTING.md](./TESTING.md) before adding or modifying tests
4. Check [docs/DATABASE.md](./DATABASE.md) before adding or changing any routes, migrations, or queries
5. Check [docs/SECURITY.md](./SECURITY.md) before touching auth, sessions, or input handling
6. Check [docs/DEPENDENCIES.md](./DEPENDENCIES.md) before adding, updating, or removing a dependency
7. Check [docs/TERMINOLOGY.md](./TERMINOLOGY.md) for the canonical name of the host, environments, services, or branches — never invent or reuse old names (e.g. "the Pi", `portfolio-server`)
8. Check `.github/pull_request_template.md` when raising a PR — every section must be filled in
9. Check `.github/ISSUE_TEMPLATE/` when creating an issue — use `bug_report.md` or `feature_request.md` as appropriate
10. Review recent commits to match code style
11. Ask: "Is this change isolated, testable, and reversible?"
12. If a task is too large, break it into smaller PRs
13. Test inside the Docker container before proposing changes — use `. scripts\dev\dev-local.ps1 test`
