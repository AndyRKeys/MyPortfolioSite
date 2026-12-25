<#
.SYNOPSIS
    Smoke tests for #551 (PR 678): Workspace snippets and bookmarks.

.DESCRIPTION
    - every /api/workspace/snippets and /api/workspace/bookmarks route needs a login (401, no-store)
    - with -Token: a snippet holding HTML, leading spaces and a tab comes back exactly as sent;
      the language is lower-cased; the list finds it by search; no-store
    - with -Token: bookmarks with javascript:, data:, file: and schemeless links get 400;
      an https link is saved, found by searching its link, and no-store
    - with -Token: /api/workspace/summary has snippets.total and bookmarks.total
    - with -Token: public /api/search never returns them
    Creates one snippet and one bookmark titled "[PR678] ..." and deletes them at the end.

        .\scripts\tests\Test-PR678.ps1 -BaseUrl https://dev.andykeys.me:3001 -Insecure
        .\scripts\tests\Test-PR678.ps1 -BaseUrl https://dev.andykeys.me:3001 -Insecure -Token $token

.PARAMETER BaseUrl
    Base URL of the site (no trailing slash).

.PARAMETER Insecure
    Skip TLS certificate validation.

.PARAMETER Token
    Optional admin JWT (localStorage adminToken in a logged-in admin tab).
    Without it, only the login checks run.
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
$fakeId = '11111111-2222-4333-8444-555555555555'

function Invoke-Api($method, $path, $body, [switch]$Auth) {
    $params = @{ Method = $method; Uri = "$BaseUrl$path"; SkipHttpErrorCheck = $true; TimeoutSec = 30 } + $skipCert
    if ($Auth) { $params.Headers = @{ Authorization = "Bearer $Token" } }
    if ($null -ne $body) { $params.Body = ($body | ConvertTo-Json -Compress); $params.ContentType = 'application/json' }
    return Invoke-WebRequest @params
}

function NoStore($label, $r) {
    if (("$($r.Headers['Cache-Control'])") -match 'no-store') { Pass "$label is no-store" }
    else { Fail "$label Cache-Control=$($r.Headers['Cache-Control']) (expected no-store)" }
}

Write-Host "`n== Login required"
foreach ($app in 'snippets', 'bookmarks') {
    foreach ($call in @(@('GET', "/api/workspace/$app"), @('POST', "/api/workspace/$app"), @('GET', "/api/workspace/$app/$fakeId"),
                        @('PATCH', "/api/workspace/$app/$fakeId"), @('DELETE', "/api/workspace/$app/$fakeId"))) {
        $body = if ($call[0] -in 'POST', 'PATCH') { @{ title = 'x' } } else { $null }
        $r = Invoke-Api $call[0] $call[1] $body
        if ($r.StatusCode -eq 401 -and "$($r.Headers['Cache-Control'])" -match 'no-store') { Pass "$($call[0]) $($call[1]) without a login -> 401, no-store" }
        else { Fail "$($call[0]) $($call[1]) without a login -> $($r.StatusCode), Cache-Control=$($r.Headers['Cache-Control']) (expected 401, no-store)" }
    }
}

