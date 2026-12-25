<#
.SYNOPSIS
    Smoke tests for #615 (PR 677): scoped test-runner service tokens.

.DESCRIPTION
    Read-only checks (GETs, plus POSTs with an invalid body that the API
    refuses before saving anything):
    - without a token or with a junk one: 401 on a posts route and stats
    - with -RunnerToken (a test-runner token): posts and travel lists 200,
      POST /api/posts with no title 400 (got past auth), and 403 with a
      scope error on stats, deploy, auth/me, passkeys, Workspace, the
      activity log, CV history and AI Blog
    - on prod (-ExpectRunnerOff): the same token gets 403 "not enabled"
    - with -Token (the admin JWT): posts, stats and deploy status still 200

    Mint a test-runner token on the server (dev; 30 minutes, posts and travel only):

        $runner = ssh ak-home-server "cd ~/MyPortfolioSite-dev && docker compose exec -T backend node scripts/mint-test-token.js" | Select-Object -Last 1

        .\scripts\tests\Test-PR677.ps1 -BaseUrl https://dev.andykeys.me:3001 -Insecure
        .\scripts\tests\Test-PR677.ps1 -BaseUrl https://dev.andykeys.me:3001 -Insecure -RunnerToken $runner -Token $token
        .\scripts\tests\Test-PR677.ps1 -BaseUrl https://andykeys.me -RunnerToken $prodRunner -ExpectRunnerOff

.PARAMETER BaseUrl
    Base URL of the site (no trailing slash).

.PARAMETER Insecure
    Skip TLS certificate validation.

.PARAMETER RunnerToken
    Optional test-runner token from backend/scripts/mint-test-token.js.

.PARAMETER Token
    Optional admin JWT (localStorage adminToken in a logged-in admin tab).

.PARAMETER ExpectRunnerOff
    The site has test-runner tokens off (prod default): expect 403 "not enabled".
#>

param(
    [string]$BaseUrl = "https://dev.andykeys.me:3001",
    [switch]$Insecure,
    [string]$RunnerToken = "",
    [string]$Token = "",
    [switch]$ExpectRunnerOff
)

$ErrorActionPreference = "Stop"
$pass = 0
$fail = 0

function Pass($msg) { Write-Host "  [PASS] $msg" -ForegroundColor Green; $script:pass++ }
function Fail($msg) { Write-Host "  [FAIL] $msg" -ForegroundColor Red;   $script:fail++ }

$skipCert = if ($Insecure) { @{ SkipCertificateCheck = $true } } else { @{} }

function Invoke-Api([string]$Method, [string]$Path, [string]$Bearer = "", [string]$Body = "") {
    $params = @{ Method = $Method; Uri = "$BaseUrl$Path"; SkipHttpErrorCheck = $true; TimeoutSec = 30 } + $skipCert
    if ($Bearer) { $params.Headers = @{ Authorization = "Bearer $Bearer" } }
    if ($Body)   { $params.Body = $Body; $params.ContentType = 'application/json' }
    return Invoke-WebRequest @params
}

function Expect([string]$Label, $Response, [int]$Status, [string]$BodyLike = "") {
    $content = "$($Response.Content)"
    $ok = ($Response.StatusCode -eq $Status) -and ((-not $BodyLike) -or ($content -like "*$BodyLike*"))
    $snippet = $content.Substring(0, [Math]::Min(160, $content.Length))
    if ($ok) { Pass "$Label -> $Status" } else { Fail "$Label -> $($Response.StatusCode) $snippet (expected $Status$(if ($BodyLike) { " containing '$BodyLike'" }))" }
}

Write-Host ""
Write-Host "=== #615: scoped test-runner service tokens ===" -ForegroundColor Magenta
Write-Host "  Target: $BaseUrl"
Write-Host ""

# ── 1. No token, junk token
Write-Host "--- 1. Without a valid token ---"
Expect "GET /api/posts/all, no token"   (Invoke-Api GET '/api/posts/all') 401
Expect "GET /api/stats/visits, no token" (Invoke-Api GET '/api/stats/visits') 401
Expect "GET /api/posts/all, junk token" (Invoke-Api GET '/api/posts/all' 'not.a.jwt') 401

# ── 2. test-runner token
if (-not $RunnerToken) {
    Write-Host "--- 2. Skipped: pass -RunnerToken (see the help for the mint command) ---" -ForegroundColor Yellow
} elseif ($ExpectRunnerOff) {
    Write-Host "--- 2. test-runner token where they are off (prod) ---"
    Expect "GET /api/posts/all, test-runner" (Invoke-Api GET '/api/posts/all' $RunnerToken) 403 'not enabled'
    Expect "POST /api/posts, test-runner"    (Invoke-Api POST '/api/posts' $RunnerToken '{}') 403 'not enabled'
} else {
    Write-Host "--- 2. test-runner token: allowed routes ---"
    Expect "GET /api/posts/all"           (Invoke-Api GET '/api/posts/all' $RunnerToken) 200
    Expect "GET /api/travel/all"          (Invoke-Api GET '/api/travel/all' $RunnerToken) 200
    Expect "POST /api/posts with no title" (Invoke-Api POST '/api/posts' $RunnerToken '{"body_markdown":"x","post_date":"2026-01-01"}') 400

    Write-Host "--- 3. test-runner token: admin-only routes refuse it ---"
    foreach ($p in '/api/stats/visits', '/api/deploy/status', '/api/auth/me', '/api/auth/passkeys',
                   '/api/workspace/tasks', '/api/audit', '/api/cv/history', '/api/ai-blog/all') {
        Expect "GET $p, test-runner" (Invoke-Api GET $p $RunnerToken) 403 'scope'
    }
}

# ── 4. Admin token unchanged
if (-not $Token) {
    Write-Host "--- 4. Skipped: pass -Token for the admin checks ---" -ForegroundColor Yellow
} else {
    Write-Host "--- 4. Admin JWT still works ---"
    Expect "GET /api/posts/all, admin"     (Invoke-Api GET '/api/posts/all' $Token) 200
    Expect "GET /api/stats/visits, admin"  (Invoke-Api GET '/api/stats/visits' $Token) 200
    Expect "GET /api/deploy/status, admin" (Invoke-Api GET '/api/deploy/status' $Token) 200
}

Write-Host ""
Write-Host "Passed: $pass  Failed: $fail"
if ($fail -gt 0) { exit 1 }
