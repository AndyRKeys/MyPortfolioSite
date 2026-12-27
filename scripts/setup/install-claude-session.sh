#!/usr/bin/env bash
# install-claude-session.sh — start Claude Code in tmux at every boot (#641)
#
# Installs, as your own user (no root):
#   ~/.local/lib/claude-session/claude-session-launch.sh   copy of the launcher, outside
#                                                           every checkout, so a branch
#                                                           switch in the dev repo can't change it
#   ~/.config/claude-session/config                        settings the launcher reads
#   ~/.config/systemd/user/claude-session.service          user unit, enabled
#   ~/.local/lib/claude-session/ai-lab-daemon.sh           AI Lab daemon copy (#642)
#   ~/.config/systemd/user/claude-lab.service              its user unit, enabled + restarted
#   ~/ai-lab-queue                                         queue dir shared with the backend
#                                                           container (admin AI Lab page)
# and turns on linger (sudo loginctl enable-linger) so the unit starts at boot
# without anyone logging in. Nothing starts before the disk is unlocked
# through Dropbear (docs/INFRASTRUCTURE.md).
#
# Usage:
#   bash scripts/setup/install-claude-session.sh [--mode remote|terminal]
#        [--permission-mode MODE] [--spawn MODE] [--dir DIR] [--allow-envs LIST]
#        [--startup-prompts on|off] [--no-start] [--no-lab]
#   bash scripts/setup/install-claude-session.sh --uninstall
#   bash scripts/setup/install-claude-session.sh --refresh
#
#   --mode             remote (default): claude remote-control, used from claude.ai/code
#                      or the Claude app · terminal: claude --continue, used over SSH
#   --permission-mode  for remote sessions; default auto (bypassPermissions is refused)
#   --spawn            Remote Control spawn mode: same-dir (default), worktree or session
#   --dir              working directory; default ~/MyPortfolioSite-dev
#   --allow-envs       sites whose AI Lab page the daemon obeys, comma-separated DEPLOY_ENV
#                      values; default prod. Dev runs unreviewed branches and shares the queue
#                      folder, so add it (prod,dev) only while testing the AI Lab on dev.
#   --startup-prompts  on (default) or off: whether a new AI Lab session (New session button,
#                      launcher --new) starts with the fixed startup prompts (#660), and whether
#                      boot and Wake open one such session (#725). Written to
#                      the config as STARTUP_PROMPTS; a config without it means on.
#   --no-start         install and enable, but don't start it now
#   --no-lab           skip the AI Lab daemon, its unit and ~/ai-lab-queue (terminal-only use)
#   --refresh          update an existing install's launcher and daemon copies from this
#                      checkout, and nothing else: the config, the units and linger are left
#                      as they are, the Claude session is never started or stopped, and sudo is
#                      never used. Files are swapped by rename, so a running script never reads
#                      a half-written file. claude-lab is restarted only if the daemon changed
#                      (KillMode=process: a running session survives). Not installed → exit 0,
#                      nothing done. Run by prod deploys of main (refresh_claude_session).
#                      Prints one summary line: [claude-session-install] refresh
#                      launcher=updated|same daemon=updated|same|not-installed
#                      restart=done|not-needed branch=<branch> sha=<sha7>
#                      Also run by a dev deploy with "Install host scripts" (#652,
#                      install_host_scripts in deploy-lib-checks.sh), from the deployed branch.
#
# Install record (#652): every install and refresh writes ~/.local/lib/claude-session/INSTALLED
# (installer, branch, commit, installed_at, source, state) for the checkout the copies came from, and
# a copy to ~/deploy-queue/.host-scripts when that folder exists, so the admin Deploy page can
# say "Host scripts: installed from <branch> @ <sha>" and warn while that isn't main.
# If a run stops after it has replaced any copy (a failed bash -n, swap or claude-lab restart),
# an EXIT trap writes the record with state=partial, which the page always shows as a warning
# (#652 review): the copies may be a mix, but never silently labelled as main.
#
# Safe to re-run: files are rewritten, and a running tmux session is never
# killed (the unit uses KillMode=process). New settings apply the next time the
# session starts: after a reboot, or after you exit it and run the launcher.
# claude-lab.service is restarted on every re-run to load the new daemon; it uses\n# KillMode=process too, so a restart never kills a tmux session the daemon started.
#
# Exit codes: 0 done · 2 bad usage, run as root, or a tool is missing
#             3 launcher missing or fails bash -n · 4 the launcher refused the settings
#             5 installed but linger could not be turned on (won't start at boot)
#             6 systemctl --user failed
#             7 ~/ai-lab-queue exists but is not writable by you (nothing was written)

