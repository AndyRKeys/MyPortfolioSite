<#
.SYNOPSIS
    Smoke tests for #627: the admin Deploy button deploys the selected branch.
    Also #632: GET /api/deploy/stream refuses a malformed runId.

.DESCRIPTION
    Checks that POST /api/deploy needs a login, and, with an admin token, that a
    bad or unknown branch is refused with 400. A refused request queues nothing,
    so this script never starts a deploy. Deploying a real branch is a manual
    step in the PR test plan.

        .\scripts\tests\Test-PR627.ps1 -BaseUrl https://dev.andykeys.me:3001 -Insecure
        .\scripts\tests\Test-PR627.ps1 -BaseUrl https://dev.andykeys.me:3001 -Insecure -Token $token

.PARAMETER BaseUrl
    Base URL of the site (no trailing slash).

.PARAMETER Insecure
    Skip TLS certificate validation (self-signed dev certs).

.PARAMETER Token
    Optional admin JWT (localStorage adminToken in a logged-in admin tab).
    Without it, only the 401 checks run.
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

function Invoke-Deploy($body, [switch]$Auth) {
    $params = @{ Method = 'POST'; Uri = "$BaseUrl/api/deploy/"; SkipHttpErrorCheck = $true; TimeoutSec = 15 } + $skipCert
    if ($Auth) { $params.Headers = @{ Authorization = "Bearer $Token" } }
    if ($null -ne $body) { $params.Body = ($body | ConvertTo-Json -Compress); $params.ContentType = 'application/json' }
    return Invoke-WebRequest @params
}

Write-Host ""
Write-Host "=== #627: deploy the selected branch ===" -ForegroundColor Magenta
Write-Host "  Target: $BaseUrl"
Write-Host ""

# ── 1. Deploying needs a login
Write-Host "--- 1. POST /api/deploy without a login (401) ---"
$code = (Invoke-Deploy @{ branch = 'dev' }).StatusCode
if ($code -eq 401) { Pass "POST /api/deploy/ -> 401" } else { Fail "POST /api/deploy/ -> $code (expected 401)" }

# ── 2. Bad or unknown branches are refused before anything is queued
if (-not $Token) {
    Write-Host "--- 2. Skipped: pass -Token to check branch validation ---" -ForegroundColor Yellow
} else {
    Write-Host "--- 2. Bad or unknown branch -> 400, nothing queued ---"
    $cases = @(
        @{ label = 'unknown branch';       body = @{ branch = 'pr627-smoke/does-not-exist' }; expect = 'not found on origin' },
        @{ label = 'path traversal';       body = @{ branch = '../../etc/passwd' };           expect = 'Invalid branch name' },
        @{ label = 'shell metacharacters'; body = @{ branch = 'dev;id' };                     expect = 'Invalid branch name' },
        @{ label = 'leading dash';         body = @{ branch = '--rollback' };                 expect = 'Invalid branch name' },
        @{ label = 'not a string';         body = @{ branch = @('dev') };                     expect = 'Invalid branch name' }
    )
    foreach ($c in $cases) {
        $r = Invoke-Deploy $c.body -Auth
        if ($r.StatusCode -eq 400 -and $r.Content -match [regex]::Escape($c.expect)) { Pass "$($c.label) -> 400 ($($c.expect))" }
        else { Fail "$($c.label) -> $($r.StatusCode) $($r.Content) (expected 400 '$($c.expect)')" }
    }

    # ── 3. #632: resume refuses a malformed run ID (read-only; queues nothing)
    Write-Host "--- 3. GET /api/deploy/stream?runId=<bad> -> 400 (#632) ---"
    $params = @{ Method = 'GET'; Uri = "$BaseUrl/api/deploy/stream?runId=..%2F..%2Fetc"; SkipHttpErrorCheck = $true; TimeoutSec = 15;
                 Headers = @{ Authorization = "Bearer $Token" } } + $skipCert
    $r = Invoke-WebRequest @params
    if ($r.StatusCode -eq 400 -and $r.Content -match 'Invalid runId') { Pass "malformed runId -> 400 (Invalid runId)" }
    else { Fail "malformed runId -> $($r.StatusCode) $($r.Content) (expected 400 'Invalid runId')" }
}

Write-Host ""
Write-Host "Passed: $pass  Failed: $fail"
if ($fail -gt 0) { exit 1 }
