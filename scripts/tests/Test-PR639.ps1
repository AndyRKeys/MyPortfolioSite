<#
.SYNOPSIS
    Smoke tests for #634 / #635 / #638: media processing, travel CSV import, schema.sql.

.DESCRIPTION
    Checks over SSH, run after this branch has been deployed to dev. None of
    them change the dev site, its database or its uploads:
      1. the dev backend has the new code (reprocess script, shared derivative helper)
      2. the real sharp + ffmpeg in the dev image: an EXIF Orientation 6 photo comes
         out upright, and a video whose thumb already exists doesn't hang
         (tests/workers/mediaProcessor.real.test.js, throwaway files, database faked)
      3. parseCSV keeps a quoted multi-line note in one row (parser only, nothing imported)
      4. the dev database has migration 002's media columns, as schema.sql now does
      5. reprocess-stuck-media.js --dry-run lists stuck uploads (changes nothing)

    The browser steps (portrait upload in the travel editor, CSV import) are in
    the PR's test plan.

    .\scripts\tests\Test-PR639.ps1 [-Hostname ak-home-server]
#>

param(
    [string]$Hostname = 'ak-home-server'
)

$ErrorActionPreference = "Stop"
$pass = 0
$fail = 0
function Pass($msg) { Write-Host "  [PASS] $msg" -ForegroundColor Green; $script:pass++ }
function Fail($msg) { Write-Host "  [FAIL] $msg" -ForegroundColor Red;   $script:fail++ }
function Info($msg) { Write-Host "  [INFO] $msg" -ForegroundColor Cyan }
function Invoke-Remote($cmd) { (ssh $Hostname $cmd 2>&1) -join "`n" }
# Runs a bash script on the server, sent base64-encoded so no quoting survives the trip
function Invoke-RemoteScript($script) {
    $b64 = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes(($script -replace "`r", "")))
    Invoke-Remote "echo $b64 | base64 -d | bash"
}

$container = 'portfolio_dev-backend-1'
$pgContainer = 'portfolio_dev-postgres-1'

Write-Host ""
Write-Host "=== #634 #635 #638: media processing, CSV import, schema ===" -ForegroundColor Magenta
Write-Host "  Host: $Hostname  Container: $container"
Write-Host ""

# ── 1. New code deployed
Write-Host "--- 1. New code in the dev backend ---"
$files = Invoke-Remote "docker exec $container sh -c 'ls /app/scripts/reprocess-stuck-media.js /app/utils/mediaDerivatives.js'"
if ($files -match 'reprocess-stuck-media\.js' -and $files -match 'mediaDerivatives\.js' -and $files -notmatch 'No such file') {
    Pass "reprocess-stuck-media.js and mediaDerivatives.js present"
} else {
    Fail "new files missing — deploy this branch to dev first ($files)"
}

# ── 2. Real sharp + ffmpeg
Write-Host "--- 2. Orientation and ffmpeg retry with the image's sharp and ffmpeg ---"
$vitest = Invoke-Remote "docker exec -e NO_COLOR=1 -w /app $container npx vitest run tests/workers/mediaProcessor.real.test.js 2>&1 | tail -8"
$vitest = $vitest -replace "\x1b\[[0-9;]*m", ""
Info ($vitest -replace "`n", "`n         ")
if ($vitest -match 'Tests\s+3 passed') { Pass "upright portrait (full + thumb) and no ffmpeg hang" }
elseif ($vitest -match 'skipped') { Fail "ffmpeg test skipped — is ffmpeg missing from the image?" }
else { Fail "mediaProcessor.real.test.js did not pass" }

# ── 3. CSV parser
Write-Host "--- 3. parseCSV with a quoted multi-line note ---"
$csv = Invoke-RemoteScript @"
docker exec -i -e LOG_LEVEL=silent $container node --input-type=module <<'JS'
import { parseCSV } from '/app/routes/travel.js';
const r = parseCSV('title,notes\r\n"Paris","Day 1\r\nDay 2 ""best"""\r\n');
console.log('rows=' + r.rows.length + ' notes=' + JSON.stringify(r.rows[0] && r.rows[0].notes));
process.exit(0);
JS
"@
Info $csv
if ($csv -match 'rows=1 notes="Day 1\\nDay 2 \\"best\\""') { Pass "one row, whole note kept" } else { Fail "expected rows=1 with the whole note" }

# ── 4. Media columns
Write-Host "--- 4. Media columns on posts and post_media ---"
$cols = Invoke-RemoteScript @"
docker exec -i $pgContainer sh -c 'psql -U "`${POSTGRES_USER:-postgres}" -d "`${POSTGRES_DB:-postgres}" -At' <<'SQL'
SELECT count(*) FROM information_schema.columns
WHERE table_schema = current_schema() AND table_name IN ('posts', 'post_media')
  AND column_name IN ('full_url', 'thumb_url', 'media_status');
SQL
"@
if ($cols.Trim() -eq '6') { Pass "6 media columns present" } else { Fail "expected 6 media columns, got '$cols'" }

# ── 5. Stuck uploads (dry run)
Write-Host "--- 5. reprocess-stuck-media.js --dry-run (changes nothing) ---"
$dry = Invoke-Remote "docker exec -w /app $container node scripts/reprocess-stuck-media.js --dry-run"
Info ($dry -replace "`n", "`n         ")
if ($dry -match '\[media-reprocess\] done .*found=\d+ .*dry_run=yes') {
    Pass "dry run completed"
    if ($dry -notmatch 'found=0 ') { Info "stuck uploads found — run it without --dry-run (RUNBOOK §9)" }
} else {
    Fail "no '[media-reprocess] done' line"
}

Write-Host ""
Write-Host "Passed: $pass  Failed: $fail"
if ($fail -gt 0) { exit 1 }
