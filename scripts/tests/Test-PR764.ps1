<#
.SYNOPSIS
    Smoke tests for #731 part B: the Trips mail check (forwarded booking
    emails become drafts) and its Forwarded emails routes (Check now, the
    mail log, Read again; #763 pulled into #764) as seen from outside.

.DESCRIPTION
    Read-only. Nothing is created, changed, sent or pushed, and no mail is
    read by this script (the server reads the mailbox on its own every 5
    minutes): its only POST is sent without a login and refused. After this
    branch is deployed to the target, checks:
      1. /api/stats/jobs without a login answers 401
      5. POST /api/trips/mail/check-now and GET /api/trips/mail/log without a
         login answer 401
    With -Token (an admin JWT), also:
      2. GET /api/stats/jobs has a "trips-mail" row with a known state, and:
         ok    -> its last run is under 20 minutes old
         off   -> reason mail-not-configured (no Mail.Read yet: RUNBOOK §16 step 3)
         fail / unknown -> printed with its reason, counted as a failure
      3. GET /api/trips answers 200, Cache-Control: no-store, with a `drafts` list;
         each booking read carries `review_flags` (a list, migration 014), from
         the drafts or else the first trip's bookings (counts only)
      4. GET /api/push/settings has tripMail (the Booking emails switch) as true/false
      6. GET /api/trips/mail/log answers 200, Cache-Control: no-store, with a
         `log` list (its rows counted by outcome)
    Check now and Read again run the real check, so they are tried from the
    Trips page (Forwarded emails), not here. It prints states, reasons and counts only, never titles or senders.

        .\scripts\tests\Test-PR764.ps1 -BaseUrl https://dev.andykeys.me:3001 -Insecure
        .\scripts\tests\Test-PR764.ps1 -BaseUrl https://dev.andykeys.me:3001 -Insecure -Token $token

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

# One request with curl.exe (GET unless -Method): returns @{ Status; Headers; Body }.
# -D writes the response headers to a temp file so the body stays clean JSON.
function Invoke-Curl([string]$Path, [switch]$Auth, [string]$Method = 'GET') {
    $headerFile = [System.IO.Path]::GetTempFileName()
    $bodyFile   = [System.IO.Path]::GetTempFileName()
    try {
        $curlArgs = $curlBase + @('-X', $Method, '-D', $headerFile, '-o', $bodyFile, '-w', '%{http_code}')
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

# ── 5. Check now and the mail log need a login
# Expected: 401 for both. A 404 means the backend running is older than this
# branch; a 200 from check-now would mean it ran without a login.
Write-Host "--- 5. Forwarded emails routes without a login ---"
$r = Invoke-Curl '/api/trips/mail/check-now' -Method 'POST'
if ($r.Status -eq 401) { Pass "POST /api/trips/mail/check-now -> 401" } else { Fail "POST /api/trips/mail/check-now -> $($r.Status) (expected 401)" }
$r = Invoke-Curl '/api/trips/mail/log'
if ($r.Status -eq 401) { Pass "GET /api/trips/mail/log -> 401" } else { Fail "GET /api/trips/mail/log -> $($r.Status) (expected 401)" }

if (-not $Token) {
    Write-Host "  Skipped 2-4 and 6: pass -Token for the logged-in checks" -ForegroundColor Yellow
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

        # Review flags (migration 014): every booking read has review_flags, a
        # list (empty when nothing to check). Only counts are printed.
        $read = @($data.drafts)
        if ($read.Count -eq 0 -and @($data.trips).Count -gt 0) {
            $t = Invoke-Curl "/api/trips/$(@($data.trips)[0].id)" -Auth
            if ($t.Status -eq 200) { $read = @(($t.Body | ConvertFrom-Json).bookings) }
        }
        if ($read.Count -eq 0) { Write-Host "  [SKIP] no bookings to read: review_flags not checked" -ForegroundColor Yellow }
        else {
            $withList = @($read | Where-Object { @($_.PSObject.Properties.Name) -contains 'review_flags' -and $_.review_flags -is [array] })
            $flagged = @($read | Where-Object { $_.review_flags -is [array] -and $_.review_flags.Count -gt 0 })
            if ($withList.Count -eq $read.Count) { Pass "review_flags on all $($read.Count) bookings read ($($flagged.Count) with something to check)" }
            else { Fail "review_flags missing or not a list on $($read.Count - $withList.Count) of $($read.Count) bookings" }
        }
    }

    # ── 4. The Booking emails switch
    # Expected: tripMail is true or false (on by default on prod, off on dev).
    Write-Host "--- 4. GET /api/push/settings ---"
    $r = Invoke-Curl '/api/push/settings' -Auth
    $s = if ($r.Status -eq 200) { $r.Body | ConvertFrom-Json } else { $null }
    if ($s -and $s.tripMail -is [bool]) { Pass "tripMail = $($s.tripMail)" } else { Fail "tripMail is missing or not true/false (HTTP $($r.Status))" }

    # ── 6. The Forwarded emails log, never cached
    # Expected: 200, Cache-Control: no-store, and a log list (may be empty).
    # Only outcomes are counted here: rows carry booking titles.
    Write-Host "--- 6. GET /api/trips/mail/log ---"
    $r = Invoke-Curl '/api/trips/mail/log' -Auth
    if ($r.Status -eq 200 -and $r.Headers -match '(?im)^cache-control:.*no-store') { Pass "GET /api/trips/mail/log -> 200, no-store" }
    else { Fail "GET /api/trips/mail/log -> $($r.Status) (expected 200 with Cache-Control: no-store)" }
    if ($r.Status -eq 200) {
        $data = $r.Body | ConvertFrom-Json
        if (@($data.PSObject.Properties.Name) -contains 'log') {
            $byOutcome = (@($data.log) | Group-Object outcome | ForEach-Object { "$($_.Name)=$($_.Count)" }) -join ' '
            Pass "$(@($data.log).Count) emails in the last $($data.lookback_days) days $byOutcome"
        } else { Fail "the answer has no log list" }
    }
}

Write-Host ""
Write-Host "Passed: $pass  Failed: $fail"
if ($fail -gt 0) { exit 1 }