set -euo pipefail

log() { echo "[claude-session-install] $*"; }
die() { local rc=$1; shift; echo "[claude-session-install] ERROR: $*" >&2; exit "$rc"; }

SRC="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/claude-session-launch.sh"
LIB_DIR="$HOME/.local/lib/claude-session"
LAUNCHER="$LIB_DIR/claude-session-launch.sh"
DAEMON_SRC="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/ai-lab-daemon.sh"
DAEMON="$LIB_DIR/ai-lab-daemon.sh"
QUEUE_DIR="$HOME/ai-lab-queue"
LAB_UNIT_NAME=claude-lab.service
LAB_UNIT="$HOME/.config/systemd/user/$LAB_UNIT_NAME"
CONFIG_DIR="$HOME/.config/claude-session"
CONFIG="$CONFIG_DIR/config"
UNIT_DIR="$HOME/.config/systemd/user"
UNIT_NAME=claude-session.service
UNIT="$UNIT_DIR/$UNIT_NAME"
REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
RECORD="$LIB_DIR/INSTALLED"
PUBLISHED_RECORD="$HOME/deploy-queue/.host-scripts"

MODE=remote
PERMISSION_MODE=auto
SPAWN=same-dir
DIR="$HOME/MyPortfolioSite-dev"
ALLOW_ENVS=prod
STARTUP_PROMPTS=on
START=1
LAB=1
UNINSTALL=0
REFRESH=0

while [ $# -gt 0 ]; do
    case "$1" in
        --mode|--permission-mode|--spawn|--dir|--allow-envs|--startup-prompts)
            [ $# -ge 2 ] || die 2 "$1 needs a value"
            case "$1" in
                --mode) MODE="$2" ;;
                --permission-mode) PERMISSION_MODE="$2" ;;
                --spawn) SPAWN="$2" ;;
                --dir) DIR="$2" ;;
                --allow-envs) ALLOW_ENVS="$2" ;;
                --startup-prompts) STARTUP_PROMPTS="$2" ;;
            esac
            shift 2 ;;
        --no-start) START=0; shift ;;
        --no-lab) LAB=0; shift ;;
        --uninstall) UNINSTALL=1; shift ;;
        --refresh) REFRESH=1; shift ;;
        -h|--help) sed -n '2,/^$/{s/^# \{0,1\}//;p}' "$0"; exit 0 ;;
        *) die 2 "unknown argument '$1' (see --help)" ;;
    esac
done

if [ "$(id -u)" -eq 0 ]; then
    die 2 "run as your own user, not root: the unit and the Claude login belong to that user"
fi
command -v systemctl >/dev/null 2>&1 || die 2 "systemctl not found"

# ── Uninstall
if [ "$UNINSTALL" -eq 1 ]; then
    log "uninstall: disabling $UNIT_NAME (a running tmux session is left alone)"
    systemctl --user disable "$UNIT_NAME" 2>/dev/null || log "unit was not enabled"
    # Stopping claude-lab.service is safe: KillMode=process leaves any session it started running
    systemctl --user stop "$LAB_UNIT_NAME" 2>/dev/null || log "$LAB_UNIT_NAME was not running"
    systemctl --user disable "$LAB_UNIT_NAME" 2>/dev/null || log "$LAB_UNIT_NAME was not enabled"
    rm -f "$UNIT" "$LAUNCHER" "$CONFIG" "$LAB_UNIT" "$DAEMON" "$RECORD"
    if [ -f "$PUBLISHED_RECORD" ] && grep -qx 'installer=claude-session' "$PUBLISHED_RECORD" 2>/dev/null; then
        rm -f "$PUBLISHED_RECORD" || log "WARN: could not remove $PUBLISHED_RECORD — the Deploy page keeps showing the old install"
    fi
    rmdir "$LIB_DIR" "$CONFIG_DIR" 2>/dev/null || true
    systemctl --user daemon-reload || die 6 "systemctl --user daemon-reload failed"
    log "AI Lab queue dir left in place: $QUEUE_DIR (remove it yourself if unwanted)"
    log "uninstalled. Linger is left on; turn it off with: sudo loginctl disable-linger $USER"
    log "a session that is still running stays until you exit it: tmux ls"
    exit 0
