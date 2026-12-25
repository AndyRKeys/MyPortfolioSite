<#
.SYNOPSIS
    Smoke tests for #606 and #534 (PR 663): scheduled job status, server storage
    and the deploy daemon check.

.DESCRIPTION
    Read-only: nothing is deployed, queued or changed.
    - GET /api/stats/jobs and GET /api/stats/storage need a login (401)
    - with -Token: /api/stats/jobs lists backup, ai-drafts, tls-cert, deploy-daemon,
      containers, ai-lab and log-rotate (plus dev-cert on dev), each with a known state, no-store
    - with -Token: /api/stats/storage has disk, database, uploads, backups and
      errors; a second call within 5 minutes says cached; no-store
    - with -Token: GET /api/deploy/status carries daemon.running, and the
      deploy-daemon job agrees with it

        .\scripts\tests\Test-PR663.ps1 -BaseUrl https://dev.andykeys.me:3001 -Insecure
        .\scripts\tests\Test-PR663.ps1 -BaseUrl https://dev.andykeys.me:3001 -Insecure -Token $token
        .\scripts\tests\Test-PR663.ps1 -BaseUrl https://andykeys.me -Env prod -Token $token

.PARAMETER BaseUrl
    Base URL of the site (no trailing slash).

.PARAMETER Env
    dev (default) or prod: which environment BaseUrl is.

.PARAMETER Insecure
    Skip TLS certificate validation.

.PARAMETER Token
    Optional admin JWT (localStorage adminToken in a logged-in admin tab).
    Without it, only the login checks run.
#>

param(
    [string]$BaseUrl = "https://dev.andykeys.me:3001",
    [ValidateSet('dev', 'prod')][string]$Env = 'dev',
    [switch]$Insecure,
    [string]$Token = ""
)

$ErrorActionPreference = "Stop"
$pass = 0
$fail = 0

function Pass($msg) { Write-Host "  [PASS] $msg" -ForegroundColor Green; $script:pass++ }
function Fail($msg) { Write-Host "  [FAIL] $msg" -ForegroundColor Red;   $script:fail++ }

$skipCert = if ($Insecure) { @{ SkipCertificateCheck = $true } } else { @{} }

function Invoke-Api($path, [switch]$Auth) {
    $params = @{ Method = 'GET'; Uri = "$BaseUrl$path"; SkipHttpErrorCheck = $true; TimeoutSec = 30 } + $skipCert
    if ($Auth) { $params.Headers = @{ Authorization = "Bearer $Token" } }
    return Invoke-WebRequest @params
}

function NoStore($label, $r) {
    if (("$($r.Headers['Cache-Control'])") -match 'no-store') { Pass "$label is no-store" }
    else { Fail "$label Cache-Control=$($r.Headers['Cache-Control']) (expected no-store)" }
}

Write-Host "`n== Login required"
foreach ($path in '/api/stats/jobs', '/api/stats/storage') {
    $r = Invoke-Api $path
    if ($r.StatusCode -eq 401) { Pass "GET $path without a login -> 401" } else { Fail "GET $path without a login -> $($r.StatusCode) (expected 401)" }
}

if (-not $Token) {
    Write-Host "`n(no -Token: skipping the logged-in checks)"
} else {
    Write-Host "`n== Scheduled jobs"
    $r = Invoke-Api '/api/stats/jobs' -Auth
    if ($r.StatusCode -ne 200) { Fail "GET /api/stats/jobs -> $($r.StatusCode) $($r.Content)" }
    else {
        NoStore 'GET /api/stats/jobs' $r
        $v = $r.Content | ConvertFrom-Json
        $ids = @($v.jobs | ForEach-Object { $_.id })
        $want = @('backup', 'ai-drafts', 'tls-cert', 'deploy-daemon', 'containers', 'ai-lab', 'log-rotate')
        if ($Env -eq 'dev') { $want += 'dev-cert' }
        if (($ids -join ',') -eq ($want -join ',')) { Pass "job rows: $($ids -join ', ')" } else { Fail "job rows: $($ids -join ', ') (expected $($want -join ', '))" }
        $bad = @($v.jobs | Where-Object { $_.state -notin @('ok', 'fail', 'unknown', 'off') })
        if ($bad.Count -eq 0) { Pass "every state is ok/fail/unknown/off" } else { Fail "unknown states: $($bad | ConvertTo-Json -Compress)" }
        $anyFailed = @($v.jobs | Where-Object { $_.state -eq 'fail' }).Count -gt 0
        if ($v.anyFailed -eq $anyFailed) { Pass "anyFailed=$($v.anyFailed) matches the rows" } else { Fail "anyFailed=$($v.anyFailed) but rows say $anyFailed" }
        foreach ($j in $v.jobs) { Write-Host ("     {0,-14} {1,-8} {2}" -f $j.id, $j.state, $j.reason) }
        $daemonRow = $v.jobs | Where-Object { $_.id -eq 'deploy-daemon' }

        Write-Host "`n== Deploy daemon"
        $s = (Invoke-Api '/api/deploy/status' -Auth).Content | ConvertFrom-Json
        if ($null -ne $s.daemon -and $s.daemon.running -is [bool]) {
            Pass "deploy status daemon.running=$($s.daemon.running) heartbeat_age_seconds=$($s.daemon.heartbeat_age_seconds) reason=$($s.daemon.reason)"
            $agree = ($s.daemon.running -eq $true) -eq ($daemonRow.reason -ne 'not-running' -and $daemonRow.reason -ne 'clock-skew')
            if ($agree) { Pass "deploy-daemon job ($($daemonRow.state)/$($daemonRow.reason)) agrees with deploy status" }
            else { Fail "deploy-daemon job $($daemonRow.state)/$($daemonRow.reason) disagrees with daemon.running=$($s.daemon.running)" }
        } else { Fail "GET /api/deploy/status has no daemon.running: $($s.daemon | ConvertTo-Json -Compress)" }
    }

    Write-Host "`n== Storage"
    $r = Invoke-Api '/api/stats/storage' -Auth
    if ($r.StatusCode -ne 200) { Fail "GET /api/stats/storage -> $($r.StatusCode) $($r.Content)" }
    else {
        NoStore 'GET /api/stats/storage' $r
        $v = $r.Content | ConvertFrom-Json
        $keys = $v.PSObject.Properties.Name
        $missing = @('disk', 'database', 'uploads', 'backups', 'errors', 'cached') | Where-Object { $_ -notin $keys }
        if (-not $missing) { Pass "storage keys present; errors=[$(@($v.errors) -join ',')]" } else { Fail "storage keys missing: $($missing -join ', ')" }
        if ($v.disk) { Write-Host "     disk $($v.disk.usedPercent)% used" }
        if ($v.uploads) { Write-Host "     uploads $($v.uploads.files) files, skipped $($v.uploads.skipped)" }
        $again = (Invoke-Api '/api/stats/storage' -Auth).Content | ConvertFrom-Json
        if ($again.cached -eq $true) { Pass "second call within 5 minutes is cached" } else { Fail "second call cached=$($again.cached) (expected true)" }
    }
}

Write-Host ""
Write-Host "Passed: $pass  Failed: $fail"
if ($fail -gt 0) { exit 1 }
