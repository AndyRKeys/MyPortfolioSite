<#
.SYNOPSIS
    Smoke tests for #640 / #622: Node 26 LTS backend image and pg-boss 12.

.DESCRIPTION
    Checks over SSH (and one HTTPS upload), run after this branch has been
    deployed to dev:
      1. the dev backend runs Node 26 and pg-boss 12 (cron-parser >= 5.11)
      2. the boot log has the [boss] start lines and no start failure
      3. the dev database: pgboss_v12 at schema >= 49, and the v10 pgboss schema
         (if there) left with no queued/retrying/active jobs
      4. pg-boss 12 round trip on the dev database: a throwaway queue
         (smoke-pr640) gets a job, a worker receives it as an array, then the
         queue is deleted. No site data is touched.
      5. sharp and ffmpeg in the new image (tests/workers/mediaProcessor.real.test.js,
         throwaway files, database faked)
      6. npm audit --omit=dev is clean and GHSA-r9w7-75q6-r884 is gone
      7. with -Token: a real upload through the API is processed (full + thumb
         WebP written, [mediaProcessor] job complete), then its files are removed

    .\scripts\tests\Test-PR640.ps1 [-Hostname ak-home-server] [-BaseUrl https://dev.andykeys.me:3001] [-Token <admin JWT>] [-Insecure]

.PARAMETER Token
    Admin JWT (localStorage.adminToken in the browser's DevTools on the dev
    admin page). Without it, step 7 is skipped.
#>

param(
    [string]$Hostname = 'ak-home-server',
    [string]$BaseUrl  = 'https://dev.andykeys.me:3001',
    [string]$Token    = '',
    [switch]$Insecure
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
Write-Host "=== #640 #622: Node 26 LTS and pg-boss 12 ===" -ForegroundColor Magenta
Write-Host "  Host: $Hostname  Container: $container"
Write-Host ""

# ── 1. Versions
Write-Host "--- 1. Node, pg-boss and cron-parser versions in the dev backend ---"
$versions = Invoke-Remote "docker exec -w /app $container node -p ""process.version + ' pg-boss=' + require('pg-boss/package.json').version + ' cron-parser=' + require('cron-parser/package.json').version"""
Info $versions
if ($versions -match '^v26\.') { Pass "Node 26 ($($versions.Split(' ')[0]))" } else { Fail "expected Node v26.x — deploy this branch to dev first" }
if ($versions -match 'pg-boss=12\.') { Pass "pg-boss 12" } else { Fail "expected pg-boss 12.x" }
if ($versions -match 'cron-parser=(\d+)\.(\d+)\.' -and ([int]$Matches[1] -gt 5 -or ([int]$Matches[1] -eq 5 -and [int]$Matches[2] -ge 11))) {
    Pass "cron-parser >= 5.11 (GHSA-r9w7-75q6-r884 fixed)"
} else { Fail "expected cron-parser >= 5.11.0" }

# ── 2. Boot log
Write-Host "--- 2. [boss] lines in the backend's boot log ---"
$bossLog = Invoke-Remote "docker logs $container 2>&1 | grep -F '[boss]' | tail -8"
Info ($bossLog -replace "`n", "`n         ")
if ($bossLog -match '\[boss\] starting pg-boss 12\.\d+\.\d+ — schema pgboss_v12') { Pass "start line with pg-boss version" } else { Fail "no '[boss] starting pg-boss 12…' line" }
if ($bossLog -match '\[boss\] pg-boss started — schema pgboss_v12 (created|up to date|migrated)') { Pass "pg-boss started on pgboss_v12" } else { Fail "no '[boss] pg-boss started — schema pgboss_v12 …' line" }
if ($bossLog -match 'pg-boss start failed|carrying v10 jobs over failed') { Fail "a [boss] failure is logged" } else { Pass "no [boss] failure logged" }

# ── 3. Schemas
Write-Host "--- 3. pg-boss schemas in the dev database ---"
$schemas = Invoke-RemoteScript @"
docker exec -i $pgContainer sh -c 'psql -U "`${POSTGRES_USER:-postgres}" -d "`${POSTGRES_DB:-postgres}" -At' <<'SQL'
SELECT 'v12=' || version FROM pgboss_v12.version;
SELECT 'v10=' || COALESCE((SELECT version::text FROM pgboss.version), 'none')
  WHERE to_regclass('pgboss.version') IS NOT NULL;
SQL
"@
Info ($schemas -replace "`n", "  ")
if ($schemas -match 'v12=(\d+)' -and [int]$Matches[1] -ge 49) { Pass "pgboss_v12 at schema $($Matches[1])" } else { Fail "pgboss_v12 missing or older than 49" }
if ($schemas -match 'v10=24') {
    $left = Invoke-RemoteScript @"
docker exec -i $pgContainer sh -c 'psql -U "`${POSTGRES_USER:-postgres}" -d "`${POSTGRES_DB:-postgres}" -At' <<'SQL'
SELECT count(*) FROM pgboss.job WHERE state IN ('created', 'retry', 'active');
SQL
"@
    if ($left.Trim() -eq '0') { Pass "v10 schema kept for rollback, no unfinished jobs left in it" } else { Fail "$left unfinished job(s) still in the v10 schema — check the [boss] lines" }
} else {
    Info "no v10 pgboss schema (fresh database, or already dropped)"
}

# ── 4. Queue round trip
Write-Host "--- 4. pg-boss 12 round trip on a throwaway queue ---"
$trip = Invoke-RemoteScript @"
docker exec -i -w /app -e LOG_LEVEL=silent $container node --input-type=module <<'JS'
import { PgBoss } from 'pg-boss';
const boss = new PgBoss({ host: process.env.DB_HOST, port: +(process.env.DB_PORT || 5432), database: process.env.DB_NAME,
  user: process.env.DB_USER, password: process.env.DB_PASSWORD, schema: 'pgboss_v12', supervise: false, schedule: false, migrate: false });
boss.on('error', (e) => console.log('error=' + e.message));
const q = 'smoke-pr640';
try {
  await boss.start();
  await boss.createQueue(q);
  const id = await boss.send(q, { ping: 1 }, { retryLimit: 3, retryDelay: 0, retryBackoff: true });
  const got = await new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('no job within 15s')), 15000);
    boss.work(q, { batchSize: 1, pollingIntervalSeconds: 0.5 }, async (jobs) => { clearTimeout(t); resolve(jobs); });
  });
  console.log('array=' + Array.isArray(got) + ' same=' + (got[0] && got[0].id === id));
} catch (e) { console.log('error=' + e.message); }
finally {
  await boss.offWork(q).catch(() => {});
  await boss.deleteQueue(q).catch((e) => console.log('cleanup=' + e.message));
  await boss.stop({ graceful: false });
}
process.exit(0);
JS
"@
Info $trip
if ($trip -match 'array=true same=true') { Pass "job sent and received (as an array) on pgboss_v12; queue deleted" } else { Fail "round trip failed" }