fi

# ── Install record (#652): which checkout and commit the installed copies came from
# Branch and commit come from git in this script's own checkout; anything that doesn't look
# like a branch name or a full sha is written as unknown, never passed on as it is.
RECORD_BRANCH=unknown
RECORD_SHA=unknown
COPIES_CHANGED=0   # set once any installed copy has been replaced in this run
RECORD_WRITTEN=0   # set once the complete record is written
write_install_record() { # [complete|partial]
    local state="${1:-complete}" branch commit body tmp
    branch="$(git -C "$REPO_ROOT" symbolic-ref --quiet --short HEAD 2>/dev/null || echo detached)"
    commit="$(git -C "$REPO_ROOT" rev-parse --verify --quiet HEAD 2>/dev/null || echo unknown)"
    [[ "$branch" =~ ^[A-Za-z0-9._/-]{1,100}$ ]] || branch=unknown
    [[ "$commit" =~ ^[0-9a-f]{40}$ ]] || commit=unknown
    RECORD_BRANCH="$branch"; RECORD_SHA="${commit:0:7}"
    body="$(printf 'installer=claude-session\nbranch=%s\ncommit=%s\ninstalled_at=%s\nsource=%s\nstate=%s\n' \
        "$branch" "$commit" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$REPO_ROOT" "$state")"
    tmp="$LIB_DIR/.INSTALLED.new"
    if printf '%s\n' "$body" > "$tmp" && mv -f "$tmp" "$RECORD"; then
        log "install record: $RECORD branch=$branch sha=${commit:0:7} state=$state"
    else
        rm -f "$tmp"
        log "WARN: could not write $RECORD — the copies are installed, but where they came from is not recorded"
    fi
    # Shared with both sites' backends through the deploy queue mount; a dotfile, so the
    # deploy daemon never reads it as a trigger
    [ -d "$(dirname "$PUBLISHED_RECORD")" ] || return 0
    tmp="$PUBLISHED_RECORD.new"
    if printf '%s\n' "$body" > "$tmp" 2>/dev/null && mv -f "$tmp" "$PUBLISHED_RECORD" 2>/dev/null; then
        log "install record published: $PUBLISHED_RECORD"
    else
        rm -f "$tmp" 2>/dev/null
        log "WARN: could not write $PUBLISHED_RECORD — the Deploy page will show an out-of-date install"
    fi
    [ "$state" = complete ] && RECORD_WRITTEN=1
    return 0
}

# A run that fails after replacing a copy still says where that copy came from
record_partial_on_exit() {
    local rc=$?
    if [ "$rc" -ne 0 ] && [ "$COPIES_CHANGED" -eq 1 ] && [ "$RECORD_WRITTEN" -eq 0 ]; then
        log "WARN: stopped (exit $rc) after replacing installed copies — recording state=partial"
        write_install_record partial || true
    fi
    exit "$rc"
}
trap record_partial_on_exit EXIT

# ── Refresh: swap changed script copies in place, nothing else
# cp to a dot-named temp beside the target, then rename: a new inode, so bash in a running
# copy keeps reading the old file
swap_in() { # src dst — echoes updated|same
    if cmp -s "$1" "$2"; then echo same; return 0; fi
    local tmp
    tmp="$(dirname "$2")/.$(basename "$2").new"
    install -m 755 "$1" "$tmp" && mv -f "$tmp" "$2" || { rm -f "$tmp"; return 1; }
    echo updated
}

