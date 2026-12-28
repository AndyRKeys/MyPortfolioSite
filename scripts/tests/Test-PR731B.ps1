<#
.SYNOPSIS
    Smoke tests for #731 part B: the Trips mail check (forwarded booking
    emails become drafts) as seen from outside.

.DESCRIPTION
    Read-only: GETs only. Nothing is created, changed, sent or pushed, and no
    mail is read by this script (the server reads the mailbox on its own every
    5 minutes). After this branch is deployed to the target, checks:
      1. /api/stats/jobs without a login answers 401
    With -Token (an admin JWT), also:
      2. GET /api/stats/jobs has a "trips-mail" row with a known state, and:
         ok    -> its last run is under 20 minutes old
         off   -> reason mail-not-configured (no Mail.Read yet: RUNBOOK §16 step 3)
         fail / unknown -> printed with its reason, counted as a failure
      3. GET /api/trips answers 200, Cache-Control: no-store, with a `drafts` list
      4. GET /api/push/settings has tripMail (the Booking emails switch) as true/false
    It prints states, reasons and counts only, never titles or senders.

        .\scripts\tests\Test-PR731B.ps1 -BaseUrl https://dev.andykeys.me:3001 -Insecure
        .\scripts\tests\Test-PR731B.ps1 -BaseUrl https://dev.andykeys.me:3001 -Insecure -Token $token

    Forwarding a real booking email, and a rejected sender, need the mailbox:
    see "Mail check" in docs/RUNBOOK.md §16.

.PARAMETER BaseUrl
    Base URL of the site (no trailing slash).

.PARAMETER Insecure
    Skip TLS certificate validation (self-signed dev certs).

.PARAMETER Token
    Optional admin JWT (localStorage adminToken in a logged-in admin tab).
    Without it, only the logged-out check runs.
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

# One GET with curl.exe: returns @{ Status; Headers; Body }. -D writes the
# response headers to a temp file so the body stays clean JSON.
function Invoke-Curl([string]$Path, [switch]$Auth) {
    $headerFile = [System.IO.Path]::GetTempFileName()
    $bodyFile   = [System.IO.Path]::GetTempFileName()
    try {
        $curlArgs = $curlBase + @('-D', $headerFile, '-o', $bodyFile, '-w', '%{http_code}')
        if ($Auth) { $curlArgs += @('-H', "Authorization: Bearer $Token") }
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
Write-Host "=== #731 part B: the Trips mail check ===" -ForegroundColor Magenta
Write-Host "  Target: $BaseUrl"
Write-Host ""

# ── 1. Job status needs a login
# Expected: 401. The Stats rows are admin only.
Write-Host "--- 1. /api/stats/jobs without a login ---"
$r = Invoke-Curl '/api/stats/jobs'
if ($r.Status -eq 401) { Pass "GET /api/stats/jobs -> 401" } else { Fail "GET /api/stats/jobs -> $($r.Status) (expected 401)" }

if (-not $Token) {
    Write-Host "  Skipped 2-4: pass -Token for the logged-in checks" -ForegroundColor Yellow
} else {
    # ── 2. The Trips mail row on the Stats page
    # Expected: present; ok with a run in the last 20 minutes, or off with
    # mail-not-configured until the token has Mail.Read. A missing row means
    # the backend running is older than this branch.
    Write-Host "--- 2. The Trips mail row ---"
    $r = Invoke-Curl '/api/stats/jobs' -Auth
    if ($r.Status -ne 200) {
        Fail "GET /api/stats/jobs -> $($r.Status) (expected 200; 401 = token expired)"
    } else {
        $row = @(($r.Body | ConvertFrom-Json).jobs | Where-Object { $_.id -eq 'trips-mail' })[0]
        if (-not $row) {
            Fail "no trips-mail row (is this branch deployed?)"
        } else {
            Pass "trips-mail row present: state=$($row.state) reason=$($row.reason)"
            $d = $row.details
            switch ($row.state) {
                'ok' {
                    $age = ((Get-Date).ToUniversalTime() - ([datetime]::Parse($row.lastRunAt)).ToUniversalTime()).TotalMinutes
                    if ($age -lt 20) { Pass ("last run {0:N0} min ago: checked={1} imported={2} rejected={3} unreadable={4} duplicate={5}" -f $age, $d.checked, $d.imported, $d.rejected, $d.unreadable, $d.duplicate) }
                    else { Fail ("last run {0:N0} min ago (expected under 20)" -f $age) }
                }
                'off' {
                    if ($row.reason -eq 'mail-not-configured') { Pass "off: not configured yet (re-run the token script, RUNBOOK §16 step 3)" }
                    else { Fail "off with reason $($row.reason) (expected mail-not-configured)" }
                }
                default { Fail "state=$($row.state) reason=$($row.reason): see [trips/mail] in the backend log (RUNBOOK §16)" }
            }
        }
    }

    # ── 3. Drafts are listed, never cached
    # Expected: 200, Cache-Control: no-store, and a drafts list (may be empty).
    Write-Host "--- 3. GET /api/trips ---"
    $r = Invoke-Curl '/api/trips' -Auth
    if ($r.Status -eq 200 -and $r.Headers -match '(?im)^cache-control:.*no-store') { Pass "GET /api/trips -> 200, no-store" }
    else { Fail "GET /api/trips -> $($r.Status) (expected 200 with Cache-Control: no-store)" }
    if ($r.Status -eq 200) {
        $data = $r.Body | ConvertFrom-Json
        if (@($data.PSObject.Properties.Name) -contains 'drafts') { Pass "$(@($data.drafts).Count) unfiled drafts" }
        else { Fail "the answer has no drafts list" }
    }

    # ── 4. The Booking emails switch
    # Expected: tripMail is true or false (on by default on prod, off on dev).
    Write-Host "--- 4. GET /api/push/settings ---"
    $r = Invoke-Curl '/api/push/settings' -Auth
    $s = if ($r.Status -eq 200) { $r.Body | ConvertFrom-Json } else { $null }
    if ($s -and $s.tripMail -is [bool]) { Pass "tripMail = $($s.tripMail)" } else { Fail "tripMail is missing or not true/false (HTTP $($r.Status))" }
}

Write-Host ""
Write-Host "Passed: $pass  Failed: $fail"
if ($fail -gt 0) { exit 1 }
