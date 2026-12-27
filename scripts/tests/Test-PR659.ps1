<#
.SYNOPSIS
    Smoke tests for #652 (PR 659): the dev-only Install host scripts deploy option.

.DESCRIPTION
    Read-only and refusal checks only: nothing is deployed or installed.
    - POST /api/deploy with install_host_scripts and GET /api/deploy/status need a login
    - with -Token: a non-boolean install_host_scripts is a 400 (nothing queued);
      on prod even true is a 400
    - with -Token: GET /api/deploy/status lists install_host_scripts on dev only,
      daemon_options is a subset of deploy_options (empty unless the daemon is
      fresh), and host_scripts is null or { branch, commit, released } with
      released true only for main

        .\scripts\tests\Test-PR659.ps1 -BaseUrl https://dev.andykeys.me:3001 -Insecure
        .\scripts\tests\Test-PR659.ps1 -BaseUrl https://dev.andykeys.me:3001 -Insecure -Token $token
        .\scripts\tests\Test-PR659.ps1 -BaseUrl https://andykeys.me -Env prod -Token $token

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
Write-Host "=== #652: Install host scripts deploy option ($Env) ===" -ForegroundColor Magenta
Write-Host "  Target: $BaseUrl"
Write-Host ""

# ── 1. Without a login
Write-Host "--- 1. Without a login ---"
Expect "POST /api/deploy with install_host_scripts" (Invoke-Api POST '/api/deploy/' @{ options = @{ install_host_scripts = $true } }) 401 $null
Expect "GET /api/deploy/status"                     (Invoke-Api GET  '/api/deploy/status' $null) 401 $null

if (-not $Token) {
    Write-Host "--- 2-3. Skipped: pass -Token for the logged-in checks ---" -ForegroundColor Yellow
} else {
    # ── 2. Bad values are refused before anything is queued
    Write-Host "--- 2. Refusals -> 400, nothing queued ---"
    $cases = @(
        @{ label = 'install_host_scripts as a string'; body = @{ options = @{ install_host_scripts = 'true' } }; expect = "Deploy option 'install_host_scripts' must be true or false" },
        @{ label = 'install_host_scripts as a number'; body = @{ options = @{ install_host_scripts = 1 } };      expect = "Deploy option 'install_host_scripts' must be true or false" }
    )
    if ($Env -eq 'prod') {
        $cases += @{ label = 'install_host_scripts on prod'; body = @{ options = @{ install_host_scripts = $true } }; expect = "Deploy option 'install_host_scripts' is not available on prod" }
    }
    foreach ($c in $cases) { Expect $c.label (Invoke-Api POST '/api/deploy/' $c.body -Auth) 400 $c.expect }

    # ── 3. What the page is told
    Write-Host "--- 3. GET /api/deploy/status ---"
    $r = Invoke-Api GET '/api/deploy/status' $null -Auth
    if ($r.StatusCode -ne 200) {
        Fail "GET /api/deploy/status -> $($r.StatusCode)"
    } else {
        $s = $r.Content | ConvertFrom-Json
        $want = if ($Env -eq 'prod') { 'dry_run' } else { 'seed,dry_run,skip_regression,skip_vitest,skip_browser,install_host_scripts' }
        $got  = ($s.deploy_options -join ',')
        if ($got -eq $want) { Pass "deploy_options=$got" } else { Fail "deploy_options=$got (expected $want)" }

        # daemon_options: what the running daemon applies; a #616 daemon lacks install_host_scripts
        $daemon = @($s.daemon_options)
        $subset = -not ($daemon | Where-Object { $_ -notin @('seed', 'dry_run', 'skip_regression', 'skip_vitest', 'skip_browser', 'install_host_scripts') })
        $emptyUnlessOk = ($s.options_supported -eq $true) -or ($daemon.Count -eq 0)
        if ($null -ne $s.daemon_options -and $subset -and $emptyUnlessOk) {
            $note = if ($daemon -contains 'install_host_scripts') { 'daemon applies install_host_scripts' } else { 'daemon too old for install_host_scripts: toggle greyed out' }
            Pass "daemon_options=$($daemon -join ',') options_reason=$($s.options_reason) ($note)"
        } else { Fail "daemon_options=$($daemon -join ',') options_supported=$($s.options_supported) (expected a known subset, empty unless supported)" }

        # host_scripts: null (nothing recorded) or where the installed copies came from
        $h = $s.host_scripts
        if ($null -eq $h) { Pass "host_scripts=null (no install record yet)" }
        elseif ($h.branch -match '^[A-Za-z0-9._/-]{1,100}$' -and $h.commit -match '^([0-9a-f]{40}|unknown)$' -and (($h.branch -eq 'main') -eq ($h.released -eq $true))) {
            $warn = if ($h.released) { '' } else { ' — page shows a warning' }
            Pass "host_scripts: installed from $($h.branch) @ $($h.commit.Substring(0, [Math]::Min(7, $h.commit.Length))) released=$($h.released)$warn"
        } else { Fail "host_scripts malformed: $($h | ConvertTo-Json -Compress)" }
    }
}

Write-Host ""
Write-Host "Passed: $pass  Failed: $fail"
if ($fail -gt 0) { exit 1 }