if [ "$REFRESH" -eq 1 ]; then
    if [ ! -f "$LAUNCHER" ]; then
        log "refresh skipped: not installed ($LAUNCHER missing) — run this installer without --refresh once"
        exit 0
    fi
    [ -f "$SRC" ] || die 3 "launcher not found at $SRC"
    bash -n "$SRC" || die 3 "$SRC fails bash -n — installed copy left as it was"
    launcher_state="$(swap_in "$SRC" "$LAUNCHER")" || die 6 "could not replace $LAUNCHER"
    [ "$launcher_state" = updated ] && COPIES_CHANGED=1
    daemon_state=not-installed
    restart=not-needed
    if [ -f "$DAEMON" ]; then
        [ -f "$DAEMON_SRC" ] || die 3 "AI Lab daemon not found at $DAEMON_SRC"
        bash -n "$DAEMON_SRC" || die 3 "$DAEMON_SRC fails bash -n — installed copy left as it was"
        daemon_state="$(swap_in "$DAEMON_SRC" "$DAEMON")" || die 6 "could not replace $DAEMON"
        [ "$daemon_state" = updated ] && COPIES_CHANGED=1
        if [ "$daemon_state" = updated ]; then
            # Deploys run from a system service with no user session: point systemctl --user
            # at the lingering user manager
            if [ -z "${XDG_RUNTIME_DIR:-}" ] && [ -d "/run/user/$(id -u)" ]; then
                export XDG_RUNTIME_DIR="/run/user/$(id -u)"
            fi
            if systemctl --user restart "$LAB_UNIT_NAME"; then
                restart=done
            else
                log "refresh launcher=$launcher_state daemon=$daemon_state restart=failed"
                die 6 "the new daemon copy is in place but $LAB_UNIT_NAME did not restart — run: systemctl --user restart $LAB_UNIT_NAME"
            fi
        fi
    fi
    write_install_record
    log "refresh launcher=$launcher_state daemon=$daemon_state restart=$restart branch=$RECORD_BRANCH sha=$RECORD_SHA"
    if [ -f "$DAEMON" ] && ! grep -q '^ALLOW_ENVS=' "$CONFIG" 2>/dev/null; then
        log "note: $CONFIG has no ALLOW_ENVS, so the AI Lab daemon obeys only prod's page; to use it from dev, run this installer once with --allow-envs prod,dev (plus any non-default flags)"
    fi
    if ! grep -q '^STARTUP_PROMPTS=' "$CONFIG" 2>/dev/null; then
        log "note: $CONFIG has no STARTUP_PROMPTS, so new AI Lab sessions start with the startup prompts (#660, default on); to turn them off, add the line STARTUP_PROMPTS=off to it"
    fi
    exit 0
fi

# ── Check
for bin in tmux claude loginctl; do
    command -v "$bin" >/dev/null 2>&1 || die 2 "$bin not found in PATH (install tmux with: sudo apt install tmux)"
done
[ -f "$SRC" ] || die 3 "launcher not found at $SRC"
bash -n "$SRC" || die 3 "$SRC fails bash -n"
if [ "$LAB" -eq 1 ]; then
    [ -f "$DAEMON_SRC" ] || die 3 "AI Lab daemon not found at $DAEMON_SRC (use --no-lab to skip it)"
    bash -n "$DAEMON_SRC" || die 3 "$DAEMON_SRC fails bash -n"
fi

# The launcher checks the settings (exit 2/3) before anything is written;
if ! [[ "$ALLOW_ENVS" =~ ^[a-z0-9_-]{1,32}(,[a-z0-9_-]{1,32})*$ ]]; then
    die 2 "--allow-envs needs DEPLOY_ENV names separated by commas, e.g. prod or prod,dev"
fi
case "$STARTUP_PROMPTS" in
    on|off) ;;
    *) die 2 "--startup-prompts must be on or off" ;;
esac

# --validate-only stops before tmux is touched
if ! CLAUDE_SESSION_CONFIG=/dev/null bash "$SRC" --dir "$DIR" --mode "$MODE" --permission-mode "$PERMISSION_MODE" --spawn "$SPAWN" --startup-prompts "$STARTUP_PROMPTS" --validate-only 2>&1 | sed 's/^/  /'; then
    die 4 "the launcher refused these settings (see above) — nothing installed"
fi

# The queue dir is checked before any file is written, so a refusal leaves nothing half-installed
if [ "$LAB" -eq 1 ]; then
    if [ -e "$QUEUE_DIR" ] && { [ ! -d "$QUEUE_DIR" ] || [ ! -w "$QUEUE_DIR" ]; }; then
        die 7 "$QUEUE_DIR exists but is not a directory you can write to (Docker may have created it as root) — nothing installed. Fix with:"$'\n'"sudo chown -R $USER:$USER $QUEUE_DIR"
    fi
fi

# ── Install
mkdir -p "$LIB_DIR" "$CONFIG_DIR" "$UNIT_DIR"
COPIES_CHANGED=1
install -m 755 "$SRC" "$LAUNCHER"
log "launcher installed: $LAUNCHER"

