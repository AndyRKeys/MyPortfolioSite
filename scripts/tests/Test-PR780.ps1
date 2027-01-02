<#
.SYNOPSIS
    Smoke tests for #776 PR 2: focused passes in the trips mail reader, the
    Trips email reading settings and the longer nginx wait, as seen from outside.

.DESCRIPTION
    The focused passes run inside the mail check, so from outside this checks
    the routes and pages around them:
      1. The settings routes and Check now need a login (401 without a token)
    With -Token (an admin JWT):
      2. GET /api/trips/mail/settings is 200, no-store, with model, think,
         timeout_ms and ctx and a source ('saved' or 'env') for each
      3. A PUT with an out-of-range timeout_ms or ctx is refused (400)
      4. The Forwarded emails log still answers through nginx's trips mail
         block (200)
    Without a login:
      5. The Trips page loads format.js with the new waiting text, and the
         Settings page carries the Trips email reading card and its script

    It never changes the owner's saved settings: it sends no valid PUT and no
    DELETE (the only PUTs are out of range and refused before anything is
    saved), and it does not run Check now. It prints status codes and counts
    only: never a subject, sender, title, model name or anything from an email.
    The 900 s nginx wait can't be proved from outside quickly: check it on the
    server with the PR's test plan command (grep the nginx container's config
    for the /api/trips/mail/ block's proxy_read_timeout).

        .\scripts\tests\Test-PR780.ps1 -BaseUrl https://dev.andykeys.me:3001 -Insecure
        .\scripts\tests\Test-PR780.ps1 -BaseUrl https://dev.andykeys.me:3001 -Insecure -Token $token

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

Write-Host "`n[1] Login required" -ForegroundColor Cyan
$checks = @(
    @{ Name = 'GET settings';    Path = '/api/trips/mail/settings';  Method = 'GET';    Body = $null },
    @{ Name = 'PUT settings';    Path = '/api/trips/mail/settings';  Method = 'PUT';    Body = '{"timeout_ms":5000}' },
    @{ Name = 'DELETE settings'; Path = '/api/trips/mail/settings';  Method = 'DELETE'; Body = $null },
    @{ Name = 'Check now';       Path = '/api/trips/mail/check-now'; Method = 'POST';   Body = $null }
)
foreach ($c in $checks) {
    $r = Invoke-Req $c.Path $c.Method -NoAuth -Body $c.Body
    if ($r.Status -eq 401) { Pass "$($c.Name) without a token -> 401" } else { Fail "$($c.Name) without a token -> $($r.Status) (expected 401)" }
}

if ($Token) {
    Write-Host "`n[2] Trips email reading settings" -ForegroundColor Cyan
    $r = Invoke-Req '/api/trips/mail/settings'
    if ($r.Status -eq 200) { Pass "GET settings -> 200" } else { Fail "GET settings -> $($r.Status) (expected 200)" }
    if ($r.Headers -match '(?im)^Cache-Control:.*no-store') { Pass "GET settings is Cache-Control: no-store" } else { Fail "GET settings has no Cache-Control: no-store" }
    if ($r.Json) {
        $fields = @('model', 'think', 'timeout_ms', 'ctx')
        $missing = @($fields | Where-Object { $r.Json.PSObject.Properties.Name -notcontains $_ })
        if ($missing.Count -eq 0) { Pass "All four fields present" } else { Fail "Missing fields: $($missing -join ', ')" }
        $badSource = @($fields | Where-Object { $r.Json.source.$_ -notin @('saved', 'env') })
        if ($badSource.Count -eq 0) {
            $saved = @($fields | Where-Object { $r.Json.source.$_ -eq 'saved' }).Count
            Pass "Each field has a source (saved=$saved env=$(4 - $saved))"
        } else {
            Fail "Fields without a saved/env source: $($badSource -join ', ')"
        }
    } else {
        Fail "GET settings body is not JSON"
    }

    Write-Host "`n[3] Out-of-range values refused (nothing saved)" -ForegroundColor Cyan
    $r = Invoke-Req '/api/trips/mail/settings' 'PUT' -Body '{"timeout_ms":5000}'
    if ($r.Status -eq 400) { Pass "PUT timeout_ms=5000 -> 400" } else { Fail "PUT timeout_ms=5000 -> $($r.Status) (expected 400)" }
    $r = Invoke-Req '/api/trips/mail/settings' 'PUT' -Body '{"ctx":1000}'
    if ($r.Status -eq 400) { Pass "PUT ctx=1000 -> 400" } else { Fail "PUT ctx=1000 -> $($r.Status) (expected 400)" }

    Write-Host "`n[4] Trips mail routes through nginx" -ForegroundColor Cyan
    $r = Invoke-Req '/api/trips/mail/log'
    if ($r.Status -eq 200 -and $null -ne $r.Json.log) { Pass "Log -> 200 rows=$(@($r.Json.log).Count)" } else { Fail "Log -> $($r.Status) (expected 200 with a log list)" }
    Write-Host "  [NOTE] The 900 s wait can't be proved from outside quickly: run the PR's server command" -ForegroundColor Yellow
    Write-Host "         (grep the nginx container's /api/trips/mail/ block for proxy_read_timeout 900s)" -ForegroundColor Yellow
} else {
    Write-Host "`n(No -Token: skipped the logged-in checks)" -ForegroundColor Yellow
}

Write-Host "`n[5] Pages and scripts" -ForegroundColor Cyan
$r = Invoke-Req '/admin/trips.html' -NoAuth
if ($r.Status -eq 200 -and $r.Raw -match 'admin-trips-page\.js') { Pass "Trips page -> 200, loads admin-trips-page.js" } else { Fail "Trips page -> $($r.Status) (expected 200 loading admin-trips-page.js)" }
$r = Invoke-Req '/resources/js/admin-trips-page.js' -NoAuth
if ($r.Status -eq 200 -and $r.Raw -match 'admin/trips/mail-log\.js') { Pass "admin-trips-page.js -> 200, imports mail-log.js" } else { Fail "admin-trips-page.js -> $($r.Status) (expected 200 importing mail-log.js)" }
$r = Invoke-Req '/resources/js/admin/trips/mail-log.js' -NoAuth
if ($r.Status -eq 200 -and $r.Raw -match "from '\./format\.js'") { Pass "mail-log.js -> 200, imports format.js" } else { Fail "mail-log.js -> $($r.Status) (expected 200 importing format.js)" }
$r = Invoke-Req '/resources/js/admin/trips/format.js' -NoAuth
if ($r.Status -eq 200 -and $r.Raw.Contains('this can take a few minutes for PDFs and tours')) { Pass "format.js -> 200 with the new waiting text" } else { Fail "format.js -> $($r.Status) (expected 200 with the new waiting text)" }
$r = Invoke-Req '/admin/settings.html' -NoAuth
if ($r.Status -eq 200 -and $r.Raw -match 'id="trips-model-card"') { Pass "Settings page -> 200 with the Trips email reading card" } else { Fail "Settings page -> $($r.Status) (expected 200 with id=`"trips-model-card`")" }
$r = Invoke-Req '/resources/js/admin/trips-model-settings.js' -NoAuth
if ($r.Status -eq 200) { Pass "trips-model-settings.js -> 200" } else { Fail "trips-model-settings.js -> $($r.Status) (expected 200)" }

Write-Host "`nPassed: $pass  Failed: $fail"
if ($fail -gt 0) { exit 1 }
