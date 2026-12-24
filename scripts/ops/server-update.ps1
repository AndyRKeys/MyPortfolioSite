# Install OS package updates on the Ubuntu server from Windows via SSH.
# By default (e.g. F5 in VS Code) it does everything unattended: apt-get update,
# list what will change, upgrade (including new dependencies such as kernels),
# remove unused packages, then reboot if an update requires it.
# Snap packages are not covered: snapd refreshes them automatically.
#
# A remote log is appended to ~/logs/server-update.log on the server.
#
# Afterwards (#651) it checks that every container with restart policy always
# or unless-stopped is running (scripts/ops/container-check.sh, copied over with
# the script) and exits non-zero if one isn't. If the NVIDIA driver needs a
# reboot for GPU containers (loaded module != installed driver, or the
# nvidia-persistenced socket is missing), it says so and reboots with -Reboot.
# After a reboot it waits for SSH to come back (the disk must be unlocked via
# Dropbear first) and runs the container check then. A reboot is recognised
# only from the remote script's exit 10 or a changed boot ID; a dropped
# connection without one is reported as a failure.
#
# Usage:
#   .\scripts\ops\server-update.ps1                      # upgrade, clean up, reboot if required
#   .\scripts\ops\server-update.ps1 -DryRun              # list pending updates only
#   .\scripts\ops\server-update.ps1 -Yes:$false          # ask before installing
#   .\scripts\ops\server-update.ps1 -Autoremove:$false   # keep unused packages
#   .\scripts\ops\server-update.ps1 -Reboot:$false       # report a needed reboot, don't do it
#   .\scripts\ops\server-update.ps1 -PostRebootWaitMinutes 30   # wait longer for the disk unlock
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
    [switch]$Reboot = $true,
    [int]$PostRebootWaitMinutes = 15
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

# Container + NVIDIA checks (#651), shipped alongside this script
CHECK="`${SERVER_UPDATE_CHECK:-/tmp/server-update-container-check.sh}"
run_check() { local rc=0; bash "`$CHECK" "`$1" 2>&1 | tee -a "`$LOG" || rc=`${PIPESTATUS[0]}; return `$rc; }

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
    if printf '%s' "`$UPGRADABLE" | grep -qE '^(lib)?nvidia-'; then
        export NVIDIA_UPGRADED=1
        log "WARNING: NVIDIA driver packages are in this upgrade — GPU containers (ollama) may not start again until a reboot"
    fi
fi

if [ "`$DRY_RUN" -eq 1 ]; then
    log "dry run — nothing installed"
    [ -f /var/run/reboot-required ] && log "NOTE: a reboot is already pending from an earlier update"
    run_check nvidia || true
    CHECK_RC=0; run_check containers || CHECK_RC=`$?
    trap - EXIT
    [ "`$CHECK_RC" -eq 0 ] || { log "dry run — but containers that should be running aren't (container-check FAIL lines above)"; exit 3; }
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

# ── NVIDIA: does the new driver need a reboot before GPU containers start? (#651)
GPU_REBOOT=0
NV_RC=0
run_check nvidia || NV_RC=`$?
if [ "`$NV_RC" -eq 2 ]; then GPU_REBOOT=1; fi

# ── Reboot check
if [ -f /var/run/reboot-required ] || [ "`$GPU_REBOOT" -eq 1 ]; then
    if [ -f /var/run/reboot-required ]; then
        log "REBOOT REQUIRED by: `$(tr '\n' ' ' < /var/run/reboot-required.pkgs 2>/dev/null || echo unknown)"
    else
        log "REBOOT REQUIRED for GPU containers (nvidia-check above)"
    fi
    if [ "`$REBOOT" -eq 1 ]; then
        log "rebooting now (-Reboot given) — prod will be down for a minute or two"
        trap - EXIT
        sudo systemctl reboot
        exit 10   # tells server-update.ps1 a reboot started, even if ssh exits cleanly
    else
        log "not rebooting — rerun with -Reboot, or reboot manually when convenient"
    fi
else
    log "no reboot required"
fi

# ── Containers meant to stay up (#651)
CHECK_RC=0
run_check containers || CHECK_RC=`$?

trap - EXIT
if [ "`$CHECK_RC" -ne 0 ]; then
    log "done — but containers that should be running aren't (container-check FAIL lines above)"
    exit 3
fi
log "done"
"@

# Strip CRLF — bash on the server rejects Windows line endings
$remoteScript = $remoteScript -replace "`r`n", "`n"

# Ship the script base64-encoded so no quoting survives the trip through ssh,
# and keep the TTY (-t) free for sudo's password prompt and the confirmation.
$encoded = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($remoteScript))