if (-not $Token) {
    Write-Host "`n(no -Token: skipping the logged-in checks)"
} else {
    $snippetBody = "  docker compose ps`n<script>alert(1)</script>`n`tdone"
    $snippetId = $null
    $bookmarkId = $null
    try {
        Write-Host "`n== Snippets"
        $r = Invoke-Api 'POST' '/api/workspace/snippets' @{ title = '[PR678] snippet'; body = $snippetBody; language = ' Bash ' } -Auth
        if ($r.StatusCode -ne 201) { Fail "POST snippet -> $($r.StatusCode) $($r.Content)" }
        else {
            $s = $r.Content | ConvertFrom-Json
            $snippetId = $s.id
            NoStore 'POST snippet' $r
            if ($s.body -ceq $snippetBody) { Pass "body saved exactly (HTML, leading spaces, tab)" } else { Fail "body came back as $($s.body | ConvertTo-Json)" }
            if ($s.language -ceq 'bash') { Pass "language lower-cased and trimmed: bash" } else { Fail "language is '$($s.language)' (expected bash)" }
            $g = Invoke-Api 'GET' "/api/workspace/snippets/$snippetId" $null -Auth
            NoStore 'GET snippet' $g
            $l = Invoke-Api 'GET' '/api/workspace/snippets?q=PR678' $null -Auth
            if (@(($l.Content | ConvertFrom-Json) | Where-Object { $_.id -eq $snippetId }).Count -eq 1) { Pass "found by ?q=PR678" } else { Fail "not found by ?q=PR678" }
        }
        $r = Invoke-Api 'POST' '/api/workspace/snippets' @{ title = '[PR678] blank'; body = '   ' } -Auth
        if ($r.StatusCode -eq 400) { Pass "blank snippet body -> 400" } else { Fail "blank snippet body -> $($r.StatusCode) (expected 400)" }

        Write-Host "`n== Bookmarks"
        foreach ($bad in 'javascript:alert(1)', ' JavaScript:alert(1)', 'data:text/html,hi', 'file:///etc/passwd', 'example.com', '//example.com') {
            $r = Invoke-Api 'POST' '/api/workspace/bookmarks' @{ title = '[PR678] bad'; url = $bad } -Auth
            if ($r.StatusCode -eq 400) { Pass "url '$bad' -> 400" } else { Fail "url '$bad' -> $($r.StatusCode) (expected 400)" }
        }
        $r = Invoke-Api 'POST' '/api/workspace/bookmarks' @{ title = '[PR678] bookmark'; url = 'https://example.com/pr678-link' } -Auth
        if ($r.StatusCode -ne 201) { Fail "POST bookmark -> $($r.StatusCode) $($r.Content)" }
        else {
            $b = $r.Content | ConvertFrom-Json
            $bookmarkId = $b.id
            NoStore 'POST bookmark' $r
            $r = Invoke-Api 'PATCH' "/api/workspace/bookmarks/$bookmarkId" @{ url = 'javascript:alert(1)' } -Auth
            if ($r.StatusCode -eq 400) { Pass "PATCH to a javascript: link -> 400" } else { Fail "PATCH to a javascript: link -> $($r.StatusCode) (expected 400)" }
            $l = Invoke-Api 'GET' '/api/workspace/bookmarks?q=pr678-link' $null -Auth
            NoStore 'GET bookmarks' $l
            $found = @(($l.Content | ConvertFrom-Json) | Where-Object { $_.id -eq $bookmarkId })
            if ($found.Count -eq 1 -and $found[0].url -eq 'https://example.com/pr678-link') { Pass "found by searching its link, link unchanged" } else { Fail "not found by ?q=pr678-link, or link changed" }
        }

        Write-Host "`n== Summary and public search"
        $sum = (Invoke-Api 'GET' '/api/workspace/summary' $null -Auth).Content | ConvertFrom-Json
        if ($sum.snippets.total -ge 1 -and $sum.bookmarks.total -ge 1) { Pass "summary: $($sum.snippets.total) snippets, $($sum.bookmarks.total) bookmarks" }
        else { Fail "summary has no snippet/bookmark totals: $($sum | ConvertTo-Json -Compress)" }
        $pub = (Invoke-Api 'GET' '/api/search?q=PR678' $null).Content | ConvertFrom-Json
        if ($pub.total -eq 0) { Pass "public /api/search?q=PR678 finds nothing" } else { Fail "public search returned $($pub.total) results" }
    } finally {
        if ($snippetId) { $null = Invoke-Api 'DELETE' "/api/workspace/snippets/$snippetId" $null -Auth }
        if ($bookmarkId) { $null = Invoke-Api 'DELETE' "/api/workspace/bookmarks/$bookmarkId" $null -Auth }
        if ($snippetId -or $bookmarkId) { Write-Host "`n  (deleted the [PR678] test items)" }
    }
}

Write-Host ""
Write-Host "Passed: $pass  Failed: $fail"
if ($fail -gt 0) { exit 1 }
