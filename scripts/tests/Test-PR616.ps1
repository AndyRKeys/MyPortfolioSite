<#
.SYNOPSIS
    Smoke tests for #616: dev-only sample data routes and deploy options.

.DESCRIPTION
    Read-only and refusal checks only: nothing is seeded, removed or deployed.
    - /api/dev/seed is 404 off dev (even without a login), 401 without a login on dev
    - POST /api/deploy needs a login
    - with -Token: GET /api/deploy/status names the options and options_reason
      (ok only while the deploy daemon's heartbeat is fresh)
    - with -Token: bad deploy options are a 400 (nothing queued), the
      sample-data counts load on dev, and a malformed older-copies delete is a
      400 (nothing removed)

        .\scripts\tests\Test-PR616.ps1 -BaseUrl https://dev.andykeys.me:3001 -Insecure
        .\scripts\tests\Test-PR616.ps1 -BaseUrl https://dev.andykeys.me:3001 -Insecure -Token $token
        .\scripts\tests\Test-PR616.ps1 -BaseUrl https://andykeys.me -Env prod -Token $token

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

function Invoke-Api($method, $path, $body, [switch]$Auth) {
    $params = @{ Method = $method; Uri = "$BaseUrl$path"; SkipHttpErrorCheck = $true; TimeoutSec = 15 } + $skipCert
    if ($Auth) { $params.Headers = @{ Authorization = "Bearer $Token" } }
    if ($null -ne $body) { $params.Body = ($body | ConvertTo-Json -Compress -Depth 5); $params.ContentType = 'application/json' }
    return Invoke-WebRequest @params
}

function Expect($label, $r, $code, $text) {
    if ($r.StatusCode -eq $code -and (-not $text -or $r.Content -match [regex]::Escape($text))) { Pass "$label -> $code" }
    else { Fail "$label -> $($r.StatusCode) $($r.Content) (expected $code $text)" }
}

Write-Host ""
Write-Host "=== #616: sample data and deploy options ($Env) ===" -ForegroundColor Magenta
Write-Host "  Target: $BaseUrl"
Write-Host ""

# ── 1. Without a login
Write-Host "--- 1. Without a login ---"
$seedCode = if ($Env -eq 'prod') { 404 } else { 401 }
Expect "GET /api/dev/seed"                 (Invoke-Api GET    '/api/dev/seed' $null)               $seedCode $null
Expect "POST /api/dev/seed"                (Invoke-Api POST   '/api/dev/seed' $null)               $seedCode $null
Expect "DELETE /api/dev/seed"              (Invoke-Api DELETE '/api/dev/seed' $null)               $seedCode $null
Expect "GET /api/dev/seed/older-copies"    (Invoke-Api GET    '/api/dev/seed/older-copies' $null)  $seedCode $null
Expect "POST /api/deploy with options"     (Invoke-Api POST   '/api/deploy/' @{ options = @{ dry_run = $true } }) 401 $null

if (-not $Token) {
    Write-Host "--- 2-3. Skipped: pass -Token for the logged-in checks ---" -ForegroundColor Yellow
} else {
    # ── 2. Bad deploy options are refused before anything is queued
    Write-Host "--- 2. Bad deploy options -> 400, nothing queued ---"
    $cases = @(
        @{ label = 'unknown option';   body = @{ options = @{ quiet = $true } };          expect = "Unknown deploy option 'quiet'" },
        @{ label = 'not a boolean';    body = @{ options = @{ dry_run = 'yes' } };        expect = "Deploy option 'dry_run' must be true or false" },
        @{ label = 'not an object';    body = @{ options = @('dry_run') };                expect = 'options must be an object of true/false values' }
    )
    if ($Env -eq 'prod') {
        $cases += @{ label = 'seed on prod';            body = @{ options = @{ seed = $true } };            expect = "Deploy option 'seed' is not available on prod" }
        $cases += @{ label = 'skip_regression on prod'; body = @{ options = @{ skip_regression = $true } }; expect = "Deploy option 'skip_regression' is not available on prod" }
    }
    foreach ($c in $cases) { Expect $c.label (Invoke-Api POST '/api/deploy/' $c.body -Auth) 400 $c.expect }

    $r = Invoke-Api GET '/api/deploy/status' $null -Auth
    if ($r.StatusCode -eq 200) {
        $s = $r.Content | ConvertFrom-Json
        $want = if ($Env -eq 'prod') { 'dry_run' } else { 'seed,dry_run,skip_regression,skip_vitest,skip_browser,install_host_scripts' }  # #652 added the fourth
        $got  = ($s.deploy_options -join ',')
        # options_reason (#616 review): ok only while the daemon's features file is fresh
        $reasonOk = @('ok', 'missing', 'old-daemon', 'stale') -contains $s.options_reason -and (($s.options_reason -eq 'ok') -eq ($s.options_supported -eq $true))
        if ($got -eq $want -and $reasonOk) { Pass "status lists deploy_options=$got (options_supported=$($s.options_supported) options_reason=$($s.options_reason))" }
        else { Fail "status deploy_options=$got (expected $want) options_supported=$($s.options_supported) options_reason=$($s.options_reason)" }
    } else { Fail "GET /api/deploy/status -> $($r.StatusCode)" }

    # ── 3. Sample data routes, logged in
    Write-Host "--- 3. Sample data routes, logged in ---"
    if ($Env -eq 'prod') {
        Expect "GET /api/dev/seed (logged in, prod)" (Invoke-Api GET '/api/dev/seed' $null -Auth) 404 'Not found'
    } else {
        $r = Invoke-Api GET '/api/dev/seed' $null -Auth
        if ($r.StatusCode -eq 200 -and ($r.Content | ConvertFrom-Json).env -eq 'dev') { Pass "GET /api/dev/seed -> 200 $($r.Content)" }
        else { Fail "GET /api/dev/seed -> $($r.StatusCode) $($r.Content)" }
        Expect "GET /api/dev/seed/older-copies" (Invoke-Api GET '/api/dev/seed/older-copies' $null -Auth) 200 'counts'
        Expect "DELETE older-copies, empty list"  (Invoke-Api DELETE '/api/dev/seed/older-copies' @{ items = @() } -Auth) 400 $null
        Expect "DELETE older-copies, bad type"    (Invoke-Api DELETE '/api/dev/seed/older-copies' @{ items = @(@{ type = 'user'; id = '00000000-0000-4000-8000-000000000000' }) } -Auth) 400 $null
    }
}

Write-Host ""
Write-Host "Passed: $pass  Failed: $fail"
if ($fail -gt 0) { exit 1 }
