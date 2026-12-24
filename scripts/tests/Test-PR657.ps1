<#
.SYNOPSIS
    Smoke tests for #636: GitHub page counts are true totals, not one page.

.DESCRIPTION
    Read-only. Calls GET /api/github/activity on the target (public route, no
    login) and checks, after this branch is deployed there:
      1. the response has the new commitStats object
      2. commit, issue and PR counts are numbers (null means GitHub refused a
         count; the backend log then has a '[github] count unavailable' line)
      3. counts are past the old caps: commits > 30, issues + PRs > 100
         (the real repo has 600+ issues and PRs)
      4. issues.total = open + closed, and merged <= total PRs
      5. a second call is served from the cache (same cachedAt)

    Uses at most 8 GitHub API requests from the server (4 core, 4 search),
    once per 10 minutes.

        .\scripts\tests\Test-PR657.ps1 -BaseUrl https://dev.andykeys.me:3001 -Insecure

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
function Info($msg) { Write-Host "  [INFO] $msg" -ForegroundColor Cyan }

$skipCert = if ($Insecure) { @{ SkipCertificateCheck = $true } } else { @{} }
$url = "$BaseUrl/api/github/activity"

Write-Host ""
Write-Host "=== #636: GitHub page counts past 100 ===" -ForegroundColor Magenta
Write-Host "  Target: $url"
Write-Host ""

# ── 1. Response shape
Write-Host "--- 1. GET /api/github/activity ---"
$a = Invoke-RestMethod -Uri $url @skipCert
if ($null -ne $a.commitStats) { Pass "commitStats present (new backend deployed)" }
else { Fail "no commitStats — deploy this branch to the target first" }

$c = $a.commitStats; $i = $a.issues; $p = $a.pullRequestStats
Info "commits total=$($c.total) recent=$($c.recent)"
Info "issues open=$($i.open) closed=$($i.closed) total=$($i.total)"
Info "PRs open=$($p.open) merged=$($p.merged) total=$($p.total)"

# ── 2. Every count is a number
Write-Host "--- 2. Counts are numbers ---"
$counts = @($c.total, $i.open, $i.closed, $i.total, $p.open, $p.merged, $p.total)
if (-not ($counts | Where-Object { $null -eq $_ })) { Pass "all 7 counts are numbers" }
else { Fail "a count is null — check: docker logs portfolio_dev-backend-1 2>&1 | grep '\[github\]'" }

# ── 3. Past the old caps
Write-Host "--- 3. Counts past the old one-page caps ---"
if ($c.total -gt 30) { Pass "commit total $($c.total) > 30" } else { Fail "commit total $($c.total) not above 30" }
if (($i.total + $p.total) -gt 100) { Pass "issues + PRs = $($i.total + $p.total) > 100" }
else { Fail "issues + PRs = $($i.total + $p.total), expected > 100" }
if ($c.recent -le 30 -and $a.commits.Count -eq $c.recent) { Pass "recent commits list ($($c.recent)) still capped at 30" }
else { Fail "recent commits $($c.recent) vs list $($a.commits.Count)" }

# ── 4. Consistency
Write-Host "--- 4. Totals add up ---"
if ($i.total -eq ($i.open + $i.closed)) { Pass "issues total = open + closed" } else { Fail "issues total mismatch" }
if ($p.merged -le $p.total -and $p.open -le $p.total) { Pass "open and merged PRs <= total PRs" } else { Fail "PR counts inconsistent" }

# ── 5. Cache
Write-Host "--- 5. Second call served from cache ---"
$b = Invoke-RestMethod -Uri $url @skipCert
if ($b.cachedAt -eq $a.cachedAt) { Pass "same cachedAt ($($a.cachedAt))" }
else { Info "cachedAt changed — a partial result (1-minute cache) or the 10 minutes ran out between calls"; Fail "not served from cache" }

Write-Host ""
Write-Host "  $pass passed, $fail failed"
if ($fail -gt 0) { exit 1 }