# The container/NVIDIA check (#651) is a separate script so CI can test it
$checkPath = Join-Path $PSScriptRoot 'container-check.sh'
$checkScript = (Get-Content -Raw $checkPath) -replace "`r`n", "`n"
$encodedCheck = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($checkScript))
$writeCheck = "echo $encodedCheck | base64 -d > /tmp/server-update-container-check.sh"

# Boot ID before the update: after a dropped connection (ssh exit 255) it tells
# a real reboot apart from a network drop or an unreachable host.
function Get-BootId {
    # -q, not 2>$null: Windows PowerShell 5.1 turns redirected native stderr into a terminating error under Stop
    $id = ssh -q -o ConnectTimeout=10 -o BatchMode=yes $Hostname cat /proc/sys/kernel/random/boot_id
    if ($LASTEXITCODE -eq 0 -and $id) { return ([string]($id | Select-Object -First 1)).Trim() }
    return $null
}
$bootBefore = Get-BootId

Write-Host "Updating packages on $Hostname..." -ForegroundColor Cyan
ssh -t $Hostname "$writeCheck && echo $encoded | base64 -d > /tmp/server-update.sh && bash /tmp/server-update.sh; rc=`$?; rm -f /tmp/server-update.sh /tmp/server-update-container-check.sh; exit `$rc"
$rc = $LASTEXITCODE

# A reboot is either the remote script's own exit 10, or ssh's 255 (connection
# dropped) confirmed by a changed boot ID once the server answers again. A bare
# 255 without a new boot ID is a failure: the network dropped mid-upgrade or
# the host was unreachable (#658 review).
if ($Reboot -and ($rc -eq 255 -or $rc -eq 10)) {
    $manual = "ssh $Hostname 'bash ~/MyPortfolioSite/scripts/ops/container-check.sh containers'"
    if ($rc -eq 255 -and -not $bootBefore) {
        Write-Host "Server update failed: ssh lost the connection (exit 255), and there is no boot ID from before the update to confirm a reboot. Check ~/logs/server-update.log on $Hostname, then run: $manual" -ForegroundColor Red
        exit 255
    }
    if ($rc -eq 10) {
        Write-Host "Server is rebooting. Unlock the disk via Dropbear; waiting up to $PostRebootWaitMinutes min for SSH..." -ForegroundColor Yellow
    } else {
        Write-Host "Connection lost (ssh exit 255) — maybe a reboot, maybe a network drop. Waiting up to $PostRebootWaitMinutes min for SSH to tell which (unlock the disk via Dropbear if it is rebooting)..." -ForegroundColor Yellow
    }
    $deadline = (Get-Date).AddMinutes($PostRebootWaitMinutes)
    Start-Sleep -Seconds 30
    $bootAfter = $null
    do {   # at least one try, even with -PostRebootWaitMinutes 0
        $bootAfter = Get-BootId
        if ($bootAfter) { break }
        Start-Sleep -Seconds 15
    } while ((Get-Date) -lt $deadline)
    if (-not $bootAfter) {
        if ($rc -eq 10) {
            Write-Host "[server-update] container-check skipped reason=server-not-back-after-${PostRebootWaitMinutes}min. When it is up, run: $manual" -ForegroundColor Yellow
            exit 0
        }
        Write-Host "Server update failed: ssh lost the connection (exit 255) and $Hostname did not answer for $PostRebootWaitMinutes min. Check it, ~/logs/server-update.log, then run: $manual" -ForegroundColor Red
        exit 255
    }
    if ($rc -eq 255 -and $bootAfter -eq $bootBefore) {
        Write-Host "Server update failed: ssh lost the connection (exit 255) but $Hostname did not reboot (same boot ID). The upgrade may be incomplete: check ~/logs/server-update.log and rerun this script." -ForegroundColor Red
        exit 255
    }
    Write-Host "Server is back after a reboot. Checking containers (waits up to 2 min for them to start)..." -ForegroundColor Cyan
    ssh $Hostname "$writeCheck && CONTAINER_CHECK_WAIT=120 bash /tmp/server-update-container-check.sh containers 2>&1 | tee -a ~/logs/server-update.log; rc=`${PIPESTATUS[0]}; rm -f /tmp/server-update-container-check.sh; exit `$rc"
    $rc = $LASTEXITCODE
    if ($rc -ne 0) {
        Write-Host "Server rebooted, but containers that should be running aren't (exit $rc). See the container-check FAIL lines above." -ForegroundColor Red
        exit $rc
    }
    Write-Host "Server update complete; all containers are running." -ForegroundColor Green
    exit 0
}
if ($rc -eq 3) {
    Write-Host "Packages updated, but containers that should be running aren't (see the container-check FAIL lines above)." -ForegroundColor Red
} elseif ($rc -ne 0) {
    Write-Host "Server update failed (exit $rc). See ~/logs/server-update.log on $Hostname." -ForegroundColor Red
} else {
    Write-Host "Server update complete." -ForegroundColor Green
}
exit $rc
