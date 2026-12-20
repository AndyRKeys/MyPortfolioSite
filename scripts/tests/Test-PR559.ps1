<#
.SYNOPSIS
    Smoke tests for #559: deploy and ops log rotation on ak-home-server.

.DESCRIPTION
    Read-only checks over SSH, run after this branch has been deployed to dev:
      1. the last dev deploy logged a [deploy:log-rotate] checkpoint
      2. rotated copies (if any) follow the .1 / .N.gz layout, with at most 5 kept
      3. the ops-log rotation cron is installed (after running --install-cron once)
      4. the ops-log rotation script runs cleanly and prints one line per log

    .\scripts\tests\Test-PR559.ps1 [-Hostname ak-home-server]
#>

param(
    [string]$Hostname = 'ak-home-server'
)

$ErrorActionPreference = "Stop"
$pass = 0
$fail = 0
function Pass($msg) { Write-Host "  [PASS] $msg" -ForegroundColor Green; $script:pass++ }
function Fail($msg) { Write-Host "  [FAIL] $msg" -ForegroundColor Red;   $script:fail++ }
function Info($msg) { Write-Host "  [INFO] $msg" -ForegroundColor Cyan }
function Invoke-Remote($cmd) { (ssh $Hostname $cmd) -join "`n" }

Write-Host ""
Write-Host "=== #559: log rotation ===" -ForegroundColor Magenta
Write-Host "  Host: $Hostname"
Write-Host ""

# ── 1. Checkpoint line from the last deploy
Write-Host "--- 1. [deploy:log-rotate] checkpoint in dev deploy log ---"
$line = Invoke-Remote 'grep -h "\[deploy:log-rotate\]" ~/logs/dev-deploy.log ~/logs/dev-deploy.log.1 2>/dev/null | tail -1'
if ($line) { Pass "last checkpoint: $line" } else { Fail "no [deploy:log-rotate] line. Deploy this branch to dev first" }

# ── 2. Layout and retention
Write-Host "--- 2. Rotated copies layout ---"
$files = Invoke-Remote 'ls -1 ~/logs/dev-deploy.log* ~/logs/prod-deploy.log* 2>/dev/null | xargs -n1 basename'
Info ($files -replace "`n", ', ')
$bad = ($files -split "`n") | Where-Object { $_ -and $_ -notmatch '^(dev|prod)-deploy\.log(\.1|\.[2-5]\.gz)?$' }
if (-not $bad) { Pass "only .log, .1 and .2-5.gz copies present" } else { Fail "unexpected files: $($bad -join ', ')" }
$size = [int64](Invoke-Remote 'wc -c < ~/logs/dev-deploy.log')
if ($size -le 5242880 -or $line -notmatch 'rotated') { Pass "dev-deploy.log is $([math]::Round($size/1MB,2)) MB" }
else { Fail "dev-deploy.log is $([math]::Round($size/1MB,2)) MB after a rotation" }

# ── 3. Cron
Write-Host "--- 3. Ops-log rotation cron ---"
$cron = Invoke-Remote 'crontab -l 2>/dev/null | grep rotate-ops-logs.sh'
if ($cron -match '^17 3 \* \* \*') { Pass "cron installed: $cron" }
else {
    # Install from the PROD checkout once released: the dev checkout switches
    # branches, so a cron pointing into it could vanish with a feature branch.
    Info "cron not installed yet (expected before release). After release: bash ~/MyPortfolioSite/scripts/ops/rotate-ops-logs.sh --install-cron"
}

# ── 4. Ops rotation run (safe: files under 5 MB are skipped)
Write-Host "--- 4. rotate-ops-logs.sh run ---"
$out = Invoke-Remote 'bash ~/MyPortfolioSite-dev/scripts/ops/rotate-ops-logs.sh; echo "rc=$?"'
Info ($out -replace "`n", "`n         ")
$n = ([regex]::Matches($out, '\[log-rotate\] (skip|rotated|truncated)')).Count
if ($out -match 'rc=0' -and $n -ge 5) { Pass "ran cleanly, $n files reported" } else { Fail "unexpected output (rc/line count)" }

Write-Host ""
Write-Host "Passed: $pass  Failed: $fail"
if ($fail -gt 0) { exit 1 }
