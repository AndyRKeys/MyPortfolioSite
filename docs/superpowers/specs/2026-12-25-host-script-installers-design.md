# Every non-sudo installer in "Install host scripts" (#665)

_Short design, approved 2026-12-25._

## Intent

The dev deploy option "Install host scripts" (#652) lets a host-side change be tried from a branch without SSH. Every installer that needs no sudo should be part of it, including installers added later. Today the allowlist holds only `install-claude-session.sh`, and nothing notices when a new installer is left off it.

## Goals

- Every tracked `scripts/**/install-*.sh` is on exactly one of two lists: the allowlist (`HOST_SCRIPT_INSTALLERS`) or a new exclusion list with a reason.
- A test fails, with a message that says what to do, when an installer is on neither list, on both, or when a listed path no longer exists.
- The rule is written down where people adding installers will see it: `docs/AI.md`, `docs/TESTING.md`, the PR template's checklist, and the comment above the lists.

## Non-goals

- Changing what the option installs today. Every existing installer other than `install-claude-session.sh` needs root or is ruled out by #629.
- Installing the server health monitor. `install-monitor.sh` writes a sudoers file, and its stale script path is a separate bug.
- Scripts not named `install-*.sh`. `dev-cert.sh` and `db-backup.sh` run from a checkout through cron and have no installed copies to refresh.

## Anti-goals

- An exclusion list that becomes a dumping ground. Each entry carries a reason from a fixed set, and the test refuses any other reason.
- A grep for `sudo` deciding inclusion. A static grep is wrong both ways: `install-claude-session.sh` mentions sudo in hints and in its full install, but its `--refresh` mode needs none. `install-deploy-daemon.sh` only mentions sudo in log hints. The existing dynamic check, which runs each allowlisted installer with a `sudo` that fails, stays the proof of "no sudo".

## Approaches

1. **Discovery test plus an explicit exclusion list (chosen).** The test lists `install-*.sh` with `git ls-files` and checks each against the two lists. The allowlist stays hand-written, so nothing runs on the host that nobody chose (#652's rule that the browser and the trigger never choose what runs).
2. **Auto-discover at deploy time.** The deploy runs every `install-*.sh` that has a `--refresh` mode. Rejected: anything dropped into `scripts/` would then run on the host from a feature branch, against #652's explicit allowlist.
3. **Documentation only.** Rejected: this is the drift that already happened.

## Design

- `scripts/deploy/deploy-lib-checks.sh`: add `HOST_SCRIPT_EXCLUDED=( "path|reason" … )` next to `HOST_SCRIPT_INSTALLERS`. The reasons are `needs-root`, for an installer whose install mode needs sudo or root, and `dev-or-main-only`, for the deploy daemon (#629). The comment above both lists states the rule.
- `scripts/tests/test-deploy-host-scripts.sh`, in "the allowlist" section:
  - every tracked `install-*.sh` appears in exactly one list
  - every listed path exists
  - every exclusion reason is in the fixed set
  - each failure names the file and says what to do (add a `--refresh` mode plus an allowlist entry, or exclude it with a reason)
  - the existing "exactly one installer today" assertion becomes "contains `install-claude-session.sh --refresh`", so adding an installer no longer means editing a count
- Docs: the rule goes in `docs/AI.md` (deploy and ops scripts), `docs/TESTING.md` (test description and expected count), the PR template's checklist, `CHANGELOG.md` Unreleased, and `docs/RUNBOOK.md` if it describes the option's contents.

## Left to the builder

The exact wording of the messages and comments, and how the test lists files (`git ls-files` from `$ROOT`).
