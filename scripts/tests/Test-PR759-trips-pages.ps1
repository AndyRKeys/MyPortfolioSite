<#
.SYNOPSIS
    Smoke tests for #759: the refreshed Trips pages, as seen from outside.

.DESCRIPTION
    The new layouts are drawn in the browser (the admin E2E's I20 (q) and the
    admin CSP spec's Interaction 4 cover them on the deploy); from outside this
    checks the data and pages under them:
      1. Logged out, the trips API answers 401
    With -Token (an admin JWT):
      2. GET /api/trips is 200 and each trip has type_counts (all seven
         booking types) and a next_segment key (null when nothing is left);
         no trip in the list carries a reference, notes or an address (the
         drafts beside them still do: they are checked on the page)
      3. A throwaway trip "E2E trip smoke 759" in 2099 with a transport
         booking: its seat and coach save, a PATCH of the segment changes
         them, and GET /api/trips/:id reads the same back; in the list it
         counts as one transport booking with that segment as next_segment.
         The trip is deleted at the end (its name starts "E2E trip ", so the
         admin E2E's clean-up also removes it if this run dies first)
    Without a login:
      4. /admin/trips.html and /admin/trip.html answer 200 with the
         Content-Security-Policy header, and load their entry scripts

    It prints status codes, counts and the made-up test values only: never a
    trip name, title, reference or place from the owner's own trips.

        .\scripts\tests\Test-PR759-trips-pages.ps1 -BaseUrl https://dev.andykeys.me:3001 -Insecure
        .\scripts\tests\Test-PR759-trips-pages.ps1 -BaseUrl https://dev.andykeys.me:3001 -Insecure -Token $token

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

# curl.exe on Windows; plain curl when run from pwsh on the server
$curlExe = if (Get-Command curl.exe -ErrorAction SilentlyContinue) { 'curl.exe' } else { 'curl' }
$curlBase = @('-s', '--max-time', '60')
if ($Insecure) { $curlBase += '-k' }

# One request: returns @{ Status; Headers; Raw; Json }
function Invoke-Req([string]$Path, [string]$Method = 'GET', [switch]$NoAuth, [string]$Body = $null) {
    $bodyFile = [System.IO.Path]::GetTempFileName()
    $headFile = [System.IO.Path]::GetTempFileName()
    $sendFile = $null
    try {
        $curlArgs = $curlBase + @('-X', $Method, '-o', $bodyFile, '-D', $headFile, '-w', '%{http_code}')
        if (-not $NoAuth) { $curlArgs += @('-H', "Authorization: Bearer $Token") }
        if ($null -ne $Body -and $Body -ne '') {
            $sendFile = [System.IO.Path]::GetTempFileName()
            Set-Content -Path $sendFile -Value $Body -NoNewline
            $curlArgs += @('-H', 'Content-Type: application/json', '--data-binary', "@$sendFile")
        }
        $curlArgs += "$BaseUrl$Path"
        $status = & $curlExe @curlArgs
        $raw = Get-Content -Raw $bodyFile
        $headers = Get-Content -Raw $headFile
        $json = $null
        if ($raw) { try { $json = $raw | ConvertFrom-Json } catch { $json = $null } }
        return @{ Status = [int]$status; Headers = "$headers"; Raw = "$raw"; Json = $json }
    } finally {
        Remove-Item $bodyFile, $headFile -ErrorAction SilentlyContinue
        if ($sendFile) { Remove-Item $sendFile -ErrorAction SilentlyContinue }
    }
}

function ConvertTo-CompactJson($value) { return ($value | ConvertConvertTo-CompactJson -Depth 10 -Compress) }

$bookingTypes = @('flight', 'transport', 'stay', 'car', 'activity', 'tour', 'other')
$someUuid = '00000000-0000-4000-8000-000000000759'

Write-Host "`n[1] Login required" -ForegroundColor Cyan
$checks = @(
    @{ Name = 'GET /api/trips';           Path = '/api/trips';                      Method = 'GET';   Body = $null },
    @{ Name = 'PATCH a booking';          Path = "/api/trips/bookings/$someUuid";   Method = 'PATCH'; Body = '{"title":"x"}' }
)
foreach ($c in $checks) {
    $r = Invoke-Req $c.Path $c.Method -NoAuth -Body $c.Body
    if ($r.Status -eq 401) { Pass "$($c.Name) without a token -> 401" } else { Fail "$($c.Name) without a token -> $($r.Status) (expected 401)" }
}

if ($Token) {
    Write-Host "`n[2] The trips list's new fields" -ForegroundColor Cyan
    $r = Invoke-Req '/api/trips'
    if ($r.Status -eq 200 -and $null -ne $r.Json.trips) {
        $trips = @($r.Json.trips)
        Pass "GET /api/trips -> 200 trips=$($trips.Count)"
        $badCounts = @($trips | Where-Object {
            $names = @($_.type_counts.PSObject.Properties.Name)
            ($names.Count -ne 7) -or @($bookingTypes | Where-Object { $names -notcontains $_ }).Count -gt 0
        })
        if ($badCounts.Count -eq 0) { Pass "Every trip has type_counts with the seven booking types" } else { Fail "$($badCounts.Count) trip(s) without the seven type_counts keys" }
        $noNext = @($trips | Where-Object { $_.PSObject.Properties.Name -notcontains 'next_segment' })
        if ($noNext.Count -eq 0) { Pass "Every trip has a next_segment key (with one: $(@($trips | Where-Object { $null -ne $_.next_segment }).Count))" } else { Fail "$($noNext.Count) trip(s) without a next_segment key" }
        $tripsJson = ConvertTo-CompactJson $r.Json.trips
        if ($tripsJson -notmatch '"(reference|notes|start_address|end_address|address)"\s*:') { Pass "No trip in the list carries a reference, notes or an address" } else { Fail "The trips list carries a reference, notes or an address key" }
    } else {
        Fail "GET /api/trips -> $($r.Status) (expected 200 with a trips list)"
    }

    Write-Host "`n[3] A transport booking's seat and coach (throwaway trip)" -ForegroundColor Cyan
    $tripId = $null
    try {
        $r = Invoke-Req '/api/trips' 'POST' -Body (ConvertTo-CompactJson @{ name = 'E2E trip smoke 759'; start_date = '2099-07-01'; end_date = '2099-07-03' })
        if ($r.Status -ne 201) { throw "creating the throwaway trip -> $($r.Status) (expected 201)" }
        $tripId = $r.Json.id
        Pass "Throwaway trip created -> 201"

        $booking = @{
            type = 'transport'; title = 'E2E smoke coach'
            segments = @(@{
                kind = 'transport'; start_date = '2099-07-02'; start_time = '09:00'; start_tz = 'Europe/London'
                end_date = '2099-07-02'; end_time = '11:00'; end_tz = 'Europe/London'
                details = @{ seat = '12A'; coach = '7' }
            })
        }
        $r = Invoke-Req "/api/trips/$tripId/bookings" 'POST' -Body (ConvertTo-CompactJson $booking)
        $seg = if ($r.Json) { @($r.Json.segments)[0] } else { $null }
        if ($r.Status -eq 201 -and $seg.details.seat -eq '12A' -and $seg.details.coach -eq '7') { Pass "POST transport booking -> 201 with seat 12A, coach 7" } else { Fail "POST transport booking -> $($r.Status) seat=$($seg.details.seat) coach=$($seg.details.coach) (expected 201, 12A, 7)" }
        if (-not $seg) { throw "no booking to change" }
        $bookingId = $r.Json.id

        $change = @{
            segments = @(@{
                id = $seg.id; kind = 'transport'; start_date = '2099-07-02'; start_time = '09:00'; start_tz = 'Europe/London'
                end_date = '2099-07-02'; end_time = '11:00'; end_tz = 'Europe/London'
                details = @{ seat = '14B'; coach = '9' }
            })
        }
        $r = Invoke-Req "/api/trips/bookings/$bookingId" 'PATCH' -Body (ConvertTo-CompactJson $change)
        if ($r.Status -eq 200) { Pass "PATCH the segment's seat and coach -> 200" } else { Fail "PATCH the segment's seat and coach -> $($r.Status) (expected 200)" }

        $r = Invoke-Req "/api/trips/$tripId"
        $back = if ($r.Json) { @(@($r.Json.bookings | Where-Object { $_.id -eq $bookingId })[0].segments)[0] } else { $null }
        if ($r.Status -eq 200 -and $back.details.seat -eq '14B' -and $back.details.coach -eq '9') { Pass "GET the trip reads back seat 14B, coach 9" } else { Fail "GET the trip -> $($r.Status) seat=$($back.details.seat) coach=$($back.details.coach) (expected 200, 14B, 9)" }

        $r = Invoke-Req '/api/trips'
        $mine = if ($r.Json) { @($r.Json.trips | Where-Object { $_.id -eq $tripId })[0] } else { $null }
        if ($mine -and $mine.type_counts.transport -eq 1 -and $mine.booking_count -eq 1) { Pass "In the list: type_counts.transport=1, booking_count=1" } else { Fail "In the list: transport=$($mine.type_counts.transport) booking_count=$($mine.booking_count) (expected 1 and 1)" }
        $next = $mine.next_segment
        if ($next -and $next.booking_id -eq $bookingId -and $next.kind -eq 'transport' -and $next.start_date -eq '2099-07-02' -and $next.start_time -eq '09:00' -and $next.start_utc) {
            Pass "Its next_segment is the transport segment, 2099-07-02 09:00, with start_utc"
        } else {
            Fail "Its next_segment is not the transport segment (kind=$($next.kind) start=$($next.start_date) $($next.start_time))"
        }
    } catch {
        Fail "Throwaway trip checks stopped: $($_.Exception.Message)"
    } finally {
        if ($tripId) {
            $r = Invoke-Req "/api/trips/$tripId" 'DELETE'
            if ($r.Status -lt 300) { Pass "Throwaway trip deleted -> $($r.Status)" } else { Fail "Throwaway trip delete -> $($r.Status) (the admin E2E clean-up removes it)" }
        }
    }
} else {
    Write-Host "`n(No -Token: skipped the logged-in checks)" -ForegroundColor Yellow
}

Write-Host "`n[4] Pages and their CSP" -ForegroundColor Cyan
$pages = @(
    @{ Path = '/admin/trips.html'; Script = 'admin-trips-page\.js' },
    @{ Path = '/admin/trip.html';  Script = 'admin-trip-page\.js' }
)
foreach ($p in $pages) {
    $r = Invoke-Req $p.Path -NoAuth
    $hasCsp = $r.Headers -match '(?im)^Content-Security-Policy:'
    if ($r.Status -eq 200 -and $hasCsp -and $r.Raw -match $p.Script) { Pass "$($p.Path) -> 200 with Content-Security-Policy, loads its entry script" } else { Fail "$($p.Path) -> $($r.Status) csp=$hasCsp (expected 200 with Content-Security-Policy and its entry script)" }
}
foreach ($module in @('plan.js', 'next-card.js', 'glance.js')) {
    $r = Invoke-Req "/resources/js/admin/trips/$module" -NoAuth
    if ($r.Status -eq 200) { Pass "trips/$module -> 200" } else { Fail "trips/$module -> $($r.Status) (expected 200)" }
}

Write-Host "`nPassed: $pass  Failed: $fail"
if ($fail -gt 0) { exit 1 }
