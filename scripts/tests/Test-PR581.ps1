<#
.SYNOPSIS
    Smoke tests for #581: separate rate limits for magic-link send and verify.

.DESCRIPTION
    Sends 8 requests to /api/auth/email/verify (more than the old shared 5/h
    budget), then requests a magic link with a NON-admin address. The admin
    address gate answers {sent:true} without sending mail, so no email is sent.
    Before #581 the send request returned 429; now it must return 200.

    Uses 1 of your 5 hourly /email/send requests on the target, plus 8 of the
    20 verify requests. Run it against DEV, not prod.

        .\scripts\tests\Test-PR581.ps1 -BaseUrl https://dev.andykeys.me:3001 -Insecure

.PARAMETER BaseUrl
    Base URL of the site (no trailing slash). /api is appended.

.PARAMETER Insecure
    Skip TLS certificate validation (self-signed dev certs).
#>

param(
    [string]$BaseUrl  = "https://dev.andykeys.me:3001",
    [switch]$Insecure
)

$ErrorActionPreference = "Stop"
$pass = 0
$fail = 0

function Pass($msg) { Write-Host "  [PASS] $msg" -ForegroundColor Green; $script:pass++ }
function Fail($msg) { Write-Host "  [FAIL] $msg" -ForegroundColor Red;   $script:fail++ }
function Info($msg) { Write-Host "  [INFO] $msg" -ForegroundColor Cyan }

$skipCert = if ($Insecure) { @{ SkipCertificateCheck = $true } } else { @{} }
$api = "$BaseUrl/api"

function Invoke-Status($method, $url, $body) {
    $params = @{ Method = $method; Uri = $url; SkipHttpErrorCheck = $true } + $skipCert
    if ($body) { $params.Body = ($body | ConvertTo-Json); $params.ContentType = 'application/json' }
    $r = Invoke-WebRequest @params
    return $r
}

Write-Host ""
Write-Host "=== #581: magic-link send/verify rate limits are separate ===" -ForegroundColor Magenta
Write-Host "  Target: $api"
Write-Host ""

# ── 1. Burn more than the old shared budget on /email/verify
Write-Host "--- 1. 8 x POST /auth/email/verify (bogus token) ---"
$codes = @()
for ($i = 1; $i -le 8; $i++) {
    $codes += (Invoke-Status POST "$api/auth/email/verify" @{ token = "pr581-smoke-$i" }).StatusCode
}
Info "verify status codes: $($codes -join ', ')"
if ($codes -notcontains 429) { Pass "8 verify requests stay under the verify limit (no 429)" }
else { Fail "verify returned 429 within 8 requests (verify limit should be 20/h)" }

# ── 2. Requesting a link must still work
Write-Host "--- 2. POST /auth/email/send (non-admin address, no mail sent) ---"
$r = Invoke-Status POST "$api/auth/email/send" @{ email = "pr581-smoke@example.org" }
if ($r.StatusCode -eq 200) { Pass "send not blocked by verify traffic (200)" }
elseif ($r.StatusCode -eq 429) { Fail "send returned 429: verify requests still use up the send budget (or 5 sends already used this hour)" }
else { Fail "send returned unexpected $($r.StatusCode): $($r.Content)" }

# ── 3. Rate-limit headers identify a separate verify budget
Write-Host "--- 3. RateLimit headers on verify ---"
$r = Invoke-Status POST "$api/auth/email/verify" @{ token = "pr581-smoke-hdr" }
$policy = [string]($r.Headers['RateLimit-Policy'] | Select-Object -First 1)
if ($policy -match '^20;') { Pass "verify RateLimit-Policy is 20 per window ($policy)" }
else { Fail "verify RateLimit-Policy not 20 per window (got '$policy')" }

Write-Host ""
Write-Host "Passed: $pass  Failed: $fail"
Write-Host "Server-side, a block now logs: docker compose logs backend | grep '\[rateLimit\] Blocked'"
if ($fail -gt 0) { exit 1 }
