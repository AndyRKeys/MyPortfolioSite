<#
.SYNOPSIS
    Smoke tests for #641/#642: the admin AI Lab page API (Wake, New session, Resume and Stop Claude).

.DESCRIPTION
    Without a token: every /api/ai-lab route refuses with 401.
    With -Token (admin JWT): GET /api/ai-lab/status answers 200 with the
    configured/daemon keys and Cache-Control: no-store, and POST resume with a
    random session id is refused (404 "not in the recent list") so nothing is
    queued. If the daemon is offline the refusal is 409 or 503 instead; that is
    reported as a warning, not a failure.
    With -Wake (needs -Token): really queues a wake, then polls the run result.
    A wake starts the Claude session on the server if it isn't running, and
    leaves it alone if it is. It never passes text to Claude.
    With -New (needs -Token): really queues a new conversation, then polls the
    run result. It opens one more window (n-<MMDD-HHMMSS>) in the Claude session,
    starting the session if needed; the folder is the server's configured one.
    With -Kill (needs -Token): really queues a kill, then polls the run result.
    This STOPS the server's live Claude session (and every window in it) if one
    is running — do not pass -Kill against a session anyone is using. Nothing
    restarts it; wake it again from the AI Lab page afterward.

        .\scripts\tests\Test-PR643.ps1 -BaseUrl https://dev.andykeys.me:3001 -Insecure
        .\scripts\tests\Test-PR643.ps1 -BaseUrl https://dev.andykeys.me:3001 -Insecure -Token $token
        .\scripts\tests\Test-PR643.ps1 -BaseUrl https://dev.andykeys.me:3001 -Insecure -Token $token -Wake
        .\scripts\tests\Test-PR643.ps1 -BaseUrl https://dev.andykeys.me:3001 -Insecure -Token $token -New
        .\scripts\tests\Test-PR643.ps1 -BaseUrl https://dev.andykeys.me:3001 -Insecure -Token $token -Kill

.PARAMETER BaseUrl
    Base URL of the site (no trailing slash).

.PARAMETER Insecure
    Skip TLS certificate validation (self-signed dev certs).

.PARAMETER Token
    Optional admin JWT (localStorage adminToken in a logged-in admin tab).
    Without it, only the 401 checks run.

.PARAMETER Wake
    Also queue a real wake and wait up to 60 s for its result. Needs -Token.

.PARAMETER New
    Also queue a real new conversation and wait up to 60 s for its result. Needs -Token.
    Opens one more window in the server's Claude session.

.PARAMETER Kill
    Also queue a real kill and wait up to 60 s for its result. Needs -Token.
    STOPS the server's live Claude session if one is running.
#>

param(
    [string]$BaseUrl = "https://dev.andykeys.me:3001",
    [switch]$Insecure,
    [string]$Token = "",
    [switch]$Wake,
    [switch]$New,
    [switch]$Kill
)

$ErrorActionPreference = "Stop"
$pass = 0
$fail = 0

function Pass($msg) { Write-Host "  [PASS] $msg" -ForegroundColor Green; $script:pass++ }
function Fail($msg) { Write-Host "  [FAIL] $msg" -ForegroundColor Red;   $script:fail++ }
function Warn($msg) { Write-Host "  [WARN] $msg" -ForegroundColor Yellow }

$skipCert = if ($Insecure) { @{ SkipCertificateCheck = $true } } else { @{} }

function Invoke-Lab($method, $path, $body, [switch]$Auth) {
    $params = @{ Method = $method; Uri = "$BaseUrl/api/ai-lab$path"; SkipHttpErrorCheck = $true; TimeoutSec = 15 } + $skipCert
    if ($Auth) { $params.Headers = @{ Authorization = "Bearer $Token" } }
    if ($null -ne $body) { $params.Body = ($body | ConvertTo-Json -Compress); $params.ContentType = 'application/json' }
    return Invoke-WebRequest @params
}

# POST an action, then poll its run result for up to 60 s
function Invoke-LabRun($action) {
    $r = Invoke-Lab 'POST' "/$action" @{} -Auth
    if ($r.StatusCode -ne 202) { Fail "$action -> $($r.StatusCode) $($r.Content) (expected 202)"; return }
    $id = ($r.Content | ConvertFrom-Json).run_id
    Pass "$action queued, run_id $id"
    $result = $null
    $deadline = (Get-Date).AddSeconds(60)
    while ((Get-Date) -lt $deadline) {
        Start-Sleep -Seconds 2
        $p = Invoke-Lab 'GET' "/runs/$id" $null -Auth
        if ($p.StatusCode -eq 200) { $result = $p.Content | ConvertFrom-Json; break }
    }
    if ($null -eq $result) { Fail "no result for run $id within 60 s (journalctl -t claude-lab on the server)" }
    elseif ($result.ok) { Pass "$action finished ok: $($result.message)" }
    else { Fail "$action failed: $($result.message)" }
}

Write-Host ""
Write-Host "=== #642: AI Lab page API ===" -ForegroundColor Magenta
Write-Host "  Target: $BaseUrl"
Write-Host ""

