<#
.SYNOPSIS
    Smoke tests for #696 (PR 685): the Draft now button's route.

.DESCRIPTION
    By default changes nothing:
    - POST /api/ai-blog/schedule/run-now needs a login (401), so nothing runs
    - with -Token: GET /api/ai-blog/schedule answers a boolean `running`
    With -Token -DraftNow it really runs the drafts job once (this calls the
    AI model and, if there was activity since the last run, saves a real
    unpublished draft, and it moves the next nightly window): 202, then a
    second POST straight away is 409, then it polls GET /schedule until
    running is false and prints lastRun. Use -DraftNow only when you want a
    draft.

        .\scripts\tests\Test-PR685.ps1 -BaseUrl https://dev.andykeys.me:3001 -Insecure
        .\scripts\tests\Test-PR685.ps1 -BaseUrl https://dev.andykeys.me:3001 -Insecure -Token $token
        .\scripts\tests\Test-PR685.ps1 -BaseUrl https://dev.andykeys.me:3001 -Insecure -Token $token -DraftNow

.PARAMETER BaseUrl
    Base URL of the site (no trailing slash).

.PARAMETER Insecure
    Skip TLS certificate validation.

.PARAMETER Token
    Optional admin JWT (localStorage adminToken in a logged-in admin tab).

.PARAMETER DraftNow
    Really run the job once (see above). Needs -Token.
#>

param(
    [string]$BaseUrl = "https://dev.andykeys.me:3001",
    [switch]$Insecure,
    [string]$Token = "",
    [switch]$DraftNow
)

$ErrorActionPreference = "Stop"
$pass = 0
$fail = 0

function Pass($msg) { Write-Host "  [PASS] $msg" -ForegroundColor Green; $script:pass++ }
function Fail($msg) { Write-Host "  [FAIL] $msg" -ForegroundColor Red;   $script:fail++ }

$skipCert = if ($Insecure) { @{ SkipCertificateCheck = $true } } else { @{} }

function Invoke-Api($method, $path, [switch]$Auth) {
    $params = @{ Method = $method; Uri = "$BaseUrl$path"; SkipHttpErrorCheck = $true; TimeoutSec = 30 } + $skipCert
    if ($Auth) { $params.Headers = @{ Authorization = "Bearer $Token" } }
    return Invoke-WebRequest @params
}

Write-Host "`n== Login required"
$r = Invoke-Api 'POST' '/api/ai-blog/schedule/run-now'
if ($r.StatusCode -eq 401) { Pass "POST /api/ai-blog/schedule/run-now without a login -> 401, nothing runs" } else { Fail "POST without a login -> $($r.StatusCode) (expected 401)" }

if (-not $Token) {
    Write-Host "`n(no -Token: skipping the logged-in checks)"
} else {
    Write-Host "`n== Schedule view"
    $r = Invoke-Api 'GET' '/api/ai-blog/schedule' -Auth
    if ($r.StatusCode -ne 200) { Fail "GET /api/ai-blog/schedule -> $($r.StatusCode) $($r.Content)" }
    else {
        $view = $r.Content | ConvertFrom-Json
        if ($view.running -is [bool]) { Pass "running=$($view.running)" } else { Fail "no boolean running: $($r.Content)" }
    }

    if ($DraftNow) {
        Write-Host "`n== Draft now (real run)"
        $r = Invoke-Api 'POST' '/api/ai-blog/schedule/run-now' -Auth
        if ($r.StatusCode -eq 202) {
            $started = $r.Content | ConvertFrom-Json
            Pass "202 started at $($started.startedAt), running=$($started.running)"
            $again = Invoke-Api 'POST' '/api/ai-blog/schedule/run-now' -Auth
            if ($again.StatusCode -eq 409) { Pass "a second POST while it runs -> 409" } else { Fail "second POST -> $($again.StatusCode) (expected 409)" }
            $deadline = (Get-Date).AddMinutes(15)
            do {
                Start-Sleep -Seconds 5
                $view = (Invoke-Api 'GET' '/api/ai-blog/schedule' -Auth).Content | ConvertFrom-Json
                Write-Host "    running=$($view.running)"
            } while ($view.running -and (Get-Date) -lt $deadline)
            if ($view.running) { Fail "still running after 15 minutes - check: docker compose logs backend | grep '\[ai-drafts\]'" }
            elseif ($view.lastRun.result -in 'saved', 'no-activity', 'failed') {
                Pass "finished: result=$($view.lastRun.result) at=$($view.lastRun.at) draftId=$($view.lastRun.draftId) error=$($view.lastRun.error)"
            } else { Fail "unexpected lastRun: $($view.lastRun | ConvertTo-Json -Compress)" }
        } elseif ($r.StatusCode -eq 409) {
            Fail "409: a run was already in progress - try again when it finishes"
        } else { Fail "POST run-now -> $($r.StatusCode) $($r.Content)" }
    }
}

Write-Host "`n== $pass passed, $fail failed"
if ($fail -gt 0) { exit 1 }
