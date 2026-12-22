#!/usr/bin/env bash
# install-deploy-daemon.sh — install the deploy daemon outside any repo checkout.
#
# Why (#629 review): the daemon switches ~/MyPortfolioSite-dev to whatever
# branch the dashboard deploys. If systemd ran the daemon from that checkout,
# a restart or reboot would start whatever daemon code the last-deployed
# feature branch carries — and that daemon also runs prod deploys. So systemd
# runs a fixed, installed copy instead:
#
#   ~/.local/lib/deploy-daemon/
#     current -> releases/<UTC time>-<sha7>     (symlink, swapped atomically)
#     releases/<UTC time>-<sha7>/
#       deploy-daemon.sh  output-lib.sh  git-ownership-lib.sh  INSTALLED
#
# Only the daemon's own code is installed. The scripts it calls (switch-branch.sh,
# deploy.sh, rotate-log.sh) still come from the repo being deployed.
#
# When it is refreshed:
#   - automatically by deploy.sh after a clean prod deploy of main (released code)
#   - by hand, from a checkout on dev or main (first install, or to try a daemon
#     change on dev before release)
# Never from any other branch. The running daemon keeps its old code until
# it is restarted: sudo systemctl restart deploy-daemon
#
# Usage:
#   bash scripts/deploy/install-deploy-daemon.sh [--source <repo>] [--target <dir>]
#     --source  repo to install from (default: the repo this script is in)
#     --target  install dir (default: $DEPLOY_DAEMON_INSTALL_DIR or
#               ~/.local/lib/deploy-daemon)
#
# Env: DEPLOY_DAEMON_KEEP_RELEASES (default 3), DEPLOY_DAEMON_UNIT_FILE
#      (default /etc/systemd/system/deploy-daemon.service; read only, to warn
#      if it still starts the daemon from somewhere else).
#
# Exit codes:
#   0  installed, or already up to date (nothing changed)
#   1  usage error
#   2  source is not a git repo, or a daemon file is missing / untracked
#   3  source is on a branch other than dev or main (or a detached HEAD)
#   4  a daemon file has uncommitted changes
#   5  a daemon file fails bash -n
#   6  unsafe target (inside a git checkout, or 'current' is not a symlink),
#      or run as root
#   7  copying or switching the install failed (old install left as it was)
set -euo pipefail

# Everything deploy-daemon.sh sources from its own folder. test-install-deploy-daemon.sh
# checks this list against the daemon's ". \"$DAEMON_DIR/…\"" lines.
DAEMON_FILES=(deploy-daemon.sh output-lib.sh git-ownership-lib.sh)
ALLOWED_BRANCHES=(dev main)

SOURCE=""
TARGET="${DEPLOY_DAEMON_INSTALL_DIR:-${HOME}/.local/lib/deploy-daemon}"
KEEP="${DEPLOY_DAEMON_KEEP_RELEASES:-3}"
UNIT_FILE="${DEPLOY_DAEMON_UNIT_FILE:-/etc/systemd/system/deploy-daemon.service}"

log()  { printf '[deploy-daemon-install] %s\n' "$*"; }
die()  { local rc="$1"; shift; printf '[deploy-daemon-install] ERROR: %s\n' "$*" >&2; exit "$rc"; }

while [ $# -gt 0 ]; do
  case "$1" in
    --source) [ $# -ge 2 ] || die 1 "--source needs a path"; SOURCE="$2"; shift 2 ;;
    --target) [ $# -ge 2 ] || die 1 "--target needs a path"; TARGET="$2"; shift 2 ;;
    -h|--help) sed -n '2,44p' "${BASH_SOURCE[0]}"; exit 0 ;;
    *) die 1 "unknown argument '$1' — usage: install-deploy-daemon.sh [--source <repo>] [--target <dir>]" ;;
  esac
done
[ -n "$SOURCE" ] || SOURCE="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
[[ "$KEEP" =~ ^[0-9]+$ ]] && [ "$KEEP" -ge 1 ] || die 1 "DEPLOY_DAEMON_KEEP_RELEASES must be a number >= 1 (got '$KEEP')"

# Root would leave root-owned files the daemon user can't prune or replace
[ "$(id -u)" -ne 0 ] || die 6 "do not run as root — run as the user the daemon runs as (User= in deploy-daemon.service)"

# ── Source: a clean dev or main checkout
git -C "$SOURCE" rev-parse --is-inside-work-tree > /dev/null 2>&1 \
  || die 2 "source '$SOURCE' is not a git checkout"
SOURCE="$(git -C "$SOURCE" rev-parse --show-toplevel)"
BRANCH="$(git -C "$SOURCE" symbolic-ref --quiet --short HEAD 2>/dev/null || true)"
COMMIT="$(git -C "$SOURCE" rev-parse HEAD)"
allowed=0
for b in "${ALLOWED_BRANCHES[@]}"; do [ "$BRANCH" = "$b" ] && allowed=1; done
[ "$allowed" -eq 1 ] || die 3 "source $SOURCE is on '${BRANCH:-detached HEAD}' — the daemon is installed only from dev or main, never a feature branch. Nothing installed."

