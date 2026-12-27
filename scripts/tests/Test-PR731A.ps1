<#
.SYNOPSIS
    Smoke tests for #731 part A: the Trips admin pages, /api/trips and the
    trip push settings.

.DESCRIPTION
    Read-only: GETs plus one unauthenticated POST that must be 401. No trip,
    booking or setting is created or changed, so nothing can be pushed. After this branch is deployed to the
    target, checks:
      1. /api/trips without a login answers 401 (list, one trip, a write)
      2. /admin/trips.html and /admin/trip.html answer 200 with the site's CSP
    With -Token (an admin JWT), also:
      3. GET /api/trips answers 200, Cache-Control: no-store, with `trips`
         and `drafts` lists
      4. GET /api/trips/not-a-uuid answers 400 (ids are checked)
      5. GET /api/push/settings has every trip setting: the five switches as
         booleans and the four lead times as numbers in range
    It prints counts only, never trip names.

        .\scripts\tests\Test-PR731A.ps1 -BaseUrl https://dev.andykeys.me:3001 -Insecure
        .\scripts\tests\Test-PR731A.ps1 -BaseUrl https://dev.andykeys.me:3001 -Insecure -Token $token

    The reminders themselves need a phone: see "Testing on dev" in
    docs/RUNBOOK.md §16.

.PARAMETER BaseUrl
    Base URL of the site (no trailing slash).

.PARAMETER Insecure
    Skip TLS certificate validation (self-signed dev certs).

.PARAMETER Token
    Optional admin JWT (localStorage adminToken in a logged-in admin tab).
    Without it, only the logged-out checks run.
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

$curlBase = @('-s', '--max-time', '30')
if ($Insecure) { $curlBase += '-k' }

# One request with curl.exe: returns @{ Status; Headers; Body }. -D writes the
# response headers to a temp file so the body stays clean JSON.
function Invoke-Curl([string]$Path, [string]$Method = 'GET', [switch]$Auth) {
    $headerFile = [System.IO.Path]::GetTempFileName()
    $bodyFile   = [System.IO.Path]::GetTempFileName()
    try {
        $curlArgs = $curlBase + @('-X', $Method, '-D', $headerFile, '-o', $bodyFile, '-w', '%{http_code}')
        if ($Auth) { $curlArgs += @('-H', "Authorization: Bearer $Token") }
        if ($Method -ne 'GET') { $curlArgs += @('-H', 'Content-Type: application/json', '--data', '{}') }
        $curlArgs += "$BaseUrl$Path"
        $status = & curl.exe @curlArgs
        return @{
            Status  = [int]$status
            Headers = (Get-Content -Raw $headerFile)
            Body    = (Get-Content -Raw $bodyFile)
        }
    } finally {
        Remove-Item $headerFile, $bodyFile -ErrorAction SilentlyContinue
    }
}

Write-Host ""
Write-Host "=== #731 part A: Trips pages, API and push settings ===" -ForegroundColor Magenta
Write-Host "  Target: $BaseUrl"
Write-Host ""

# ── 1. The API needs a login
# Expected: 401 for each. Trip data is admin only; a 200 here would leak it.
Write-Host "--- 1. /api/trips without a login ---"
$r = Invoke-Curl '/api/trips'
if ($r.Status -eq 401) { Pass "GET /api/trips -> 401" } else { Fail "GET /api/trips -> $($r.Status) (expected 401)" }
$r = Invoke-Curl '/api/trips/00000000-0000-4000-8000-000000000000'
if ($r.Status -eq 401) { Pass "GET /api/trips/<id> -> 401" } else { Fail "GET /api/trips/<id> -> $($r.Status) (expected 401)" }
# A write with an empty body: the login is checked before anything is read or saved
$r = Invoke-Curl '/api/trips' -Method 'POST'
if ($r.Status -eq 401) { Pass "POST /api/trips -> 401" } else { Fail "POST /api/trips -> $($r.Status) (expected 401)" }

