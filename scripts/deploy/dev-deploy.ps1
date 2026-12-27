# Trigger a dev server deploy from Windows via SSH.
# Connects to the Ubuntu Server, switches to the requested branch via
# switch-branch.sh, then runs deploy.sh --env dev.
#
# Usage: .\scripts\deploy\dev-deploy.ps1 [-Hostname <name>] [-Branch <branch>] [-SkipRegression $true] [-SkipVitest $true] [-SkipBrowser $true] [-Quiet $true] [-Seed $true]
#
# -DryRun $true: fetch the branch and run deploy.sh --dry-run — no switch,
# rebuild, restart or .env change (#616 review).
#
# -Seed $true: once every deploy check has passed, add sample posts, travel
# memories and Workspace tasks. Skips what's already there; never rolls back.
param(
    [string]$Hostname = 'ak-home-server',
    [string]$Branch = '',
    [bool]$SkipRegression = $false,
    [bool]$SkipVitest = $false,
    [bool]$SkipBrowser = $false,
    [bool]$Quiet = $true,
    [bool]$DryRun = $false,
    [bool]$AutoYes = $true,
    [bool]$Seed = $false
)

# Detect current branch if not specified
if ([string]::IsNullOrEmpty($Branch)) {
    $Branch = git rev-parse --abbrev-ref HEAD
    Write-Host "Detected branch: $Branch" -ForegroundColor Cyan
}

if ($DryRun) {
    Write-Host "Dry-run: checking pre-flights for branch '$Branch' on dev server..." -ForegroundColor Cyan
} else {
    Write-Host "Deploying branch '$Branch' to dev server..." -ForegroundColor Green
}

$flags = @()
if ($SkipRegression) { $flags += '--skip-regression' }
if ($SkipVitest)     { $flags += '--skip-vitest' }
if ($SkipBrowser)    { $flags += '--skip-browser' }
if ($Quiet)          { $flags += '--quiet' }
if ($DryRun)         { $flags += '--dry-run' }
if ($AutoYes)        { $flags += '--auto-yes' }
if ($Seed)           { $flags += '--seed' }
$flagStr = $flags -join ' '

# Resolve the remote home directory for the SSH user so paths in the
# printed command are exact — avoids the opaque $HOME bash variable.
$RemoteHome = (ssh $Hostname 'echo $HOME').Trim()
$RepoUrl    = 'https://github.com/AndyRKeys/MyPortfolioSite.git'
$DevRepo    = "$RemoteHome/MyPortfolioSite-dev"

# A dry run never switches or resets the checkout (#616 review): nginx serves
# admin/ and resources/ straight from it, so a switch would put the target's
# frontend live. It only fetches origin/<branch>; deploy.sh --dry-run compares.
if ($DryRun) {
    $switchName = 'git fetch'
    $switchCmd  = "git -C `"$DevRepo`" fetch --quiet origin `"+refs/heads/${Branch}:refs/remotes/origin/${Branch}`""
} else {
    $switchName = 'switch-branch.sh'
    $switchCmd  = "bash `"$DevRepo/scripts/deploy/switch-branch.sh`" `"$Branch`" `"$DevRepo`""
}

$remoteCommand = @"
if [ ! -d "$DevRepo/.git" ]; then
    git clone "$RepoUrl" "$DevRepo"
fi
mkdir -p "$RemoteHome/logs"
# Rotate before switch-branch writes this run's first lines (#559). Guarded:
# a checkout from before #559 has no rotate-log.sh; deploy.sh rotates later.
if [ -f "$DevRepo/scripts/ops/rotate-log.sh" ]; then
    bash "$DevRepo/scripts/ops/rotate-log.sh" "$RemoteHome/logs/dev-deploy.log" >> "$RemoteHome/logs/dev-deploy.log" 2>&1
fi
$switchCmd >> "$RemoteHome/logs/dev-deploy.log" 2>&1
SWITCH_RC=`$?
tail -n 30 "$RemoteHome/logs/dev-deploy.log"
if [ "`$SWITCH_RC" -ne 0 ]; then
    echo "[ERROR] $switchName failed (exit `$SWITCH_RC) — aborting without building. See $RemoteHome/logs/dev-deploy.log"
    exit `$SWITCH_RC
fi
bash "$DevRepo/scripts/deploy/deploy.sh" --env dev "$Branch" $flagStr
"@

# Strip CRLF — bash on the server rejects Windows line endings
$remoteCommand = $remoteCommand -replace "`r`n", "`n"

Write-Host "Executing remote command on $Hostname" -ForegroundColor Yellow
Write-Host $remoteCommand -ForegroundColor Yellow

ssh $Hostname $remoteCommand
exit $LASTEXITCODE
