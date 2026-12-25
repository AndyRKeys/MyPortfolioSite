# Every Non-sudo Installer in "Install host scripts": Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Every tracked `scripts/**/install-*.sh` is either on the "Install host scripts" allowlist or excluded with a fixed reason, and a test that runs in CI enforces it.

**Architecture:** A new `HOST_SCRIPT_EXCLUDED` array sits next to `HOST_SCRIPT_INSTALLERS` in `deploy-lib-checks.sh`. The existing `test-deploy-host-scripts.sh` lists installers with `git ls-files` and checks them against both arrays. The deploy-scripts workflow runs the test whenever any installer changes or is added.

**Tech Stack:** bash, git, GitHub Actions path filters.

**Spec:** `docs/superpowers/specs/2026-12-25-host-script-installers-design.md`

## Global Constraints

- Exclusion reasons are exactly `needs-root` or `dev-or-main-only`. Anything else fails the test.
- The allowlist entry format stays `name|path|--refresh`. The exclusion entry format is `path|reason`.
- Nothing at deploy time discovers installers. The allowlist stays hand-written (#652).
- No static `sudo` grep decides inclusion. The existing failing-`sudo` dynamic run stays the proof.

## Review Focus

1. **A new installer added in a PR that touches no other deploy file.** The workflow must still run. Add `'scripts/**/install-*.sh'` to `deploy-scripts.yml` paths (Task 1).
2. **An installer that is deleted or renamed but left on a list.** The test fails, naming the stale path (Task 1, test `listed-paths-exist`).
3. **The same installer on both lists.** The test fails (Task 1).
4. **An untracked scratch `install-foo.sh` in a working copy.** It is ignored, because the test lists tracked files only (`git ls-files`).
5. **The test run outside a git checkout**, e.g. from an exported tarball. Discovery reports a clear FAIL (`git ls-files` failed) instead of passing on an empty list.

---

### Task 1: Exclusion list and coverage test

**Files:**
- Modify: `scripts/deploy/deploy-lib-checks.sh:590-608` (comment and lists)
- Modify: `scripts/tests/test-deploy-host-scripts.sh:35-49` ("the allowlist" section)
- Modify: `.github/workflows/deploy-scripts.yml` (`paths` and the header comment)

**Interfaces:**
- Produces: `HOST_SCRIPT_EXCLUDED` (bash array of `path|reason`), read only by the test.

- [ ] **Step 1: Write the failing tests** in the "── the allowlist" section of `test-deploy-host-scripts.sh`:
  - Replace "exactly one installer today" with `contains install-claude-session.sh --refresh`, which passes if any entry equals `claude-session|scripts/setup/install-claude-session.sh|--refresh`.
  - `every exclusion has a known reason (needs-root | dev-or-main-only)`
  - `every listed installer exists in the repo`. This covers both arrays, and `OUT` names the missing paths.
  - `no installer is both allowlisted and excluded`
  - `every install-*.sh is allowlisted or excluded`. It uses `git -C "$ROOT" ls-files 'scripts/**/install-*.sh'`. When `ls-files` fails or returns nothing, fail with "could not list installers". `OUT` names each unlisted path with: `add a --refresh mode that needs no sudo and an entry in HOST_SCRIPT_INSTALLERS, or add "path|needs-root" (or dev-or-main-only) to HOST_SCRIPT_EXCLUDED in deploy-lib-checks.sh`.
  - `self-check: an unlisted installer is caught`. Run the coverage function over a list holding a fake `scripts/x/install-new.sh` and assert that it reports it. To allow this, put the coverage check in a small function, `unlisted_installers <file-list>`, that prints the unlisted paths.

- [ ] **Step 2: Run the test and check that it fails**

Run: `bash scripts/tests/test-deploy-host-scripts.sh`
Expected: failures for the exclusion and coverage assertions (`HOST_SCRIPT_EXCLUDED` is not defined yet), naming the five unlisted installers.

- [ ] **Step 3: Add `HOST_SCRIPT_EXCLUDED` to `deploy-lib-checks.sh`**, directly after `HOST_SCRIPT_INSTALLERS`:
  - `scripts/deploy/install-deploy-daemon.sh|dev-or-main-only`
  - `scripts/infra/install-certbot-hooks.sh|needs-root`
  - `scripts/monitoring/install-monitor.sh|needs-root`
  - `scripts/setup/install-dev-autostart.sh|needs-root`
  - `scripts/setup/install-prod-autostart.sh|needs-root`

  Rewrite the comment above both arrays to state the rule. Every `install-*.sh` goes on one list. An installer that can refresh its copies without sudo goes on the allowlist, with a `--refresh` mode and a `_host_script_result` case. The two reasons are defined there. `test-deploy-host-scripts.sh` enforces it.

- [ ] **Step 4: Add `'scripts/**/install-*.sh'` to the workflow paths** in `deploy-scripts.yml`, and mention #665 in the header comment.

- [ ] **Step 5: Run the test and check that it passes**

Run: `bash scripts/tests/test-deploy-host-scripts.sh`
Expected: `Failed: 0`. Note the new `Passed:` count for Task 2.

Also run `bash -n scripts/deploy/deploy-lib-checks.sh` and `bash scripts/tests/test-deploy-dry-run.sh`, which also sources the lib. Expected: both pass.

- [ ] **Step 6: Commit**

```bash
git add scripts/deploy/deploy-lib-checks.sh scripts/tests/test-deploy-host-scripts.sh .github/workflows/deploy-scripts.yml
git commit -m "test(ops): every installer allowlisted or excluded (#665)"
```

### Task 2: Documentation

**Files:**
- Modify: `docs/AI.md`. Add a short "Host-side installers" rule under Architecture Notes or Code Style, whichever already covers scripts. Name installers `install-*.sh`. Give one that needs no sudo a `--refresh` mode that only swaps copies, and add it to `HOST_SCRIPT_INSTALLERS`. Otherwise add it to `HOST_SCRIPT_EXCLUDED` with its reason.
- Modify: `docs/TESTING.md:127-130`. In the test description, replace "holds exactly `install-claude-session.sh --refresh`" with the coverage rule and the two reasons, and update the `expect: Passed: N` count.
- Modify: `docs/RUNBOOK.md:550`. Change "Today that is only …" so it points at the two lists and says why each other installer is excluded (root, or #629).
- Modify: `.github/pull_request_template.md` Documentation section. Add one checkbox: `New install-*.sh script: on HOST_SCRIPT_INSTALLERS (no sudo, --refresh) or HOST_SCRIPT_EXCLUDED with a reason`.
- Modify: `docs/CHANGELOG.md`. Add an `[Unreleased]` entry under the right heading.

- [ ] **Step 1: Make the edits above.**
- [ ] **Step 2: Verify** that `grep -n "exactly .install-claude-session" docs/TESTING.md docs/RUNBOOK.md` returns nothing, and that the TESTING count matches Task 1's output.
- [ ] **Step 3: Commit**

```bash
git add docs/AI.md docs/TESTING.md docs/RUNBOOK.md docs/CHANGELOG.md .github/pull_request_template.md docs/superpowers
git commit -m "docs: rule for host-side installers (#665)"
```