# ── 2. The admin pages are served, with the CSP
# Expected: 200 and a Content-Security-Policy header. A 404 means admin/trips.html
# or admin/trip.html is missing from the deployed checkout.
Write-Host "--- 2. Admin pages ---"
foreach ($p in '/admin/trips.html', '/admin/trip.html') {
    $r = Invoke-Curl $p
    if ($r.Status -eq 200) { Pass "$p -> 200" } else { Fail "$p -> $($r.Status) (expected 200)" }
    if ($r.Headers -match "(?im)^content-security-policy:.*script-src 'self'") { Pass "$p has the CSP header" } else { Fail "$p has no CSP header with script-src 'self'" }
}

if (-not $Token) {
    Write-Host "  Skipped 3-5: pass -Token for the logged-in checks" -ForegroundColor Yellow
} else {
    # ── 3. The list, never cached
    # Expected: 200, Cache-Control: no-store, and both lists present (either may be empty).
    Write-Host "--- 3. GET /api/trips with a login ---"
    $r = Invoke-Curl '/api/trips' -Auth
    if ($r.Status -eq 200) { Pass "GET /api/trips -> 200" } else { Fail "GET /api/trips -> $($r.Status) (expected 200; 401 = token expired)" }
    if ($r.Headers -match '(?im)^cache-control:.*no-store') { Pass "Cache-Control: no-store" } else { Fail "Cache-Control is not no-store" }
    if ($r.Status -eq 200) {
        $data = $r.Body | ConvertFrom-Json
        $names = @($data.PSObject.Properties.Name)
        if ($names -contains 'trips' -and $names -contains 'drafts') { Pass "$(@($data.trips).Count) trips, $(@($data.drafts).Count) unfiled drafts" }
        else { Fail "the answer has no trips/drafts lists: $($names -join ', ')" }
    }

    # ── 4. Ids are checked
    # Expected: 400 "Invalid id" (not a 500 from the database).
    Write-Host "--- 4. A bad id ---"
    $r = Invoke-Curl '/api/trips/not-a-uuid' -Auth
    if ($r.Status -eq 400) { Pass "GET /api/trips/not-a-uuid -> 400" } else { Fail "GET /api/trips/not-a-uuid -> $($r.Status) (expected 400)" }

    # ── 5. The trip push settings
    # Expected: the five switches are booleans; the lead times are whole numbers,
    # minutes 5-10080 and days 1-30. Defaults: flight 180, other 60, check-in 1440, days 3.
    Write-Host "--- 5. GET /api/push/settings ---"
    $r = Invoke-Curl '/api/push/settings' -Auth
    if ($r.Status -ne 200) {
        Fail "GET /api/push/settings -> $($r.Status) (expected 200)"
    } else {
        $s = $r.Body | ConvertFrom-Json
        foreach ($k in 'tripBookings', 'tripCheckin', 'tripUpcoming', 'tripMail', 'tripSummary') {
            if ($s.$k -is [bool]) { Pass "$k = $($s.$k)" } else { Fail "$k is missing or not true/false" }
        }
        foreach ($k in 'tripFlightLeadMin', 'tripOtherLeadMin', 'tripCheckinLeadMin') {
            $v = $s.$k
            if ($v -is [long] -or $v -is [int]) {
                if ($v -ge 5 -and $v -le 10080) { Pass "$k = $v minutes" } else { Fail "$k = $v (expected 5-10080)" }
            } else { Fail "$k is missing or not a whole number" }
        }
        $v = $s.tripUpcomingDays
        if (($v -is [long] -or $v -is [int]) -and $v -ge 1 -and $v -le 30) { Pass "tripUpcomingDays = $v days" } else { Fail "tripUpcomingDays = $v (expected 1-30)" }
    }
}

Write-Host ""
Write-Host "Passed: $pass  Failed: $fail"
if ($fail -gt 0) { exit 1 }
