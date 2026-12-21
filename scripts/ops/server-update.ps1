# Install OS package updates on the Ubuntu server from Windows via SSH.
# By default (e.g. F5 in VS Code) it does everything unattended: apt-get update,
# list what will change, upgrade (including new dependencies such as kernels),
# remove unused packages, then reboot if an update requires it.
# Snap packages are not covered: snapd refreshes them automatically.
#
# A remote log is appended to ~/logs/server-update.log on the server.
#
# Usage:
#   .\scripts\ops\server-update.ps1                      # upgrade, clean up, reboot if required
#   .\scripts\ops\server-update.ps1 -DryRun              # list pending updates only
#   .\scripts\ops\server-update.ps1 -Yes:$false          # ask before installing
#   .\scripts\ops\server-update.ps1 -Autoremove:$false   # keep unused packages
#   .\scripts\ops\server-update.ps1 -Reboot:$false       # report a needed reboot, don't do it
#
# Notes:
#   - sudo may prompt for your server password (ssh -t gives it a terminal).
#   - Upgrading docker-ce/containerd restarts the Docker daemon, so the site
#     (prod and dev) drops for a few seconds; containers use `restart: always`
#     and come back on their own. The script warns before doing this.
#   - Rebooting takes prod down for a minute or two.
param(
    [string]$Hostname = 'ak-home-server',
    [switch]$DryRun = $false,
    [switch]$Yes = $true,
    [switch]$Autoremove = $true,
    [switch]$Reboot = $true
)

$ErrorActionPreference = 'Stop'

$flagDryRun     = if ($DryRun)     { 1 } else { 0 }
$flagYes        = if ($Yes)        { 1 } else { 0 }
$flagAutoremove = if ($Autoremove) { 1 } else { 0 }
$flagReboot     = if ($Reboot)     { 1 } else { 0 }

# ── Remote script (bash). Escape bash `$` as `$ inside this here-string.
$remoteScript = @"
set -euo pipefail

DRY_RUN=$flagDryRun
AUTO_YES=$flagYes
AUTOREMOVE=$flagAutoremove
REBOOT=$flagReboot

mkdir -p "`$HOME/logs"
LOG="`$HOME/logs/server-update.log"
log() { echo "[server-update] `$(date '+%F %T') `$*" | tee -a "`$LOG"; }

trap 'rc=`$?; [ `$rc -ne 0 ] && log "FAILED (exit `$rc) at line `$LINENO — see `$LOG"' EXIT

# Non-interactive: keep existing config files, let needrestart restart services without a dialog
APT_ENV=(DEBIAN_FRONTEND=noninteractive NEEDRESTART_MODE=a)
APT_OPTS=(-y -o Dpkg::Options::=--force-confdef -o Dpkg::Options::=--force-confold)

log "start on `$(hostname) — dry_run=`$DRY_RUN autoremove=`$AUTOREMOVE reboot=`$REBOOT"

# ── Refresh package lists
log "apt-get update"
sudo apt-get update 2>&1 | tee -a "`$LOG"

# ── Show pending upgrades
UPGRADABLE=`$(apt list --upgradable 2>/dev/null | grep -v '^Listing' || true)
COUNT=`$(printf '%s' "`$UPGRADABLE" | grep -c . || true)

if [ "`$COUNT" -eq 0 ]; then
    log "no package updates available"
else
    log "`$COUNT package(s) can be upgraded:"
    printf '%s\n' "`$UPGRADABLE" | tee -a "`$LOG"
    if printf '%s' "`$UPGRADABLE" | grep -qE '^(docker-ce|docker-ce-cli|containerd\.io)/'; then
        log "WARNING: Docker engine is in this upgrade — the daemon restarts and the site (prod + dev) drops for a few seconds"
    fi
fi

if [ "`$DRY_RUN" -eq 1 ]; then
    log "dry run — nothing installed"
    [ -f /var/run/reboot-required ] && log "NOTE: a reboot is already pending from an earlier update"
    exit 0
fi

# ── Confirm
if [ "`$COUNT" -gt 0 ] && [ "`$AUTO_YES" -ne 1 ]; then
    read -r -p "Install these updates? [y/N] " ANSWER < /dev/tty
    case "`$ANSWER" in
        [yY]|[yY][eE][sS]) ;;
        *) log "cancelled by user — nothing installed"; exit 0 ;;
    esac
fi

# ── Upgrade (installs new deps such as kernels; never removes packages)
if [ "`$COUNT" -gt 0 ]; then
    log "apt-get upgrade --with-new-pkgs"
    sudo "`${APT_ENV[@]}" apt-get upgrade --with-new-pkgs "`${APT_OPTS[@]}" 2>&1 | tee -a "`$LOG"
    log "upgrade finished"
fi

# Packages held back (phased updates or dependency changes) are listed so they are not silently missed
HELD=`$(apt list --upgradable 2>/dev/null | grep -v '^Listing' || true)
if [ -n "`$HELD" ]; then
    log "still not upgraded (held back or phased rollout):"
    printf '%s\n' "`$HELD" | tee -a "`$LOG"
fi

# ── Optional cleanup
if [ "`$AUTOREMOVE" -eq 1 ]; then
    log "apt-get autoremove --purge"
    sudo "`${APT_ENV[@]}" apt-get autoremove --purge "`${APT_OPTS[@]}" 2>&1 | tee -a "`$LOG"
fi

# ── Reboot check
if [ -f /var/run/reboot-required ]; then
    log "REBOOT REQUIRED by: `$(tr '\n' ' ' < /var/run/reboot-required.pkgs 2>/dev/null || echo unknown)"
    if [ "`$REBOOT" -eq 1 ]; then
        log "rebooting now (-Reboot given) — prod will be down for a minute or two"
        trap - EXIT
        sudo systemctl reboot
        exit 0
    else
        log "not rebooting — rerun with -Reboot, or reboot manually when convenient"
    fi
else
    log "no reboot required"
fi

trap - EXIT
log "done"
"@

# Strip CRLF — bash on the server rejects Windows line endings
$remoteScript = $remoteScript -replace "`r`n", "`n"

# Ship the script base64-encoded so no quoting survives the trip through ssh,
# and keep the TTY (-t) free for sudo's password prompt and the confirmation.
$encoded = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($remoteScript))

Write-Host "Updating packages on $Hostname..." -ForegroundColor Cyan
ssh -t $Hostname "echo $encoded | base64 -d > /tmp/server-update.sh && bash /tmp/server-update.sh; rc=`$?; rm -f /tmp/server-update.sh; exit `$rc"
$rc = $LASTEXITCODE

# ssh returns 255 when the connection drops — expected after -Reboot
if ($Reboot -and $rc -eq 255) {
    Write-Host "Connection closed (server rebooting). Check it is back with: ssh $Hostname uptime" -ForegroundColor Yellow
    exit 0
}
if ($rc -ne 0) {
    Write-Host "Server update failed (exit $rc). See ~/logs/server-update.log on $Hostname." -ForegroundColor Red
} else {
    Write-Host "Server update complete." -ForegroundColor Green
}
exit $rc
