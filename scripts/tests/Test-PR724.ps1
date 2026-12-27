<#
.SYNOPSIS
    Smoke tests for #722, #723 and #725 (PR 724): AI Lab titles, session names and window titles.

.DESCRIPTION
    Read-only: GET /api/ai-lab/status only. Nothing is woken or started.
    - without a login: 401
    - with -Token: 200, every recent conversation has a title, and any window
      session_id is a valid id
    It prints counts only, never titles.

        .\scripts\tests\Test-PR724.ps1 -BaseUrl https://dev.andykeys.me:3001 -Insecure
        .\scripts\tests\Test-PR724.ps1 -BaseUrl https://dev.andykeys.me:3001 -Insecure -Token $token

.PARAMETER BaseUrl
    Base URL of the site (no trailing slash).

.PARAMETER Insecure
    Skip TLS certificate validation.

.PARAMETER Token
    Optional admin JWT (localStorage adminToken in a logged-in admin tab).
    Without it, only the login check runs.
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

function Invoke-Status([switch]$Auth) {
    $params = @{ Method = 'GET'; Uri = "$BaseUrl/api/ai-lab/status"; SkipHttpErrorCheck = $true; TimeoutSec = 30 } + $skipCert
    if ($Auth) { $params.Headers = @{ Authorization = "Bearer $Token" } }
    return Invoke-WebRequest @params
}

Write-Host "=== PR 724: AI Lab titles and session names ===" -ForegroundColor Magenta
Write-Host "  Target: $BaseUrl"

$r = Invoke-Status
if ($r.StatusCode -eq 401) { Pass "status without a login -> 401" } else { Fail "status without a login -> $($r.StatusCode) (expected 401)" }

if (-not $Token) {
    Write-Host "  Skipped: pass -Token for the logged-in checks" -ForegroundColor Yellow
} else {
    $r = Invoke-Status -Auth
    if ($r.StatusCode -ne 200) {
        Fail "status -> $($r.StatusCode) (expected 200)"
    } else {
        $data = $r.Content | ConvertFrom-Json
        $recent = @($data.recent)
        $blank = @($recent | Where-Object { -not $_.title })
        if ($recent.Count -gt 0 -and $blank.Count -eq 0) { Pass "$($recent.Count) recent conversations, all with a title" }
        else { Fail "$($recent.Count) recent conversations, $($blank.Count) without a title" }

        $held = @($data.session.window_list | Where-Object { $_.session_id })
        $bad = @($held | Where-Object { $_.session_id -notmatch '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$' })
        if ($bad.Count -eq 0) { Pass "$($held.Count) windows name their conversation, all with a valid id" }
        else { Fail "$($bad.Count) windows have an invalid session_id" }
    }
}

Write-Host "Passed: $pass  Failed: $fail"
if ($fail -gt 0) { exit 1 }
