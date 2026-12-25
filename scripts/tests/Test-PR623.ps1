<#
.SYNOPSIS
    Smoke tests for #588: node-cron upgraded from v3 to v4.

.DESCRIPTION
    Read-only checks over SSH, run after this branch has been deployed to dev:
      1. the dev backend container has node-cron 4.x installed
      2. the AI blog scheduler started cleanly at boot (registered, or "not set")
         and logged no "Invalid cron expression" error
      3. npm audit --omit=dev no longer reports the uuid advisory

    .\scripts\tests\Test-PR623.ps1 [-Hostname ak-home-server]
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

$container = 'portfolio_dev-backend-1'

Write-Host ""
Write-Host "=== #588: node-cron v4 ===" -ForegroundColor Magenta
Write-Host "  Host: $Hostname  Container: $container"
Write-Host ""

# ── 1. Installed version
Write-Host "--- 1. node-cron version in the dev backend ---"
$version = Invoke-Remote "docker exec $container node -p ""require('/app/node_modules/node-cron/package.json').version"""
if ($version -match '^4\.') { Pass "node-cron $version" } else { Fail "expected 4.x, found '$version'. Deploy this branch to dev first" }

# ── 2. Scheduler at boot
Write-Host "--- 2. AI blog scheduler at boot ---"
# #605 renamed the prefix to [ai-drafts] ("job scheduled"); accept both
$lines = Invoke-Remote "docker logs $container 2>&1 | grep -E 'scheduler/ai-blog|\[ai-drafts\]' | tail -5"
Info ($lines -replace "`n", "`n         ")
if ($lines -match 'Invalid cron expression') {
    Fail "scheduler rejected AI_BLOG_SCHEDULE"
} elseif ($lines -match 'generation registered|not set|job scheduled') {
    Pass "scheduler started cleanly"
} else {
    Fail "no [scheduler/ai-blog] or [ai-drafts] start-up line in the container log"
}

# ── 3. Audit
Write-Host "--- 3. npm audit (production dependencies) ---"
$audit = Invoke-Remote "docker exec -w /app $container npm audit --omit=dev 2>&1"
if ($audit -match 'GHSA-w5hq-g745-h8pq|node_modules/node-cron/node_modules/uuid') {
    Fail "uuid advisory still reported through node-cron"
} else {
    Pass "no uuid advisory through node-cron"
}
if ($audit -match 'cron-parser') { Info "cron-parser advisory (via pg-boss) is expected, tracked in #622" }

Write-Host ""
Write-Host "Passed: $pass  Failed: $fail"
if ($fail -gt 0) { exit 1 }
