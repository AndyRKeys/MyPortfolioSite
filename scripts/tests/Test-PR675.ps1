<#
.SYNOPSIS
    Smoke tests for #605 (PR 675): nightly AI drafts switch and time.

.DESCRIPTION
    Changes nothing: only reads, and saves that the backend refuses (400).
    A valid save would pin the site's settings in the database (so
    AI_BLOG_SCHEDULE would stop applying), so this script never sends one.
    - GET and PUT /api/ai-blog/schedule need a login (401), and are not
      taken for a blog slug
    - with -Token: GET answers enabled, time (HH:MM), timezone Europe/London,
      source env|db, nextRunAt (null when off) and lastRun, no-store
    - with -Token: a bad time (25:00, cron syntax, missing field) is 400 and
      leaves the settings as they were
    - with -Token: the Stats ai-drafts row agrees with the switch

        .\scripts\tests\Test-PR675.ps1 -BaseUrl https://dev.andykeys.me:3001 -Insecure
        .\scripts\tests\Test-PR675.ps1 -BaseUrl https://dev.andykeys.me:3001 -Insecure -Token $token
        .\scripts\tests\Test-PR675.ps1 -BaseUrl https://andykeys.me -Token $token

.PARAMETER BaseUrl
    Base URL of the site (no trailing slash).

.PARAMETER Insecure
    Skip TLS certificate validation.

.PARAMETER Token
    Optional admin JWT (localStorage adminToken in a logged-in admin tab).
    Without it, only the login checks run.
#>

param(
    [string]$BaseUrl = "https://dev.andykeys.me:3001",
    [switch]$Insecure,
    [string]$Token = ""
)

$ErrorActionPreference = "Stop"
$pass = 0
$fail = 0

function Pass($msg) { Write-Host "  [PASS] $msg" -ForegroundColor Green; $script:pass++ }
function Fail($msg) { Write-Host "  [FAIL] $msg" -ForegroundColor Red;   $script:fail++ }

$skipCert = if ($Insecure) { @{ SkipCertificateCheck = $true } } else { @{} }

function Invoke-Api($method, $path, $body = $null, [switch]$Auth) {
    $params = @{ Method = $method; Uri = "$BaseUrl$path"; SkipHttpErrorCheck = $true; TimeoutSec = 30 } + $skipCert
    if ($Auth) { $params.Headers = @{ Authorization = "Bearer $Token" } }
    if ($null -ne $body) { $params.Body = ($body | ConvertTo-Json -Compress); $params.ContentType = 'application/json' }
    return Invoke-WebRequest @params
}

Write-Host "`n== Login required"
$r = Invoke-Api 'GET' '/api/ai-blog/schedule'
if ($r.StatusCode -eq 401) { Pass "GET /api/ai-blog/schedule without a login -> 401 (not a slug lookup)" } else { Fail "GET without a login -> $($r.StatusCode) (expected 401)" }
$r = Invoke-Api 'PUT' '/api/ai-blog/schedule' @{ enabled = $false; time = '23:59' }
if ($r.StatusCode -eq 401) { Pass "PUT /api/ai-blog/schedule without a login -> 401, nothing saved" } else { Fail "PUT without a login -> $($r.StatusCode) (expected 401)" }

if (-not $Token) {
    Write-Host "`n(no -Token: skipping the logged-in checks)"
} else {
    Write-Host "`n== Current settings"
    $r = Invoke-Api 'GET' '/api/ai-blog/schedule' -Auth
    $before = $null
    if ($r.StatusCode -ne 200) { Fail "GET /api/ai-blog/schedule -> $($r.StatusCode) $($r.Content)" }
    else {
        if (("$($r.Headers['Cache-Control'])") -match 'no-store') { Pass "GET is no-store" } else { Fail "Cache-Control=$($r.Headers['Cache-Control']) (expected no-store)" }
        $before = $r.Content | ConvertFrom-Json
        $okShape = ($before.enabled -is [bool]) -and ("$($before.time)" -match '^([01]\d|2[0-3]):[0-5]\d$') -and
                   ($before.timezone -eq 'Europe/London') -and ($before.source -in 'env', 'db')
        if ($okShape) { Pass "enabled=$($before.enabled) time=$($before.time) $($before.timezone) source=$($before.source)" } else { Fail "unexpected shape: $($r.Content)" }
        $nextOk = if ($before.enabled) { $null -ne $before.nextRunAt } else { $null -eq $before.nextRunAt }
        if ($nextOk) { Pass "nextRunAt=$($before.nextRunAt) matches the switch" } else { Fail "nextRunAt=$($before.nextRunAt) with enabled=$($before.enabled)" }
        $known = 'saved', 'no-activity', 'off', 'failed', 'settings-unreadable'
        if ($null -eq $before.lastRun -or $before.lastRun.result -in $known) { Pass "lastRun: $(if ($before.lastRun) { "$($before.lastRun.result) at $($before.lastRun.at)" } else { 'none yet' })" }
        else { Fail "lastRun has an unknown result: $($before.lastRun | ConvertTo-Json -Compress)" }
    }

    Write-Host "`n== Bad input is refused (nothing saved)"
    foreach ($bad in @(
        @{ enabled = $true; time = '25:00' },
        @{ enabled = $true; time = '0 9 * * *' },
        @{ enabled = $true }
    )) {
        $json = $bad | ConvertTo-Json -Compress
        $r = Invoke-Api 'PUT' '/api/ai-blog/schedule' $bad -Auth
        if ($r.StatusCode -eq 400) { Pass "PUT $json -> 400 ($(($r.Content | ConvertFrom-Json).error))" } else { Fail "PUT $json -> $($r.StatusCode) (expected 400)" }
    }
    if ($before) {
        $after = (Invoke-Api 'GET' '/api/ai-blog/schedule' -Auth).Content | ConvertFrom-Json
        if ($after.enabled -eq $before.enabled -and $after.time -eq $before.time -and $after.source -eq $before.source) { Pass "settings unchanged after the refused saves" }
        else { Fail "settings changed: before $($before | ConvertTo-Json -Compress) after $($after | ConvertTo-Json -Compress)" }

        Write-Host "`n== Stats page row"
        $jobs = (Invoke-Api 'GET' '/api/stats/jobs' -Auth).Content | ConvertFrom-Json
        $row = $jobs.jobs | Where-Object { $_.id -eq 'ai-drafts' }
        $agrees = if ($before.enabled) { $row.state -ne 'off' } else { $row.state -eq 'off' }
        if ($row -and $agrees) { Pass "ai-drafts row state=$($row.state) reason=$($row.reason) agrees with enabled=$($before.enabled)" }
        else { Fail "ai-drafts row $($row | ConvertTo-Json -Compress) vs enabled=$($before.enabled)" }
    }
}

Write-Host ""
Write-Host "Passed: $pass  Failed: $fail"
if ($fail -gt 0) { exit 1 }