{
    echo "# Written by scripts/setup/install-claude-session.sh (#641); re-run it to change these"
    echo "MODE=$MODE"
    echo "PERMISSION_MODE=$PERMISSION_MODE"
    echo "SPAWN=$SPAWN"
    echo "DIR=$DIR"
    echo "ALLOW_ENVS=$ALLOW_ENVS"
    echo "STARTUP_PROMPTS=$STARTUP_PROMPTS"
} > "$CONFIG"
log "settings: $CONFIG (mode=$MODE permission-mode=$PERMISSION_MODE spawn=$SPAWN dir=$DIR allow-envs=$ALLOW_ENVS startup-prompts=$STARTUP_PROMPTS)"

cat > "$UNIT" <<'EOF'
# Written by scripts/setup/install-claude-session.sh (#641)
[Unit]
Description=Claude Code in tmux session "claude" (#641)

[Service]
Type=oneshot
RemainAfterExit=yes
ExecStart=%h/.local/lib/claude-session/claude-session-launch.sh
SyslogIdentifier=claude-session
# Stopping or restarting the unit must never kill a session someone is using
KillMode=process

[Install]
WantedBy=default.target
EOF
log "unit written: $UNIT"

if [ "$LAB" -eq 1 ]; then
    mkdir -p "$QUEUE_DIR"
    chmod 755 "$QUEUE_DIR"
    install -m 755 "$DAEMON_SRC" "$DAEMON"
    log "AI Lab daemon installed: $DAEMON (queue: $QUEUE_DIR)"
    cat > "$LAB_UNIT" <<'EOF'
# Written by scripts/setup/install-claude-session.sh (#642)
[Unit]
Description=AI Lab daemon: wake and resume Claude from the admin page (#642)

[Service]
Type=simple
ExecStart=%h/.local/lib/claude-session/ai-lab-daemon.sh
Restart=always
RestartSec=5
SyslogIdentifier=claude-lab
# The launcher starts tmux as a child of the daemon; stopping, restarting or a crash of
# the daemon must never kill that tmux server or the Claude windows in it
KillMode=process

[Install]
WantedBy=default.target
EOF
    log "unit written: $LAB_UNIT"
fi

write_install_record

systemctl --user daemon-reload || die 6 "systemctl --user daemon-reload failed"
systemctl --user enable "$UNIT_NAME" || die 6 "systemctl --user enable $UNIT_NAME failed"
log "unit enabled"
if [ "$LAB" -eq 1 ]; then
    systemctl --user enable "$LAB_UNIT_NAME" || die 6 "systemctl --user enable $LAB_UNIT_NAME failed"
    log "unit enabled: $LAB_UNIT_NAME"
fi

if [ "$START" -eq 1 ]; then
    if systemctl --user start "$UNIT_NAME"; then
        log "unit started — see: journalctl --user -u $UNIT_NAME -n 5 --no-pager"
    else
        die 6 "systemctl --user start $UNIT_NAME failed — see: journalctl --user -u $UNIT_NAME -n 20 --no-pager"
    fi
fi

# Restart (not start) so a re-run loads the new daemon copy; KillMode=process means a session it started survives
if [ "$LAB" -eq 1 ] && [ "$START" -eq 1 ]; then
    if systemctl --user restart "$LAB_UNIT_NAME"; then
        log "unit restarted — see: journalctl --user -u $LAB_UNIT_NAME -n 5 --no-pager"
    else
        die 6 "systemctl --user restart $LAB_UNIT_NAME failed — see: journalctl --user -u $LAB_UNIT_NAME -n 20 --no-pager"
    fi
fi

# ── Linger: user units start at boot only with linger on
linger="$(loginctl show-user "$USER" -p Linger --value 2>/dev/null || echo unknown)"
if [ "$linger" = yes ]; then
    log "linger already on for $USER"
else
    log "linger is '$linger' for $USER; turning it on (sudo may ask for your password)"
    if ! sudo loginctl enable-linger "$USER"; then
        die 5 "could not turn on linger, so the session won't start at boot. Run: sudo loginctl enable-linger $USER"
    fi
    log "linger turned on"
fi

if [ "$MODE" = remote ]; then
    log "done. Open the session from claude.ai/code or the Claude app; it is also in tmux: tmux attach -t claude"
else
    log "done. Attach with: tmux attach -t claude (from Windows: .\\scripts\\ops\\claude-session.ps1)"
fi
