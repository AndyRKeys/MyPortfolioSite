<#
.SYNOPSIS
    Smoke tests for #768: trip bookings made of segments (multi-leg flights,
    multi-stop tours), Shift dates and booking_count on the mail log, as seen
    from outside.

.DESCRIPTION
    Without -Token, checks only that the new shift route needs a login (401).
    With -Token (an admin JWT), it creates an "E2E trip PR773" in 2098 (far
    from now, so no reminder can fire) and, through the API:
      2. creates a flight booking with two segments (201, two segments in order)
      3. replaces its segments: adds a third, then removes one and reorders
         (the kept ids keep their values; positions follow the list)
      4. sends a segment that ends before it starts (400, the field named)
      5. shifts the booking by +2 days (every segment's date moves, times kept)
      6. reads the trip back (the booking with its segments)
      7. reads the Forwarded emails log (each row has booking_count)
    The trip and its booking are deleted at the end, even after a failure.
    It prints ids, counts and dates of its own made-up booking only.

        .\scripts\tests\Test-PR773.ps1 -BaseUrl https://dev.andykeys.me:3001 -Insecure
        .\scripts\tests\Test-PR773.ps1 -BaseUrl https://dev.andykeys.me:3001 -Insecure -Token $token

.PARAMETER BaseUrl
    Base URL of the site (no trailing slash).

.PARAMETER Insecure
    Skip TLS certificate validation (self-signed dev certs).

.PARAMETER Token
    Optional admin JWT (localStorage adminToken in a logged-in admin tab).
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

# One request with curl.exe: returns @{ Status; Body; Json }. A body is sent
# from a temp file so PowerShell quoting can't change the JSON.
function Invoke-Api([string]$Path, [string]$Method = 'GET', $Body = $null, [switch]$NoAuth) {
    $bodyFile = [System.IO.Path]::GetTempFileName()
    $sendFile = $null
    try {
        $curlArgs = $curlBase + @('-X', $Method, '-o', $bodyFile, '-w', '%{http_code}')
        if (-not $NoAuth) { $curlArgs += @('-H', "Authorization: Bearer $Token") }
        if ($null -ne $Body) {
            $sendFile = [System.IO.Path]::GetTempFileName()
            [System.IO.File]::WriteAllText($sendFile, ($Body | ConvertTo-Json -Depth 10 -Compress))
            $curlArgs += @('-H', 'Content-Type: application/json', '--data-binary', "@$sendFile")
        }
        $curlArgs += "$BaseUrl$Path"
        $status = & curl.exe @curlArgs
        $raw = Get-Content -Raw $bodyFile
        $json = $null
        if ($raw) { try { $json = $raw | ConvertFrom-Json } catch { $json = $null } }
        return @{ Status = [int]$status; Body = $raw; Json = $json }
    } finally {
        Remove-Item $bodyFile -ErrorAction SilentlyContinue
        if ($sendFile) { Remove-Item $sendFile -ErrorAction SilentlyContinue }
    }
}

function Leg($date, $time, $from, $to, $number) {
    return @{
        kind = 'flight'; start_date = $date; start_time = $time; start_tz = 'Europe/London'
        end_date = $date; end_time = '23:00'; end_tz = 'Europe/London'
        start_place = @{ name = "$from airport" }; end_place = @{ name = "$to airport" }
        details = @{ flight_number = $number; departure_airport = $from; arrival_airport = $to }
    }
}

Write-Host ""
Write-Host "=== #768: trip bookings with segments ===" -ForegroundColor Magenta
Write-Host "  Target: $BaseUrl"
Write-Host ""

# ── 1. Shift dates needs a login
# Expected: 401. A 404 means the backend running is older than this branch.
Write-Host "--- 1. POST /api/trips/bookings/<id>/shift without a login ---"
$r = Invoke-Api '/api/trips/bookings/00000000-0000-4000-8000-000000000000/shift' -Method 'POST' -Body @{ days = 1 } -NoAuth
if ($r.Status -eq 401) { Pass "shift without a login -> 401" } else { Fail "shift without a login -> $($r.Status) (expected 401)" }

if (-not $Token) {
    Write-Host "  Skipped 2-7: pass -Token for the logged-in checks" -ForegroundColor Yellow
} else {
    $tripId = $null
    try {
        $r = Invoke-Api '/api/trips' -Method 'POST' -Body @{ name = 'E2E trip PR773'; start_date = '2098-03-01'; end_date = '2098-03-12' }
        if ($r.Status -ne 201) { throw "POST /api/trips -> $($r.Status) (expected 201; 401 = token expired)" }
        $tripId = $r.Json.id

        # ── 2. A booking with two segments
        # Expected: 201, two segments in the order sent, each with its own id.
        Write-Host "--- 2. Create a two-segment flight ---"
        $leg1 = Leg '2098-03-02' '09:40' 'LHR' 'LIS' 'PR7731'
        $leg2 = Leg '2098-03-09' '18:05' 'LIS' 'LHR' 'PR7732'
        $r = Invoke-Api "/api/trips/$tripId/bookings" -Method 'POST' -Body @{
            type = 'flight'; title = 'E2E return flight'; reference = 'PR773'
            segments = @($leg1, $leg2)
        }
        if ($r.Status -ne 201) { throw "POST bookings -> $($r.Status): $($r.Body)" }
        $booking = $r.Json
        $segs = @($booking.segments)
        if ($segs.Count -eq 2 -and $segs[0].start_date -eq '2098-03-02' -and $segs[1].start_date -eq '2098-03-09') {
            Pass "booking $($booking.id): 2 segments in order"
        } else { Fail "expected 2 segments (03-02, 03-09), got $($segs.Count): $(($segs | ForEach-Object { $_.start_date }) -join ', ')" }
        $first = $segs[0].id; $second = $segs[1].id
        # An update sends each kept segment in full, with its id
        $keep1 = $leg1.Clone(); $keep1.id = $first
        $keep2 = $leg2.Clone(); $keep2.id = $second

        # ── 3. Replace the segments: add one, then remove one and reorder
        # Expected: 3 segments after the add; then 2, in the new order, the kept
        # ids unchanged (an item with an id updates that stored segment).
        Write-Host "--- 3. Add, remove and reorder segments ---"
        $train = @{ kind = 'transport'; start_date = '2098-03-05'; start_tz = 'Europe/Lisbon'; start_place = @{ name = 'Lisbon station' } }
        $r = Invoke-Api "/api/trips/bookings/$($booking.id)" -Method 'PATCH' -Body @{ segments = @($keep1, $train, $keep2) }
        $segs = @($r.Json.segments)
        if ($r.Status -eq 200 -and $segs.Count -eq 3 -and $segs[1].kind -eq 'transport' -and $null -eq $segs[1].start_time) {
            Pass "added a date-only train: 3 segments, the train second with no time"
        } else { Fail "add -> $($r.Status), $($segs.Count) segments: $($r.Body)" }
        $trainId = $segs[1].id
        $r = Invoke-Api "/api/trips/bookings/$($booking.id)" -Method 'PATCH' -Body @{ segments = @($keep2, $keep1) }
        $segs = @($r.Json.segments)
        if ($r.Status -eq 200 -and $segs.Count -eq 2 -and $segs[0].id -eq $second -and $segs[1].id -eq $first -and $segs[0].start_time -eq '18:05' -and -not ($segs.id -contains $trainId)) {
            Pass "removed the train and reordered: ids and times kept"
        } else { Fail "remove/reorder -> $($r.Status): $($r.Body)" }
        # Put them back in time order for the shift check
        $null = Invoke-Api "/api/trips/bookings/$($booking.id)" -Method 'PATCH' -Body @{ segments = @($keep1, $keep2) }

        # ── 4. A segment that ends before it starts
        # Expected: 400 naming the segment; nothing saved.
        Write-Host "--- 4. End before start is refused ---"
        $bad = Leg '2098-03-04' '12:00' 'LIS' 'OPO' 'PR7733'
        $bad.end_date = '2098-03-03'
        $r = Invoke-Api "/api/trips/bookings/$($booking.id)" -Method 'PATCH' -Body @{ segments = @($keep1, $keep2, $bad) }
        if ($r.Status -eq 400) { Pass "end before start -> 400 ($($r.Json.error))" } else { Fail "end before start -> $($r.Status) (expected 400)" }

        # ── 5. Shift dates
        # Expected: 200; both segments move +2 days, times unchanged.
        Write-Host "--- 5. Shift the booking by +2 days ---"
        $r = Invoke-Api "/api/trips/bookings/$($booking.id)/shift" -Method 'POST' -Body @{ days = 2 }
        $segs = @($r.Json.segments)
        if ($r.Status -eq 200 -and $segs.Count -eq 2 -and $segs[0].start_date -eq '2098-03-04' -and $segs[1].start_date -eq '2098-03-11' -and $segs[0].start_time -eq '09:40') {
            Pass "shifted: 2098-03-04 and 2098-03-11, times kept"
        } else { Fail "shift -> $($r.Status): $(($segs | ForEach-Object { "$($_.start_date) $($_.start_time)" }) -join ', ')" }

        # ── 6. Read the trip back
        # Expected: 200, the booking listed with its 2 segments.
        Write-Host "--- 6. GET /api/trips/<id> ---"
        $r = Invoke-Api "/api/trips/$tripId"
        $listed = @($r.Json.bookings | Where-Object { $_.id -eq $booking.id })
        if ($r.Status -eq 200 -and $listed.Count -eq 1 -and @($listed[0].segments).Count -eq 2) { Pass "trip read back: booking with 2 segments" }
        else { Fail "trip read -> $($r.Status): booking found $($listed.Count) time(s)" }

        # ── 7. booking_count on the Forwarded emails log
        # Expected: 200; every row carries booking_count (null for rows read before #768).
        Write-Host "--- 7. GET /api/trips/mail/log ---"
        $r = Invoke-Api '/api/trips/mail/log'
        if ($r.Status -ne 200) { Fail "mail log -> $($r.Status) (expected 200)" }
        else {
            $rows = @($r.Json.log)
            $missing = @($rows | Where-Object { -not ($_.PSObject.Properties.Name -contains 'booking_count') })
            if ($missing.Count -eq 0) { Pass "mail log: $($rows.Count) row(s), all with booking_count" }
            else { Fail "$($missing.Count) of $($rows.Count) rows have no booking_count" }
        }
    } catch {
        Fail "$_"
    } finally {
        if ($tripId) {
            $r = Invoke-Api "/api/trips/$tripId" -Method 'DELETE'
            if ($r.Status -in 200, 204) { Pass "cleaned up: E2E trip PR773 deleted" } else { Fail "cleanup DELETE trip -> $($r.Status): delete 'E2E trip PR773' by hand" }
        }
    }
}

Write-Host ""
Write-Host "=== Results: $pass passed, $fail failed ===" -ForegroundColor $(if ($fail -eq 0) { 'Green' } else { 'Red' })
if ($fail -gt 0) { exit 1 }
