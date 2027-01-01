<#
.SYNOPSIS
    Smoke tests for #760 PR 1: the trips mail check reads PDF attachments
    (text PDFs, travel blocks, OCR for scans), as seen from outside.

.DESCRIPTION
    The PDF reading happens inside the mail check, so from outside this checks
    that the check still runs and the Forwarded emails list still loads:
      1. Check now and the log need a login (401 without a token)
    With -Token (an admin JWT):
      2. Check now runs (200 with result and counts, or 409 if a run is going)
      3. The Forwarded emails log loads (200, a list; every row has an outcome)
    It prints status codes and counts only: never a subject, sender, title or
    anything else from an email. The PDF reader, OCR and the model window are
    checked on the server (see the PR's test plan): the image's Tesseract, the
    container's TRIPS_OLLAMA_CTX and the `[trips/mail] pdf —` log line.

        .\scripts\tests\Test-PR777.ps1 -BaseUrl https://dev.andykeys.me:3001 -Insecure
        .\scripts\tests\Test-PR777.ps1 -BaseUrl https://dev.andykeys.me:3001 -Insecure -Token $token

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

# Check now can take a while when a scanned PDF is read (OCR): allow 3 minutes
$curlBase = @('-s', '--max-time', '180')
if ($Insecure) { $curlBase += '-k' }

# One request with curl.exe: returns @{ Status; Json }
function Invoke-Api([string]$Path, [string]$Method = 'GET', [switch]$NoAuth) {
    $bodyFile = [System.IO.Path]::GetTempFileName()
    try {
        $curlArgs = $curlBase + @('-X', $Method, '-o', $bodyFile, '-w', '%{http_code}')
        if (-not $NoAuth) { $curlArgs += @('-H', "Authorization: Bearer $Token") }
        $curlArgs += "$BaseUrl$Path"
        $status = & curl.exe @curlArgs
        $raw = Get-Content -Raw $bodyFile
        $json = $null
        if ($raw) { try { $json = $raw | ConvertFrom-Json } catch { $json = $null } }
        return @{ Status = [int]$status; Json = $json }
    } finally {
        Remove-Item $bodyFile -ErrorAction SilentlyContinue
    }
}

Write-Host "`n[1] Login required" -ForegroundColor Cyan
$r = Invoke-Api '/api/trips/mail/check-now' 'POST' -NoAuth
if ($r.Status -eq 401) { Pass "Check now without a token -> 401" } else { Fail "Check now without a token -> $($r.Status) (expected 401)" }
$r = Invoke-Api '/api/trips/mail/log' -NoAuth
if ($r.Status -eq 401) { Pass "Log without a token -> 401" } else { Fail "Log without a token -> $($r.Status) (expected 401)" }

if ($Token) {
    Write-Host "`n[2] Check now" -ForegroundColor Cyan
    $r = Invoke-Api '/api/trips/mail/check-now' 'POST'
    if ($r.Status -eq 200 -and $r.Json.result) {
        Pass "Check now -> 200 result=$($r.Json.result) checked=$($r.Json.checked) imported=$($r.Json.imported) unreadable=$($r.Json.unreadable) duplicate=$($r.Json.duplicate)"
    } elseif ($r.Status -eq 409) {
        Pass "Check now -> 409 (a run is already going; try again in a minute)"
    } elseif ($r.Status -eq 504) {
        Fail "Check now -> 504 (nginx gave up; the check may still finish: see the backend log, #769)"
    } else {
        Fail "Check now -> $($r.Status) (expected 200 or 409)"
    }

    Write-Host "`n[3] Forwarded emails log" -ForegroundColor Cyan
    $r = Invoke-Api '/api/trips/mail/log'
    if ($r.Status -eq 200 -and $null -ne $r.Json.log) {
        $rows = @($r.Json.log)
        $noOutcome = @($rows | Where-Object { -not $_.outcome }).Count
        if ($noOutcome -eq 0) { Pass "Log -> 200 rows=$($rows.Count), every row has an outcome" }
        else { Fail "Log -> 200 but $noOutcome of $($rows.Count) rows have no outcome" }
    } else {
        Fail "Log -> $($r.Status) (expected 200 with a log list)"
    }
} else {
    Write-Host "`n(No -Token: skipped the logged-in checks)" -ForegroundColor Yellow
}

Write-Host "`nPassed: $pass  Failed: $fail"
if ($fail -gt 0) { exit 1 }
