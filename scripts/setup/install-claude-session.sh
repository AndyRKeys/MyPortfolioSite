#!/usr/bin/env bash
# install-claude-session.sh — start Claude Code in tmux at every boot (#641)
#
# Installs, as your own user (no root):
#   ~/.local/lib/claude-session/claude-session-launch.sh   copy of the launcher, outside
#                                                           every checkout, so a branch
#                                                           switch in the dev repo can't change it
#   ~/.config/claude-session/config                        settings the launcher reads
#   ~/.config/systemd/user/claude-session.service          user unit, enabled
# and turns on linger (sudo loginctl enable-linger) so the unit starts at boot
# without anyone logging in. Nothing starts before the disk is unlocked
# through Dropbear (docs/INFRASTRUCTURE.md).
#
# Usage:
#   bash scripts/setup/install-claude-session.sh [--mode remote|terminal]
#        [--permission-mode MODE] [--spawn MODE] [--dir DIR] [--no-start]
#   bash scripts/setup/install-claude-session.sh --uninstall
#
#   --mode             remote (default): claude remote-control, used from claude.ai/code
#                      or the Claude app · terminal: claude --continue, used over SSH
#   --permission-mode  for remote sessions; default auto (bypassPermissions is refused)
#   --spawn            Remote Control spawn mode: same-dir (default), worktree or session
#   --dir              working directory; default ~/MyPortfolioSite-dev
#   --no-start         install and enable, but don't start it now
#
# Safe to re-run: files are rewritten, and a running tmux session is never
# killed (the unit uses KillMode=process). New settings apply the next time the
# session starts: after a reboot, or after you exit it and run the launcher.
#
# Exit codes: 0 done · 2 bad usage, run as root, or a tool is missing
#             3 launcher missing or fails bash -n · 4 the launcher refused the settings
#             5 installed but linger could not be turned on (won't start at boot)
#             6 systemctl --user failed

set -euo pipefail

log() { echo "[claude-session-install] $*"; }
die() { local rc=$1; shift; echo "[claude-session-install] ERROR: $*" >&2; exit "$rc"; }

SRC="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/claude-session-launch.sh"
LIB_DIR="$HOME/.local/lib/claude-session"
LAUNCHER="$LIB_DIR/claude-session-launch.sh"
CONFIG_DIR="$HOME/.config/claude-session"
CONFIG="$CONFIG_DIR/config"
UNIT_DIR="$HOME/.config/systemd/user"
UNIT_NAME=claude-session.service
UNIT="$UNIT_DIR/$UNIT_NAME"

MODE=remote
PERMISSION_MODE=auto
SPAWN=same-dir
DIR="$HOME/MyPortfolioSite-dev"
START=1
UNINSTALL=0

while [ $# -gt 0 ]; do
    case "$1" in
        --mode|--permission-mode|--spawn|--dir)
            [ $# -ge 2 ] || die 2 "$1 needs a value"
            case "$1" in
                --mode) MODE="$2" ;;
                --permission-mode) PERMISSION_MODE="$2" ;;
                --spawn) SPAWN="$2" ;;
                --dir) DIR="$2" ;;
            esac
            shift 2 ;;
        --no-start) START=0; shift ;;
        --uninstall) UNINSTALL=1; shift ;;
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
    rm -f "$UNIT" "$LAUNCHER" "$CONFIG"
    rmdir "$LIB_DIR" "$CONFIG_DIR" 2>/dev/null || true
    systemctl --user daemon-reload || die 6 "systemctl --user daemon-reload failed"
    log "uninstalled. Linger is left on; turn it off with: sudo loginctl disable-linger $USER"
    log "a session that is still running stays until you exit it: tmux ls"
    exit 0
fi

# ── Check
for bin in tmux claude loginctl; do
    command -v "$bin" >/dev/null 2>&1 || die 2 "$bin not found in PATH (install tmux with: sudo apt install tmux)"
done
[ -f "$SRC" ] || die 3 "launcher not found at $SRC"
bash -n "$SRC" || die 3 "$SRC fails bash -n"

# The launcher checks the settings (exit 2/3) before anything is written;
# --validate-only stops before tmux is touched
if ! CLAUDE_SESSION_CONFIG=/dev/null bash "$SRC" --dir "$DIR" --mode "$MODE" --permission-mode "$PERMISSION_MODE" --spawn "$SPAWN" --validate-only 2>&1 | sed 's/^/  /'; then
    die 4 "the launcher refused these settings (see above) — nothing installed"
fi

# ── Install
mkdir -p "$LIB_DIR" "$CONFIG_DIR" "$UNIT_DIR"
install -m 755 "$SRC" "$LAUNCHER"
log "launcher installed: $LAUNCHER"

{
    echo "# Written by scripts/setup/install-claude-session.sh (#641); re-run it to change these"
    echo "MODE=$MODE"
    echo "PERMISSION_MODE=$PERMISSION_MODE"
    echo "SPAWN=$SPAWN"
    echo "DIR=$DIR"
} > "$CONFIG"
log "settings: $CONFIG (mode=$MODE permission-mode=$PERMISSION_MODE spawn=$SPAWN dir=$DIR)"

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

systemctl --user daemon-reload || die 6 "systemctl --user daemon-reload failed"
systemctl --user enable "$UNIT_NAME" || die 6 "systemctl --user enable $UNIT_NAME failed"
log "unit enabled"

if [ "$START" -eq 1 ]; then
    if systemctl --user start "$UNIT_NAME"; then
        log "unit started — see: journalctl --user -u $UNIT_NAME -n 5 --no-pager"
    else
        die 6 "systemctl --user start $UNIT_NAME failed — see: journalctl --user -u $UNIT_NAME -n 20 --no-pager"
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
