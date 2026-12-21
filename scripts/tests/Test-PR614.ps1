<#
.SYNOPSIS
    Smoke tests for #548 (PR #614): Workspace and Tasks.

.DESCRIPTION
    Checks that every /api/workspace route refuses a request without a login,
    and that both pages are served with versioned scripts and styles. Changes
    no data and needs no login. Adding, ticking, editing and deleting a task
    is covered by the admin browser test, which runs on every deploy.

        .\scripts\tests\Test-PR614.ps1 -BaseUrl https://dev.andykeys.me:3001 -Insecure

.PARAMETER BaseUrl
    Base URL of the site (no trailing slash). /api is appended.

.PARAMETER Insecure
    Skip TLS certificate validation (self-signed dev certs).
#>

param(
    [string]$BaseUrl  = "https://dev.andykeys.me:3001",
    [switch]$Insecure
)

$ErrorActionPreference = "Stop"
$pass = 0
$fail = 0

function Pass($msg) { Write-Host "  [PASS] $msg" -ForegroundColor Green; $script:pass++ }
function Fail($msg) { Write-Host "  [FAIL] $msg" -ForegroundColor Red;   $script:fail++ }

$skipCert = if ($Insecure) { @{ SkipCertificateCheck = $true } } else { @{} }

function Invoke-Status($method, $path, $body) {
    $params = @{ Method = $method; Uri = "$BaseUrl$path"; SkipHttpErrorCheck = $true } + $skipCert
    if ($body) { $params.Body = ($body | ConvertTo-Json); $params.ContentType = 'application/json' }
    return Invoke-WebRequest @params
}

Write-Host ""
Write-Host "=== #548: Workspace and Tasks ===" -ForegroundColor Magenta
Write-Host "  Target: $BaseUrl"
Write-Host ""

# ── 1. Nothing is readable or writable without a login
Write-Host "--- 1. Every route needs a login (401) ---"
$id = "11111111-2222-4333-8444-555555555555"   # no such item
$requests = @(
    @("GET",    "/api/workspace/summary"),
    @("GET",    "/api/workspace/tasks"),
    @("GET",    "/api/workspace/tasks/$id"),
    @("POST",   "/api/workspace/tasks", @{ title = "pr614-smoke" }),
    @("PATCH",  "/api/workspace/tasks/$id", @{ done = $true }),
    @("DELETE", "/api/workspace/tasks/$id"),
    @("GET",    "/api/workspace/tags"),
    @("PATCH",  "/api/workspace/tags/$id", @{ name = "pr614-smoke" }),
    @("DELETE", "/api/workspace/tags/$id")
)
foreach ($request in $requests) {
    $method, $path, $body = $request
    $code = (Invoke-Status $method $path $body).StatusCode
    if ($code -eq 401) { Pass "$method $path -> 401" }
    else { Fail "$method $path -> $code (expected 401)" }
}

# ── 2. The pages are served, with versioned files
Write-Host "--- 2. Pages ---"
foreach ($path in "/admin/workspace/", "/admin/workspace/tasks.html") {
    $r = Invoke-Status GET $path
    if ($r.StatusCode -ne 200) { Fail "$path -> $($r.StatusCode) (expected 200)" }
    elseif ($r.Content -notmatch 'styles\.css\?v=' -or $r.Content -notmatch 'admin-workspace[a-z-]*\.js\?v=') { Fail "$path links to files without a ?v= version" }
    else { Pass "$path -> 200, versioned files" }
}

Write-Host ""
Write-Host "Passed: $pass  Failed: $fail"
if ($fail -gt 0) { exit 1 }
