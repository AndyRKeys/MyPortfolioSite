<#
.SYNOPSIS
    Smoke tests for #717 and #719: the privacy notice, its footer link, and no
    email address on the homepage.

.DESCRIPTION
    Read-only (GET and HEAD only, no login). After this branch is deployed to
    the target, checks:
      1. /privacy/ answers 200 with the site's CSP and no inline <script> body
      2. the notice states each limit: 30 days, 90 days, about 3 hours, 7 days,
         and points to the contact form and the ICO
      3. every page with a footer links to /privacy/
      4. the homepage has no mailto: link and "Send me a message" goes to
         #contact-form-section, which exists
      5. the homepage, manifest and main scripts contain no email address
         (the form's "your@email.com" placeholder aside)

        .\scripts\tests\Test-PR721.ps1 -BaseUrl https://dev.andykeys.me:3001 -Insecure

    The log age limit is a host script: test it on the server
    (bash ~/MyPortfolioSite-dev/scripts/ops/log-retention.sh check), see the PR.

.PARAMETER BaseUrl
    Base URL of the site (no trailing slash).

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
function Get-Page($path) { Invoke-WebRequest -Uri "$BaseUrl$path" -UseBasicParsing @skipCert }

Write-Host ""
Write-Host "=== #717 / #719: privacy notice and no email address ===" -ForegroundColor Magenta
Write-Host "  Target: $BaseUrl"
Write-Host ""

# ── 1. The page and its headers
Write-Host "--- 1. GET /privacy/ ---"
$r = Get-Page "/privacy/"
if ($r.StatusCode -eq 200) { Pass "/privacy/ answers 200" } else { Fail "/privacy/ answered $($r.StatusCode) — is privacy/ mounted into nginx?" }
$csp = "$($r.Headers['Content-Security-Policy'])"
if ($csp -match "script-src 'self';") { Pass "CSP header present (script-src 'self')" } else { Fail "CSP header missing or changed: $csp" }
if ($r.Content -notmatch '<script(?![^>]*\bsrc=)[^>]*>') { Pass "no inline <script> blocks" } else { Fail "an inline <script> block is on the page" }
if ($r.Content -notmatch '\sstyle=') { Pass "no inline style attributes" } else { Fail "an inline style attribute is on the page" }

# ── 2. What the notice states
Write-Host "--- 2. Limits and contacts on the page ---"
$checks = [ordered]@{
    'Server logs: up to 30 days'  = 'Kept for up to 30 days'
    'Login attempts: 90 days'     = 'Kept for 90 days'
    'Rate limiting: about 3 hours'= 'within about 3 hours'
    'Backups: 7 days'             = 'kept for 7 days'
    'Contact form link'           = 'href="/#contact-form-section"'
    'ICO complaint link'          = 'href="https://ico.org.uk/'
    'Last updated date'           = 'Last updated: \d{1,2} \w+ 20\d\d'
}
foreach ($k in $checks.Keys) {
    if ($r.Content -match $checks[$k]) { Pass $k } else { Fail "$k — not found on /privacy/" }
}

# ── 3. Footer link on every page with a footer
Write-Host "--- 3. Footer Privacy link ---"
foreach ($p in '/', '/blog/', '/blog/post/', '/travel/', '/travel/post/', '/ai-blog/', '/ai-blog/post/', '/github/', '/offline.html', '/privacy/') {
    $html = (Get-Page $p).Content
    if ($html -match '(?s)<footer.*<a href="/privacy/">Privacy</a>.*</footer>') { Pass "$p links to /privacy/" } else { Fail "$p has no footer Privacy link" }
}

# ── 4. Homepage contact
Write-Host "--- 4. Homepage: contact through the form ---"
$homeHtml = (Get-Page "/").Content
if ($homeHtml -notmatch 'mailto:') { Pass "no mailto: on the homepage" } else { Fail "the homepage still has a mailto: link" }
if ($homeHtml -match '<a href="#contact-form-section">Send me a message</a>') { Pass "Get in touch links to the form" } else { Fail "no 'Send me a message' link to #contact-form-section" }
if ($homeHtml -match 'id="contact-form-section"') { Pass "the contact form section exists" } else { Fail "#contact-form-section missing" }

# ── 5. No email address in what's served (the address itself is never printed)
Write-Host "--- 5. No email address in served files ---"
$emailRe = '[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+\.[A-Za-z0-9.-]+'
foreach ($p in '/', '/privacy/', '/manifest.webmanifest', '/resources/js/script.js', '/resources/js/nav.js') {
    $body = (Get-Page $p).Content
    if ($body -is [byte[]]) { $body = [System.Text.Encoding]::UTF8.GetString($body) }
    $hits = ([regex]::Matches($body, $emailRe) | Where-Object { $_.Value -notmatch '^your@email\.com$|@(example\.|2x|media)' }).Count
    if ($hits -eq 0) { Pass "$p has no email address" } else { Fail "$p has $hits email-like string(s) — look with: curl.exe -sk $BaseUrl$p" }
}

Write-Host ""
Write-Host "Passed: $pass  Failed: $fail"
if ($fail -gt 0) { exit 1 }