for f in "${DAEMON_FILES[@]}"; do
  rel="scripts/deploy/$f"
  [ -f "$SOURCE/$rel" ] || die 2 "$SOURCE/$rel is missing"
  git -C "$SOURCE" ls-files --error-unmatch -- "$rel" > /dev/null 2>&1 \
    || die 2 "$rel is not tracked by git in $SOURCE"
  git -C "$SOURCE" diff --quiet HEAD -- "$rel" \
    || die 4 "$rel has uncommitted changes in $SOURCE — install only committed code. Nothing installed."
  bash -n "$SOURCE/$rel" 2> /dev/null || die 5 "$rel fails bash -n — nothing installed"
done

# ── Target: never inside a checkout, 'current' must be our symlink
mkdir -p "$TARGET" || die 7 "cannot create $TARGET"
TARGET="$(cd "$TARGET" && pwd -P)"
if git -C "$TARGET" rev-parse --is-inside-work-tree > /dev/null 2>&1; then
  die 6 "target $TARGET is inside a git checkout ($(git -C "$TARGET" rev-parse --show-toplevel)) — the daemon must run from outside any repo"
fi
if [ -e "$TARGET/current" ] && [ ! -L "$TARGET/current" ]; then
  die 6 "$TARGET/current exists but is not a symlink — move it away by hand; nothing installed"
fi

# ── Already up to date? (same bytes for every file) → nothing to do
if [ -L "$TARGET/current" ] && [ -d "$TARGET/current" ]; then
  same=1
  for f in "${DAEMON_FILES[@]}"; do
    cmp -s "$SOURCE/scripts/deploy/$f" "$TARGET/current/$f" || { same=0; break; }
  done
  if [ "$same" -eq 1 ]; then
    log "up to date — $TARGET/current ($(readlink "$TARGET/current")) already matches $BRANCH@${COMMIT:0:7} from $SOURCE; nothing changed"
    exit 0
  fi
fi

# ── Stage a new release, then swap the 'current' symlink in one rename
mkdir -p "$TARGET/releases" || die 7 "cannot create $TARGET/releases"
STAGE="$(mktemp -d "$TARGET/releases/.staging.XXXXXX")" || die 7 "cannot create a staging dir in $TARGET/releases"
trap 'rm -rf "$STAGE" "$TARGET/.current.tmp.$$" 2>/dev/null || true' EXIT

for f in "${DAEMON_FILES[@]}"; do
  cp "$SOURCE/scripts/deploy/$f" "$STAGE/$f" || die 7 "copying $f failed — old install unchanged"
done
chmod 0755 "$STAGE/deploy-daemon.sh"
cat > "$STAGE/INSTALLED" <<EOF
source=$SOURCE
branch=$BRANCH
commit=$COMMIT
installed_at=$(date -u +%Y-%m-%dT%H:%M:%SZ)
installed_by=$(id -un)
files=${DAEMON_FILES[*]}
EOF
chmod -R a-w,u+r "$STAGE"/* && chmod 0755 "$STAGE"

NAME="$(date -u +%Y%m%dT%H%M%SZ)-${COMMIT:0:7}"
[ -e "$TARGET/releases/$NAME" ] && NAME="$NAME-$$"
mv "$STAGE" "$TARGET/releases/$NAME" || die 7 "moving the staged release into place failed — old install unchanged"

PREVIOUS="$(readlink "$TARGET/current" 2>/dev/null || echo none)"
ln -s "releases/$NAME" "$TARGET/.current.tmp.$$" || die 7 "cannot create the new symlink — old install unchanged"
# rename(2) over the old symlink: a daemon starting now sees the old set or the new set, never a mix
mv -Tf "$TARGET/.current.tmp.$$" "$TARGET/current" || die 7 "swapping $TARGET/current failed — old install unchanged"

log "installed release=$NAME from $SOURCE branch=$BRANCH commit=$COMMIT → $TARGET/current (previous: $PREVIOUS)"

# ── Keep the newest KEEP releases (never the one 'current' points at)
mapfile -t releases < <(find "$TARGET/releases" -mindepth 1 -maxdepth 1 -type d ! -name '.staging.*' -printf '%f\n' | sort -r)
kept=0
for r in "${releases[@]}"; do
  if [ "releases/$r" = "releases/$NAME" ] || [ "$kept" -lt "$KEEP" ]; then
    kept=$((kept + 1)); continue
  fi
  chmod -R u+w "$TARGET/releases/$r" 2>/dev/null || true
  rm -rf "${TARGET:?}/releases/$r" && log "pruned old release $r"
done

# ── The running daemon still has the old code
log "restart needed to load it: sudo systemctl restart deploy-daemon"
if [ -r "$UNIT_FILE" ] && ! grep -qF "$TARGET/current/deploy-daemon.sh" "$UNIT_FILE"; then
  log "WARN: $UNIT_FILE does not start $TARGET/current/deploy-daemon.sh — install the new unit: sudo cp $SOURCE/scripts/config/deploy-daemon.service /etc/systemd/system/ && sudo systemctl daemon-reload && sudo systemctl restart deploy-daemon"
fi
exit 0
