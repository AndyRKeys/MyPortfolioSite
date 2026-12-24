# Attach to the Claude Code tmux session on the server, starting it first if
# it isn't running (#641). Detach again with Ctrl+B then D: Claude keeps running.
#
# The session normally starts at boot (scripts/setup/install-claude-session.sh).
# In remote mode you don't need this script at all: open the session from
# claude.ai/code or the Claude app. Use it when Remote Control is down, or the
# session runs in terminal mode.
#
# Usage:
#   .\scripts\ops\claude-session.ps1                 # start if needed, then attach
#   .\scripts\ops\claude-session.ps1 -StartOnly      # start if needed, don't attach
#
# If the launcher isn't installed on the server, this opens a plain tmux session
# (a shell, no Claude) and says so; with -StartOnly it exits 3 instead.
param(
    [string]$Hostname = 'ak-home-server',
    [string]$Session = 'claude',
    [switch]$StartOnly = $false
)

$ErrorActionPreference = 'Stop'

# Same rule as the launcher: the name goes into a remote shell command
if ($Session -notmatch '^[A-Za-z0-9_-]+$') {
    Write-Host "Session name '$Session' may only use letters, digits, '_' and '-'." -ForegroundColor Red
    exit 2
}

$launcher = '~/.local/lib/claude-session/claude-session-launch.sh'
$install = 'bash ~/MyPortfolioSite-dev/scripts/setup/install-claude-session.sh'
$startOnlyFlag = if ($StartOnly) { 1 } else { 0 }

$remote = @"
if [ -x $launcher ]; then
    $launcher --session $Session || exit `$?
elif [ $startOnlyFlag -eq 1 ]; then
    echo '[claude-session] launcher not installed, nothing started. Install it with: $install' >&2
    exit 3
else
    echo '[claude-session] launcher not installed: opening a plain tmux session (a shell, no Claude). Install it with: $install' >&2
fi
if [ $startOnlyFlag -eq 1 ]; then tmux ls; else exec tmux new-session -A -s $Session -c ~/MyPortfolioSite-dev; fi
"@ -replace "`r`n", "`n"

Write-Host "Connecting to tmux session '$Session' on $Hostname (detach: Ctrl+B, D)..." -ForegroundColor Cyan
ssh -t $Hostname $remote
$rc = $LASTEXITCODE
if ($rc -ne 0) {
    Write-Host "Failed (exit $rc). On the server: journalctl -t claude-session -n 20 --no-pager" -ForegroundColor Red
}
exit $rc
