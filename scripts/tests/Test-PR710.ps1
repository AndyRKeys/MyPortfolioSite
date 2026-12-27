<#
.SYNOPSIS
    Smoke tests for #695 (PR 710): the Security alerts (Dependabot) card on the AI Lab page.

.DESCRIPTION
    Read-only checks only: GET /api/ai-lab/dependabot reads GitHub and changes nothing.
    - without a login: 401
    - with -Token: 200 with a known state (ok, no_token or no_access), counts for
      critical/high/medium/low, an alerts array sorted most severe first,
      Cache-Control: no-store
    - state no_token (GITHUB_READ_TOKEN empty, as on dev today) passes with a note;
      a second call is not cached because GitHub was never asked
    - with a token (state ok or no_access) a second call straight after is served
      from the server's cache (cached: true)
    - a 502 (GitHub unreachable or rate limited) is reported, not passed: the card
      shows the same message
    It prints counts and states only, never package names or advisory text.

        .\scripts\tests\Test-PR710.ps1 -BaseUrl https://dev.andykeys.me:3001 -Insecure
        .\scripts\tests\Test-PR710.ps1 -BaseUrl https://dev.andykeys.me:3001 -Insecure -Token $token
        .\scripts\tests\Test-PR710.ps1 -BaseUrl https://andykeys.me -Token $token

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

function Invoke-Api($path, [switch]$Auth) {
    $params = @{ Method = 'GET'; Uri = "$BaseUrl$path"; SkipHttpErrorCheck = $true; TimeoutSec = 30 } + $skipCert
    if ($Auth) { $params.Headers = @{ Authorization = "Bearer $Token" } }
    return Invoke-WebRequest @params
}

$rank = @{ critical = 0; high = 1; medium = 2; low = 3; unknown = 4 }

Write-Host ""
Write-Host "=== #695: AI Lab Security alerts (Dependabot) card ===" -ForegroundColor Magenta
Write-Host "  Target: $BaseUrl"
Write-Host ""

# ── 1. Without a login
Write-Host "--- 1. Without a login ---"
$r = Invoke-Api '/api/ai-lab/dependabot'
if ($r.StatusCode -eq 401) { Pass "GET /api/ai-lab/dependabot -> 401" } else { Fail "GET /api/ai-lab/dependabot -> $($r.StatusCode) (expected 401)" }

if (-not $Token) {
    Write-Host "--- 2. Skipped: pass -Token for the logged-in checks ---" -ForegroundColor Yellow
} else {
    # ── 2. The view the card renders
    Write-Host "--- 2. GET /api/ai-lab/dependabot with a login ---"
    $r = Invoke-Api '/api/ai-lab/dependabot' -Auth
    if ($r.StatusCode -eq 502) {
        Fail "GET /api/ai-lab/dependabot -> 502 $($r.Content) (GitHub unreachable or rate limited; see RUNBOOK and GITHUB_READ_TOKEN)"
    } elseif ($r.StatusCode -ne 200) {
        Fail "GET /api/ai-lab/dependabot -> $($r.StatusCode) $($r.Content) (expected 200)"
    } else {
        Pass "GET /api/ai-lab/dependabot -> 200"
        $v = $r.Content | ConvertFrom-Json

        switch ($v.state) {
            'ok'        { Pass "state=ok total=$($v.total)" }
            'no_token'  { Pass "state=no_token (GITHUB_READ_TOKEN empty: the card says it is not set; expected on dev today)" }
            'no_access' { Pass "state=no_access githubStatus=$($v.githubStatus) (token lacks Dependabot alerts: read-only; the card says so)" }
            default     { Fail "unknown state '$($v.state)'" }
        }

        $c = $v.counts
        if ($null -ne $c -and ($c.critical, $c.high, $c.medium, $c.low | Where-Object { $_ -isnot [long] -and $_ -isnot [int] }).Count -eq 0) {
            Pass "counts critical=$($c.critical) high=$($c.high) medium=$($c.medium) low=$($c.low)"
        } else { Fail "counts missing or not numbers: $($c | ConvertTo-Json -Compress)" }

        # Arrays survive ConvertFrom-Json as Object[] (or $null when empty)
        $alerts = @($v.alerts | Where-Object { $null -ne $_ })
        $ranks  = @($alerts | ForEach-Object { $rank[[string]$_.severity] })
        $sorted = $true
        for ($i = 1; $i -lt $ranks.Count; $i++) { if ($ranks[$i] -lt $ranks[$i - 1]) { $sorted = $false } }
        if ($alerts.Count -eq $v.total -and $sorted) { Pass "alerts=$($alerts.Count), most severe first" }
        else { Fail "alerts=$($alerts.Count) total=$($v.total) sorted=$sorted" }

        $cc = "$($r.Headers['Cache-Control'])"
        if ($cc -match 'no-store') { Pass "Cache-Control: $cc" } else { Fail "Cache-Control: '$cc' (expected no-store)" }

        # ── 3. A second call straight after: cached when GitHub was asked
        Write-Host "--- 3. Second call ---"
        $r2 = Invoke-Api '/api/ai-lab/dependabot' -Auth
        $cached = if ($r2.StatusCode -eq 200) { ($r2.Content | ConvertFrom-Json).cached } else { $null }
        if ($v.state -eq 'no_token') {
            if ($r2.StatusCode -eq 200 -and $cached -eq $false) { Pass "second call -> 200 cached=false (no token: GitHub never asked, nothing cached)" }
            else { Fail "second call -> $($r2.StatusCode) cached=$cached (expected 200 cached=false)" }
        } elseif ($r2.StatusCode -eq 200 -and $cached -eq $true) { Pass "second call -> 200 cached=true" }
        else { Fail "second call -> $($r2.StatusCode) cached=$cached (expected 200 cached=true)" }
    }
}

Write-Host ""
Write-Host "Passed: $pass  Failed: $fail"
if ($fail -gt 0) { exit 1 }