# ── 1. Every route needs a login
Write-Host "--- 1. Without a login -> 401 ---"
$runId = [guid]::NewGuid().ToString()
$cases = @(
    @{ method = 'GET';  path = '/status';         body = $null },
    @{ method = 'POST'; path = '/wake';           body = @{} },
    @{ method = 'POST'; path = '/new';            body = @{} },
    @{ method = 'POST'; path = '/resume';         body = @{ session_id = [guid]::NewGuid().ToString() } },
    @{ method = 'POST'; path = '/kill';           body = @{} },
    @{ method = 'GET';  path = "/runs/$runId";    body = $null }
)
foreach ($c in $cases) {
    $code = (Invoke-Lab $c.method $c.path $c.body).StatusCode
    if ($code -eq 401) { Pass "$($c.method) /api/ai-lab$($c.path) -> 401" } else { Fail "$($c.method) /api/ai-lab$($c.path) -> $code (expected 401)" }
}

if (-not $Token) {
    Write-Host "--- 2-5. Skipped: pass -Token to check status, resume refusal, -Wake, -New and -Kill ---" -ForegroundColor Yellow
} else {
    # ── 2. Status shape and caching
    Write-Host "--- 2. GET /api/ai-lab/status (200, configured + daemon keys, no-store) ---"
    $r = Invoke-Lab 'GET' '/status' $null -Auth
    $daemonOnline = $false
    if ($r.StatusCode -ne 200) {
        Fail "status -> $($r.StatusCode) $($r.Content) (expected 200)"
    } else {
        $data = $r.Content | ConvertFrom-Json
        $names = $data.PSObject.Properties.Name
        if ($names -contains 'configured' -and $names -contains 'daemon') { Pass "status has configured and daemon keys" }
        else { Fail "status keys: $($names -join ', ') (expected configured and daemon)" }
        $cc = ($r.Headers['Cache-Control'] | Out-String).Trim()
        if ($cc -match 'no-store') { Pass "Cache-Control: $cc" } else { Fail "Cache-Control is '$cc' (expected no-store)" }
        $daemonOnline = [bool]($data.configured -and $data.daemon.online)
        Write-Host "  daemon: online=$($data.daemon.online) reason=$($data.daemon.reason) recent=$(@($data.recent).Count)"
        if (-not $daemonOnline) { Warn "daemon is not online; resume and -Wake checks below are limited (RUNBOOK §9, AI Lab page)" }
    }

    # ── 3. A session id the daemon never listed is refused, nothing queued
    Write-Host "--- 3. POST /api/ai-lab/resume with a random session id -> 404 ---"
    $r = Invoke-Lab 'POST' '/resume' @{ session_id = [guid]::NewGuid().ToString() } -Auth
    if ($r.StatusCode -eq 404 -and $r.Content -match 'not in the recent list') { Pass "unlisted session id -> 404 (not in the recent list)" }
    elseif ($r.StatusCode -in 409, 503) { Warn "resume -> $($r.StatusCode) $($r.Content) (daemon offline or queue not mounted, so the 404 check could not run)" }
    else { Fail "unlisted session id -> $($r.StatusCode) $($r.Content) (expected 404)" }

    Write-Host "--- 3b. POST /api/ai-lab/resume with extra fields or a bad id -> 400 ---"
    $bad = @(
        @{ label = 'malformed id';  body = @{ session_id = 'not-a-uuid' } },
        @{ label = 'extra field';   body = @{ session_id = [guid]::NewGuid().ToString(); prompt = 'hello' } },
        @{ label = 'no session id'; body = @{} }
    )
    foreach ($c in $bad) {
        $r = Invoke-Lab 'POST' '/resume' $c.body -Auth
        if ($r.StatusCode -eq 400) { Pass "$($c.label) -> 400" } else { Fail "$($c.label) -> $($r.StatusCode) $($r.Content) (expected 400)" }
    }

    # ── 4. Optional: really queue a wake
    if (-not $Wake) {
        Write-Host "--- 4. Skipped: pass -Wake to queue a real wake and poll its result ---" -ForegroundColor Yellow
    } elseif (-not $daemonOnline) {
        Write-Host "--- 4. Wake skipped: the daemon is not online ---" -ForegroundColor Yellow
    } else {
        Write-Host "--- 4. POST /api/ai-lab/wake, then poll the run result (up to 60 s) ---"
        Invoke-LabRun 'wake'
    }

    # ── 4b. Optional: really queue a new conversation
    if (-not $New) {
        Write-Host "--- 4b. Skipped: pass -New to queue a real new conversation and poll its result ---" -ForegroundColor Yellow
    } elseif (-not $daemonOnline) {
        Write-Host "--- 4b. New skipped: the daemon is not online ---" -ForegroundColor Yellow
    } else {
        Write-Host "--- 4b. POST /api/ai-lab/new, then poll the run result (up to 60 s) ---"
        Write-Host "  This opens one more window in the server's Claude session." -ForegroundColor Yellow
        Invoke-LabRun 'new'
    }

    # ── 5. Optional: really queue a kill
    if (-not $Kill) {
        Write-Host "--- 5. Skipped: pass -Kill to queue a real kill and poll its result ---" -ForegroundColor Yellow
    } elseif (-not $daemonOnline) {
        Write-Host "--- 5. Kill skipped: the daemon is not online ---" -ForegroundColor Yellow
    } else {
        Write-Host "--- 5. POST /api/ai-lab/kill, then poll the run result (up to 60 s) ---" -ForegroundColor Yellow
        Write-Host "  This stops the server's live Claude session, if one is running." -ForegroundColor Yellow
        Invoke-LabRun 'kill'
    }
}

Write-Host ""
Write-Host "Passed: $pass  Failed: $fail"
if ($fail -gt 0) { exit 1 }
