<#
.SYNOPSIS
    Smoke tests for #654 (PR 662): the read-only GitHub card on the AI Lab page.

.DESCRIPTION
    Read-only checks only: GET /api/ai-lab/github reads GitHub and changes nothing.
    - without a login: 401
    - with -Token: 200 with issues and pulls arrays and an authenticated boolean,
      Cache-Control: no-store, and a second call straight after is served from the
      server's cache (cached: true)
    - a 502 (GitHub unreachable or rate limited) is reported, not passed: the card
      shows the same message

        .\scripts\tests\Test-PR662.ps1 -BaseUrl https://dev.andykeys.me:3001 -Insecure
        .\scripts\tests\Test-PR662.ps1 -BaseUrl https://dev.andykeys.me:3001 -Insecure -Token $token
        .\scripts\tests\Test-PR662.ps1 -BaseUrl https://andykeys.me -Token $token

.PARAMETER BaseUrl
    Base URL of the site (no trailing slash).

.PARAMETER Insecure
    Skip TLS certificate validation.

.PARAMETER Token
    Optional admin JWT (localStorage adminToken in a logged-in admin tab).
    Without it, only the login check runs.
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

function Invoke-Api($path, [switch]$Auth) {
    $params = @{ Method = 'GET'; Uri = "$BaseUrl$path"; SkipHttpErrorCheck = $true; TimeoutSec = 30 } + $skipCert
    if ($Auth) { $params.Headers = @{ Authorization = "Bearer $Token" } }
    return Invoke-WebRequest @params
}

Write-Host ""
Write-Host "=== #654: AI Lab GitHub card ===" -ForegroundColor Magenta
Write-Host "  Target: $BaseUrl"
Write-Host ""

# ── 1. Without a login
Write-Host "--- 1. Without a login ---"
$r = Invoke-Api '/api/ai-lab/github'
if ($r.StatusCode -eq 401) { Pass "GET /api/ai-lab/github -> 401" } else { Fail "GET /api/ai-lab/github -> $($r.StatusCode) (expected 401)" }

if (-not $Token) {
    Write-Host "--- 2. Skipped: pass -Token for the logged-in checks ---" -ForegroundColor Yellow
} else {
    # ── 2. The view the card renders
    Write-Host "--- 2. GET /api/ai-lab/github with a login ---"
    $r = Invoke-Api '/api/ai-lab/github' -Auth
    if ($r.StatusCode -eq 502) {
        Fail "GET /api/ai-lab/github -> 502 $($r.Content) (GitHub unreachable or rate limited; see RUNBOOK and GITHUB_READ_TOKEN)"
    } elseif ($r.StatusCode -ne 200) {
        Fail "GET /api/ai-lab/github -> $($r.StatusCode) $($r.Content) (expected 200)"
    } else {
        Pass "GET /api/ai-lab/github -> 200"
        $v = $r.Content | ConvertFrom-Json

        # Arrays survive ConvertFrom-Json as Object[] (or $null members when absent)
        $hasIssues = $v.PSObject.Properties.Name -contains 'issues' -and ($null -eq $v.issues -or $v.issues -is [array])
        $hasPulls  = $v.PSObject.Properties.Name -contains 'pulls'  -and ($null -eq $v.pulls  -or $v.pulls  -is [array])
        if ($hasIssues -and $hasPulls) { Pass "issues=$(@($v.issues).Count) pulls=$(@($v.pulls).Count)" }
        else { Fail "issues/pulls missing or not arrays: $($r.Content.Substring(0, [Math]::Min(200, $r.Content.Length)))" }

        if ($v.authenticated -is [bool]) {
            $note = if ($v.authenticated) { 'GITHUB_READ_TOKEN set' } else { 'no token: the card shows the set GITHUB_READ_TOKEN note' }
            Pass "authenticated=$($v.authenticated) ($note)"
        } else { Fail "authenticated is not a boolean: $($v.authenticated)" }

        $cc = "$($r.Headers['Cache-Control'])"
        if ($cc -match 'no-store') { Pass "Cache-Control: $cc" } else { Fail "Cache-Control: '$cc' (expected no-store)" }

        # ── 3. A second call straight after comes from the server's cache
        Write-Host "--- 3. Second call is cached ---"
        $r2 = Invoke-Api '/api/ai-lab/github' -Auth
        if ($r2.StatusCode -eq 200 -and ($r2.Content | ConvertFrom-Json).cached -eq $true) { Pass "second call -> 200 cached=true" }
        else { Fail "second call -> $($r2.StatusCode) $($r2.Content.Substring(0, [Math]::Min(200, $r2.Content.Length))) (expected 200 cached=true)" }
    }
}

Write-Host ""
Write-Host "Passed: $pass  Failed: $fail"
if ($fail -gt 0) { exit 1 }