# ── 5. Native modules
Write-Host "--- 5. sharp and ffmpeg in the Node 26 image ---"
$vitest = Invoke-Remote "docker exec -e NO_COLOR=1 -w /app $container npx vitest run tests/workers/mediaProcessor.real.test.js 2>&1 | tail -8"
$vitest = $vitest -replace "\x1b\[[0-9;]*m", ""
Info ($vitest -replace "`n", "`n         ")
if ($vitest -match 'Tests\s+3 passed') { Pass "real sharp (EXIF orientation) and ffmpeg (video thumb) work" }
elseif ($vitest -match 'skipped') { Fail "ffmpeg test skipped — is ffmpeg missing from the image?" }
else { Fail "mediaProcessor.real.test.js did not pass" }

# ── 6. Audit
Write-Host "--- 6. npm audit --omit=dev ---"
$audit = Invoke-Remote "docker exec -w /app $container npm audit --omit=dev 2>&1 | tail -5"
Info ($audit -replace "`n", "`n         ")
if ($audit -match 'found 0 vulnerabilities') { Pass "no production advisories" } else { Fail "npm audit --omit=dev reports advisories" }
if ($audit -match 'GHSA-r9w7-75q6-r884') { Fail "cron-parser advisory still reported" } else { Pass "GHSA-r9w7-75q6-r884 not reported" }

# ── 7. Real upload
Write-Host "--- 7. Upload through the API is processed ---"
if (-not $Token) {
    Info "skipped — pass -Token <admin JWT> to upload a test photo"
} else {
    $tmp = Join-Path ([IO.Path]::GetTempPath()) "pr640-smoke.jpg"
    # A small real JPEG, made by the container's sharp
    $jpeg = Invoke-RemoteScript @"
docker exec -i -w /app $container node --input-type=module <<'JS'
import sharp from 'sharp';
const b = await sharp({ create: { width: 64, height: 48, channels: 3, background: '#3366cc' } }).jpeg().toBuffer();
process.stdout.write(b.toString('base64'));
JS
"@
    [IO.File]::WriteAllBytes($tmp, [Convert]::FromBase64String($jpeg.Trim()))
    # The JWT goes to curl.exe in a header file, never as an argument: a
    # command line is readable by other processes (#690)
    $authHdr = [IO.Path]::GetTempFileName()
    [IO.File]::WriteAllText($authHdr, "Authorization: Bearer $Token`n")
    $curlArgs = @('-s', '-X', 'POST', "$BaseUrl/api/upload", '-H', "@$authHdr", '-F', "file=@$tmp;type=image/jpeg")
    if ($Insecure) { $curlArgs = @('-k') + $curlArgs }
    try { $resp = (& curl.exe @curlArgs) -join '' } finally { Remove-Item $authHdr -ErrorAction SilentlyContinue }
    Remove-Item $tmp -ErrorAction SilentlyContinue
    Info $resp
    if ($resp -match '"url":"/uploads/original/([^"]+)"') {
        $name = $Matches[1]
        $base = [IO.Path]::GetFileNameWithoutExtension($name)
        Start-Sleep -Seconds 5
        $done = Invoke-Remote "docker exec $container ls /app/uploads/full/$base.webp /app/uploads/thumb/$base.webp 2>&1; docker logs $container 2>&1 | grep -F '$name' | grep -F 'job complete' | tail -1"
        if ($done -match "full/$base\.webp" -and $done -match "thumb/$base\.webp" -and $done -notmatch 'No such file') { Pass "full and thumb WebP written" } else { Fail "derivatives missing for $name" }
        if ($done -match '\[mediaProcessor\] job complete') { Pass "[mediaProcessor] job complete for $name" } else { Fail "no '[mediaProcessor] job complete' for $name" }
        $null = Invoke-Remote "docker exec $container rm -f /app/uploads/original/$name /app/uploads/full/$base.webp /app/uploads/thumb/$base.webp"
        Info "removed the test upload's files"
    } else {
        Fail "upload failed (expired token? log in again and copy a fresh one)"
    }
}

Write-Host ""
Write-Host "Passed: $pass  Failed: $fail"
if ($fail -gt 0) { exit 1 }
