<#
.SYNOPSIS
    Smoke tests for #552 (PR 691): Workspace routines.

.DESCRIPTION
    - every /api/workspace/routines route, run-now included, needs a login (401, no-store)
    - with -Token: a bad interval unit, a zero or fractional count, an impossible date and negative
      lead days are each 400
    - with -Token: a monthly routine due on 2090-01-31 is created (201, no-store); Run now makes its
      task (201) and a second Run now makes none (200, same task); the task shows routine_id and
      routine_title and is due 2090-01-31
    - with -Token: ticking the task moves next_due to 2090-02-28 (month end clamped) and leaves no open task
    - with -Token: pausing and resuming saves; /api/workspace/summary has routines.active / paused
    - with -Token: public /api/search never returns it
    Creates one routine titled "[PR691] ..." (and its task) and deletes both at the end.

        .\scripts\tests\Test-PR691.ps1 -BaseUrl https://dev.andykeys.me:3001 -Insecure
        .\scripts\tests\Test-PR691.ps1 -BaseUrl https://dev.andykeys.me:3001 -Insecure -Token $token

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
foreach ($call in @(@('GET', '/api/workspace/routines'), @('POST', '/api/workspace/routines'), @('GET', "/api/workspace/routines/$fakeId"),
                    @('PATCH', "/api/workspace/routines/$fakeId"), @('DELETE', "/api/workspace/routines/$fakeId"),
                    @('POST', "/api/workspace/routines/$fakeId/run-now"))) {
    $body = if ($call[0] -in 'POST', 'PATCH') { @{ title = 'x' } } else { $null }
    $r = Invoke-Api $call[0] $call[1] $body
    if ($r.StatusCode -eq 401 -and "$($r.Headers['Cache-Control'])" -match 'no-store') { Pass "$($call[0]) $($call[1]) without a login -> 401, no-store" }
    else { Fail "$($call[0]) $($call[1]) without a login -> $($r.StatusCode), Cache-Control=$($r.Headers['Cache-Control']) (expected 401, no-store)" }
}

if (-not $Token) {
    Write-Host "`n(no -Token: skipping the logged-in checks)"
} else {
    $valid = @{ title = '[PR691] routine'; interval_unit = 'month'; interval_count = 1; next_due = '2090-01-31'; details = 'smoke test' }
    $routineId = $null
    $taskId = $null
    try {
        Write-Host "`n== Validation"
        foreach ($case in @(
            @{ name = 'interval unit "year"'; change = @{ interval_unit = 'year' } },
            @{ name = 'interval count 0'; change = @{ interval_count = 0 } },
            @{ name = 'interval count 1.5'; change = @{ interval_count = 1.5 } },
            @{ name = 'next due 2090-02-30'; change = @{ next_due = '2090-02-30' } },
            @{ name = 'lead days -1'; change = @{ lead_days = -1 } })) {
            $body = $valid.Clone()
            foreach ($k in $case.change.Keys) { $body[$k] = $case.change[$k] }
            $r = Invoke-Api 'POST' '/api/workspace/routines' $body -Auth
            if ($r.StatusCode -eq 400) { Pass "$($case.name) -> 400" } else { Fail "$($case.name) -> $($r.StatusCode) (expected 400)" }
        }

        Write-Host "`n== Create, Run now, tick"
        $r = Invoke-Api 'POST' '/api/workspace/routines' $valid -Auth
        if ($r.StatusCode -ne 201) { Fail "POST routine -> $($r.StatusCode) $($r.Content)" }
        else {
            $routine = $r.Content | ConvertFrom-Json
            $routineId = $routine.id
            NoStore 'POST routine' $r
            if ($routine.next_due -eq '2090-01-31' -and $routine.active -eq $true) { Pass "created: next_due 2090-01-31, active" } else { Fail "created as $($r.Content)" }

            $run = Invoke-Api 'POST' "/api/workspace/routines/$routineId/run-now" $null -Auth
            $runBody = $run.Content | ConvertFrom-Json
            if ($run.StatusCode -eq 201 -and $runBody.created -eq $true -and $runBody.task.due_date -eq '2090-01-31') {
                $taskId = $runBody.task.id
                Pass "Run now -> 201, task due 2090-01-31"
            } else { Fail "Run now -> $($run.StatusCode) $($run.Content)" }
            $again = Invoke-Api 'POST' "/api/workspace/routines/$routineId/run-now" $null -Auth
            $againBody = $again.Content | ConvertFrom-Json
            if ($again.StatusCode -eq 200 -and $againBody.created -eq $false -and $againBody.task.id -eq $taskId) { Pass "second Run now -> 200, same task, none created" }
            else { Fail "second Run now -> $($again.StatusCode) $($again.Content) (expected 200, created false)" }

            if ($taskId) {
                $t = (Invoke-Api 'GET' "/api/workspace/tasks/$taskId" $null -Auth).Content | ConvertFrom-Json
                if ($t.routine_id -eq $routineId -and $t.routine_title -eq '[PR691] routine') { Pass "task shows routine_id and routine_title" } else { Fail "task routine fields: $($t | ConvertTo-Json -Compress)" }
                $tick = Invoke-Api 'PATCH' "/api/workspace/tasks/$taskId" @{ done = $true } -Auth
                if ($tick.StatusCode -ne 200) { Fail "tick -> $($tick.StatusCode)" }
                $after = (Invoke-Api 'GET' "/api/workspace/routines/$routineId" $null -Auth).Content | ConvertFrom-Json
                if ($after.next_due -eq '2090-02-28' -and $null -eq $after.open_task_id -and $after.last_done_at) { Pass "ticked: next_due 2090-02-28 (month end), no open task" }
                else { Fail "after tick: next_due $($after.next_due), open_task_id $($after.open_task_id) (expected 2090-02-28, none)" }
            }

            $p = Invoke-Api 'PATCH' "/api/workspace/routines/$routineId" @{ active = $false } -Auth
            $q = Invoke-Api 'PATCH' "/api/workspace/routines/$routineId" @{ active = $true } -Auth
            if (($p.Content | ConvertFrom-Json).active -eq $false -and ($q.Content | ConvertFrom-Json).active -eq $true) { Pass "paused and resumed" } else { Fail "pause/resume: $($p.StatusCode) $($q.StatusCode)" }
        }

        Write-Host "`n== Summary and public search"
        $sum = (Invoke-Api 'GET' '/api/workspace/summary' $null -Auth).Content | ConvertFrom-Json
        if ($null -ne $sum.routines -and $sum.routines.active -ge 1) { Pass "summary: $($sum.routines.active) active, $($sum.routines.paused) paused routines" }
        else { Fail "summary has no routine counts: $($sum | ConvertTo-Json -Compress)" }
        $pub = (Invoke-Api 'GET' '/api/search?q=PR691' $null).Content | ConvertFrom-Json
        if ($pub.total -eq 0) { Pass "public /api/search?q=PR691 finds nothing" } else { Fail "public search returned $($pub.total) results" }
    } finally {
        if ($routineId) { $null = Invoke-Api 'DELETE' "/api/workspace/routines/$routineId" $null -Auth }
        if ($taskId) { $null = Invoke-Api 'DELETE' "/api/workspace/tasks/$taskId" $null -Auth }
        if ($routineId -or $taskId) { Write-Host "`n  (deleted the [PR691] routine and its task)" }
    }
}

Write-Host ""
Write-Host "Passed: $pass  Failed: $fail"
if ($fail -gt 0) { exit 1 }
