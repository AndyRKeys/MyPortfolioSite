import { authFetch } from './auth.js';
import { escapeHtml } from '../utils/html.js';
import { createMessenger } from '../utils/messenger.js';

// ── Constants ─────────────────────────────────────────────────────────────────

// After a self-deploy restarts the backend, keep polling for as long as the
// backend's own tail limit (MAX_WAIT_MS in backend/utils/deployQueue.js): a
// deploy that rebuilds the image and runs tests often takes minutes (#633).
const RECOVERY_WAIT_MS = 15 * 60 * 1000;
const POLL_INTERVAL_MS = 2000;

// The branch each environment deploys from. POST /deploy/rollback accepts
// only commits on it (#633).
const deployBranchFor = env => (env === 'prod' ? 'main' : 'dev');

// What the end of a deploy or rollback stream means for the message line.
// status: ok | failed | rolled_back from the run's end banner (#632), or
// pending when the page stopped following a deploy that may still be running.
function outcomeMessage(kind, status) {
    if (status === 'pending') {
        return { text: `Still ${kind === 'rollback' ? 'rolling back' : 'deploying'} — refresh the page in a few minutes to see the result in Deploy history.`, isError: false, isHint: true };
    }
    if (kind === 'rollback') {
        // A manual rollback's verdict banner is "ROLLED BACK" — that is success
        return status === 'failed'
            ? { text: 'Rollback failed — see the output above.', isError: true }
            : { text: 'Rollback complete.', isError: false };
    }
    if (status === 'failed')      return { text: 'Deploy failed — see the output above.', isError: true };
    if (status === 'rolled_back') return { text: 'Deploy failed and was rolled back — see the output above.', isError: true };
    // What a dry run touches (#616 review): a git fetch and the deploy log, nothing else
    if (status === 'dry_run')     return { text: 'Dry run complete — the branch was fetched; the site, checkout, .env, containers and database were not changed. See the output above.', isError: false };
    return { text: 'Deploy complete.', isError: false };
}

export function initDeploy() {
    let deployEnv  = 'prod';
    let currentSha = null;

    const fetchBtn         = document.getElementById('fetch-btn');
    const deployBtn        = document.getElementById('deploy-btn');
    const output           = document.getElementById('deploy-output');
    const outputControls   = document.getElementById('deploy-output-controls');
    const autoscrollToggle = document.getElementById('autoscroll-toggle');
    const copyOutputBtn    = document.getElementById('copy-output-btn');
    const statusRow        = document.getElementById('deploy-status-row');
    const commitList       = document.getElementById('commit-list');
    const logList          = document.getElementById('deploy-log-list');
    const branchSelect     = document.getElementById('deploy-branch-select');
    const branchInput      = document.getElementById('deploy-branch-input');
    const branchGroup      = document.getElementById('branch-selector-group');
    const optionsBox       = document.getElementById('deploy-options');
    const optionsHint      = document.getElementById('deploy-options-hint');
    const hostScriptsLine  = document.getElementById('host-scripts-status');

    const setMessage = createMessenger('deploy-message');
    const daemonWarning = document.getElementById('deploy-daemon-warning');
    // #606: the backend refuses deploys (503) while the deploy daemon is down
    let daemonDown = false;

    // Kept, so buttons drawn during a run (status, commit list) start disabled too
    let busy = false;
    function setBusy(value) {
        busy = value;
        fetchBtn.disabled  = busy;
        deployBtn.disabled = busy || daemonDown;
        commitList.querySelectorAll('.rollback-btn').forEach(btn => { btn.disabled = busy; });
    }

    // ── Deploy options (#616) ──────────────────────────────────────────────────
    // GET /deploy/status lists the options this env offers (prod: dry run only)
    // and whether the daemon on the server applies them right now (features
    // file present and refreshed by its heartbeat). An older or stopped daemon
    // would not apply them, so they are shown but disabled, with the reason.
    // daemon_options (#652) lists the ones the running daemon knows: a daemon
    // older than an option greys out just that one.

    const OPTION_LABELS = {
        seed: 'add sample data', dry_run: 'dry run', skip_regression: 'skip regression tests',
        skip_vitest: 'skip backend tests', skip_browser: 'skip browser tests',
        install_host_scripts: 'install host scripts',
    };

    let optionsUsable = false;

    function renderOptions(s) {
        const offered = Array.isArray(s.deploy_options) ? s.deploy_options : [];
        const known   = Array.isArray(s.daemon_options) ? s.daemon_options : offered;
        optionsUsable = offered.length > 0 && s.options_supported === true;
        const tooNew = [];
        optionsBox.querySelectorAll('.deploy-option').forEach(label => {
            const input = label.querySelector('input');
            const name  = label.dataset.option;
            const shown = offered.includes(name);
            label.classList.toggle('hidden', !shown);
            if (shown && optionsUsable && !known.includes(name)) tooNew.push(name);
            input.disabled = !shown || !optionsUsable || !known.includes(name);
            if (input.disabled) input.checked = false;
        });
        optionsBox.classList.toggle('hidden', offered.length === 0);
        const needsDaemon = offered.length > 0 && !optionsUsable;
        const hint = needsDaemon ? optionsUnavailableText(s.options_reason)
            : tooNew.length ? `The deploy daemon on the server is too old for: ${tooNew.map(n => OPTION_LABELS[n] || n).join(', ')}. Install the newer daemon to use it (docs/RUNBOOK.md, Deploy daemon).`
            : '';
        optionsHint.textContent = hint;
        optionsHint.classList.toggle('hidden', !hint);
    }

    // ── Host scripts install record (#652) ─────────────────────────────────────
    // Where the installed AI Lab scripts on the host came from. One host, so
    // both sites show the same record; anything but main is a warning, because
    // those copies keep running after a reboot until main is reinstalled.
    function renderHostScripts(record) {
        if (!record || !record.branch) {
            hostScriptsLine.textContent = '';
            hostScriptsLine.classList.add('hidden');
            return;
        }
        const sha = record.commit && record.commit !== 'unknown' ? record.commit.slice(0, 7) : 'unknown commit';
        let text = `Host scripts: installed from ${record.branch} @ ${sha}`;
        if (record.state === 'partial') {
            // #652 review: the installer stopped after replacing some copies
            text = `Host scripts: partly installed from ${record.branch} @ ${sha} — ⚠ the last install stopped part-way, so the copies may be a mix of versions. They keep running, even after a reboot, until main is reinstalled by the next prod deploy of main.`;
        } else if (!record.released) {
            const what = record.branch === 'dev' ? 'merged but not released' : 'not reviewed or released';
            text += ` — ⚠ ${what} code. It keeps running, even after a reboot, until main is reinstalled by the next prod deploy of main. To swap it for dev's code sooner, deploy dev to dev with "Install host scripts".`;
        }
        hostScriptsLine.textContent = text;
        hostScriptsLine.classList.toggle('host-scripts-unreleased', !record.released);
        hostScriptsLine.classList.remove('hidden');
    }

    // Why the options are disabled, from options_reason in GET /deploy/status
    function optionsUnavailableText(reason) {
        const why = {
            'stale':      'The deploy daemon on the server has not checked in for over a minute (stopped, or replaced by an older one).',
            'old-daemon': 'The deploy daemon on the server is too old to apply options.',
        }[reason] || 'The deploy daemon on the server has not said it applies options (too old, or not running).';
        return `${why} Options are off until it is refreshed or restarted (docs/RUNBOOK.md, Deploy daemon). Deploying without them still works.`;
    }

    // The ticked options, as POST /deploy expects them: { name: true }
    function selectedOptions() {
        if (!optionsUsable) return {};
        const picked = {};
        optionsBox.querySelectorAll('.deploy-option:not(.hidden) input:checked:not(:disabled)').forEach(input => {
            picked[input.name] = true;
        });
        return picked;
    }

    // ── Deploy daemon (#606)
    // daemon: { running, heartbeat_age_seconds, reason } from GET /deploy/status.
    // Missing (an older backend) is treated as running: the backend decides.
    // Only a stale heartbeat (not-running) disables Deploy; no heartbeat file
    // (no-heartbeat) warns but still lets a deploy or rollback queue.
    function renderDaemon(daemon) {
        daemonDown = daemon?.running === false && daemon.reason === 'not-running';
        const noHeartbeat = daemon?.reason === 'no-heartbeat';
        if (noHeartbeat) {
            daemonWarning.classList.remove('hidden');
            daemonWarning.textContent = 'Deploy daemon has no heartbeat file: it may be too old, stopped, or unable to write it. Deploys still queue; deploy options are refused. See docs/RUNBOOK.md, Deploy daemon.';
            return;
        }
        daemonWarning.classList.toggle('hidden', !daemonDown);
        daemonWarning.textContent = daemonDown
            ? 'Deploy daemon not running: nothing would process this deploy. Restart it on the server (docs/RUNBOOK.md, Deploy daemon).'
            : '';
    }

    function renderStatus(s) {
        if (s.env)            deployEnv  = s.env;
        if (s.head?.full_sha) currentSha = s.head.full_sha;
        renderOptions(s);
        renderHostScripts(s.host_scripts);
        const badge = s.up_to_date
            ? '<span style="color:var(--color-success)">✓ Up to date</span>'
            : `<span style="color:var(--color-error)">↓ ${escapeHtml(String(s.behind))} commit${s.behind !== 1 ? 's' : ''} behind</span>`;
        statusRow.innerHTML =
            `<strong>${escapeHtml(s.head.sha)}</strong> — ${escapeHtml(s.head.message)}&nbsp;&nbsp;${badge}`;
        renderDaemon(s.daemon);
        if (s.can_deploy) {
            fetchBtn.disabled  = busy;
            deployBtn.disabled = busy || daemonDown;
        } else {
            setMessage('Deploy script not found — status is read-only in local dev.', true);
        }
    }

    // ── Commit browser ─────────────────────────────────────────────────────────

    function renderCommitBrowser(commits, branch) {
        const heading = document.querySelector('#commit-browser h3');
        if (heading) heading.textContent = branch ? `Recent commits — ${branch}` : 'Recent commits';
        if (!commits.length) {
            commitList.innerHTML = '<li class="commit-row"><span class="hint">No commits found.</span></li>';
            return;
        }
        // Rollback only accepts commits on the deploy branch (#633). The
        // browser shows the most recently committed branch by default (#627),
        // so for any other branch say why there are no Roll back buttons.
        const deployBranch = deployBranchFor(deployEnv);
        const canRollback  = !branch || branch === deployBranch;
        const note = canRollback ? '' :
            `<li class="commit-row" id="rollback-note"><span class="hint">Roll back works only for commits on <strong>${escapeHtml(deployBranch)}</strong>, the branch ${escapeHtml(deployEnv)} deploys from. Choose ${escapeHtml(deployBranch)} in Branch to roll back.</span></li>`;
        commitList.innerHTML = note + commits.map(c => {
            const isCurrent = currentSha && currentSha.startsWith(c.short_sha);
            const date      = c.date ? c.date.slice(0, 10) : '';
            return `<li class="commit-row">
                <span class="commit-sha">${escapeHtml(c.short_sha)}</span>
                <span class="commit-message">${escapeHtml(c.message)}</span>
                <span class="commit-date">${escapeHtml(date)}</span>
                ${isCurrent ? '<span class="commit-current">(current)</span>' : ''}
                ${canRollback ? `<button type="button" class="btn-small btn-danger rollback-btn"
                    data-sha="${escapeHtml(c.sha)}"
                    data-msg="${escapeHtml(c.message)}"
                    ${isCurrent || busy ? 'disabled' : ''}>Roll back</button>` : ''}
            </li>`;
        }).join('');

        commitList.querySelectorAll('.rollback-btn').forEach(btn => {
            btn.addEventListener('click', async () => {
                const sha = btn.dataset.sha;
                const msg = btn.dataset.msg;
                if (!confirm(`Roll back to ${sha.slice(0, 7)} — ${msg}?\n\nThe backend will restart briefly.`)) return;
                setMessage('');
                try {
                    const { status } = await runStream('POST', '/deploy/rollback', { sha });
                    const m = outcomeMessage('rollback', status);
                    setMessage(m.text, m.isError, m.isHint);
                    setBusy(false);
                    await loadStatus();
                    await loadHistory();
                } catch (e) {
                    setBusy(false);
                    setMessage(e.message, true);
                }
            });
        });
    }

    // ── Deploy history ─────────────────────────────────────────────────────────

    function formatRunSummary(run) {
        // Statuses from deployLogParser END_STATUS (#584)
        const RUN_ICONS = { ok: '✅', failed: '❌', rolled_back: '↩️', dry_run: '🧪' };
        const RUN_LABELS = { rolled_back: ' rolled back', dry_run: ' dry run' };
        const icon = RUN_ICONS[run.status] || '⚠️';
        let duration = '';
        if (run.started_at && run.ended_at) {
            const start = new Date(run.started_at.replace(' ', 'T'));
            const end   = new Date(run.ended_at.replace(' ', 'T'));
            const secs  = Math.round((end - start) / 1000);
            duration = secs >= 60
                ? ` (${Math.floor(secs / 60)}m ${secs % 60}s)`
                : ` (${secs}s)`;
        }
        // #742: a green run that left tests out must not read as fully tested
        const skipped = run.tests_skipped?.length ? ` · tests skipped: ${escapeHtml(run.tests_skipped.join(', '))}` : '';
        return `${icon} ${escapeHtml(run.started_at)} → ${escapeHtml(run.ended_at || '?')}${duration}${RUN_LABELS[run.status] || ''}${skipped}`;
    }

    function renderLog(data) {
        renderCommitBrowser(data.commits || [], data.branch);

        const runs = data.deploy_runs || [];
        if (!runs.length) {
            logList.innerHTML = '<p class="hint">No deploy history yet.</p>';
            return;
        }
        logList.innerHTML = runs.map(run =>
            `<details class="deploy-run">
                <summary class="deploy-run-summary">${formatRunSummary(run)}</summary>
                <pre class="deploy-output" style="margin-top:0.5rem">${escapeHtml(run.raw)}</pre>
            </details>`
        ).join('');
    }

    // ── Stream runner ──────────────────────────────────────────────────────────

    // Shared by runStream and streamDeployResume — must live at this scope.
    // (It used to be local to runStream; streamDeployResume's reference threw a
    // ReferenceError that was swallowed by its bare catch, so resume after a
    // container restart silently rendered nothing.)
    function parseLine(line) {
        if (!line.startsWith('data: ')) return null;
        try { return JSON.parse(line.slice(6)); } catch { return null; }
    }

    // Reads one SSE response. Returns { sawStarted, fromByte, runId, linesSeen,
    // finished, status, error, codedError, disconnected }.
    //  - error/codedError: a {type:'error'} event. One with a `code` (e.g.
    //    'timeout', #632) is the server's verdict and is never resumed; one
    //    without is treated as a dropped stream, as before.
    async function readEventStream(res, { skipLines = 0 } = {}) {
        const reader  = res.body.getReader();
        const decoder = new TextDecoder();
        const st = {
            sawStarted: false, fromByte: 0, runId: null, linesSeen: 0,
            finished: false, status: null, error: null, codedError: false, disconnected: false,
        };
        let buf = '';
        let skipped = 0;
        try {
            while (true) {
                const { done, value } = await reader.read();
                if (done) break;
                buf += decoder.decode(value, { stream: true });
                const lines = buf.split('\n');
                buf = lines.pop();
                for (const line of lines) {
                    const data = parseLine(line);
                    if (!data) continue;
                    if (data.type === 'started') {
                        st.sawStarted = true;
                        st.fromByte   = data.fromByte;
                        st.runId      = data.runId || null;
                        continue;
                    }
                    if (data.type === 'done') {
                        st.finished = true;
                        st.status   = data.status || 'ok';   // older backend: no status
                        continue;
                    }
                    if (data.type === 'line' || data.type === 'info') {
                        if (data.type === 'line') {
                            // 'info' is synthetic — not in the log, never skipped or counted
                            if (skipped < skipLines) { skipped++; continue; }
                            st.linesSeen++;
                        }
                        output.textContent += data.text + '\n';
                        if (autoscrollToggle.checked) output.scrollTop = output.scrollHeight;
                    }
                    if (data.type === 'error') {
                        // Show it in the output (it may carry a fix-it command)
                        // and report it once the stream ends.
                        st.error      = data.text;
                        st.codedError = Boolean(data.code);
                        output.textContent += `[error] ${data.text}\n`;
                    }
                }
            }
        } catch {
            st.disconnected = true;
        }
        return st;
    }

    function openOutput() {
        output.textContent       = '';
        autoscrollToggle.checked = true;
        copyOutputBtn.disabled   = true;
        outputControls.classList.remove('hidden');
        output.classList.remove('hidden');
        setBusy(true);
    }

    // Runs a Fetch, deploy or rollback stream. Throws on a refused request or a
    // server error; otherwise returns { status }: ok | failed | rolled_back
    // from the run's end banner, or pending if the run may still be going.
    async function runStream(method, path, body) {
        openOutput();

        const res = await authFetch(path, {
            method,
            body:    body ? JSON.stringify(body) : undefined,
            headers: body ? { 'Content-Type': 'application/json' } : {},
        });

        if (!res.ok) {
            // e.g. 400 bad branch, 500 "Could not queue the deploy" (#632)
            const err = await res.json().catch(() => ({ error: res.statusText }));
            throw new Error(err.error || res.statusText);
        }

        return settleStream(await readEventStream(res));
    }

    // Turns a stream that has ended into { status }, following the run again
    // if the stream was cut off by the backend restarting.
    async function settleStream(st) {
        try {
            // Fetch (no 'started'): any error is a failure.
            if (st.error && !st.sawStarted) throw new Error(st.error);
            // Deploy/rollback: the server's verdict (e.g. timed out waiting
            // for the daemon) is final — resuming would wait all over again.
            if (st.error && st.codedError) throw new Error(st.error);
            if (st.finished || !st.sawStarted) return { status: st.status || 'ok' };

            // A container restart can surface as a read error, a clean end
            // without 'done', or an uncoded error event — resume in all cases.
            // Only deploy/rollback streams (which send 'started') can be resumed;
            // a dropped /fetch stream must not tail the deploy log from byte 0.
            output.textContent += '\n[Backend restarting…]\n';
            if (!await pollUntilBack()) {
                output.textContent += `[Backend not back after ${RECOVERY_WAIT_MS / 60000} min — the deploy may still be running]\n`;
                return { status: 'pending' };
            }
            output.textContent += '[Backend recovered ✓]\n';
            return await streamDeployResume(st.fromByte, st.linesSeen, st.runId);
        } finally {
            if (output.textContent.trim()) copyOutputBtn.disabled = false;
        }
    }

    // Resume follows the same run after a restart. With a runId (#632) the
    // backend replays the run from its marker; without one it tails from the
    // run's starting byte offset. Either way it replays what was already shown,
    // so skipLines drops the lines rendered before the restart.
    async function streamDeployResume(fromByte = 0, skipLines = 0, runId = null) {
        const qs  = runId ? `runId=${encodeURIComponent(runId)}` : `fromByte=${fromByte}`;
        const res = await authFetch(`/deploy/stream?${qs}`).catch(() => null);
        if (!res?.ok) return { status: 'pending' };
        const st = await readEventStream(res, { skipLines });
        if (st.error && st.codedError) throw new Error(st.error);
        // Dropped again, or ended without a verdict: don't claim an outcome
        return st.finished ? { status: st.status } : { status: 'pending' };
    }

    // #738: a deploy or rollback was already running or queued when the page
    // opened (a refresh, or started on another device). Show it as if it had
    // been started here: output, disabled buttons, then the outcome.
    async function followActiveRun(run) {
        const what = run.kind === 'rollback' ? 'Rollback' : `Deploy${run.branch ? ` of ${run.branch}` : ''}`;
        openOutput();
        setMessage(run.state === 'queued' ? `${what} is waiting to start.` : `${what} in progress.`, false, true);
        try {
            const res = await authFetch(`/deploy/stream?runId=${encodeURIComponent(run.run_id)}`).catch(() => null);
            // No reply at all is most likely the backend restarting: same recovery
            const st = res?.ok ? await readEventStream(res) : { linesSeen: 0 };
            const { status } = await settleStream({ ...st, sawStarted: true, fromByte: 0, runId: run.run_id });
            const m = outcomeMessage(run.kind, status);
            setMessage(m.text, m.isError, m.isHint);
        } catch (e) {
            setMessage(e.message, true);
        }
        setBusy(false);
        await loadStatus();
        await loadHistory(deployEnv === 'prod' ? undefined : selectedBranch());
    }

    // Polls /deploy/status until the backend answers, and returns the status.
    // Returns null (not an error) if it isn't back within RECOVERY_WAIT_MS (#633).
    async function pollUntilBack() {
        const deadline = Date.now() + RECOVERY_WAIT_MS;
        while (Date.now() < deadline) {
            try {
                const r = await authFetch('/deploy/status');
                if (r.ok) {
                    const status = await r.json();
                    renderStatus(status);
                    return status;
                }
            } catch { /* still restarting */ }
            await new Promise(r => setTimeout(r, POLL_INTERVAL_MS));
        }
        return null;
    }

    // ── Branch selector ────────────────────────────────────────────────────────
    // Dev only (#627): the selected branch is what Deploy deploys. Prod always
    // deploys main, so it has no selector.

    function selectedBranch() {
        return branchSelect.value === '__other__'
            ? branchInput.value.trim()
            : (branchInput.value.trim() || branchSelect.value);
    }

    // On success the page opens on the most recently committed branch (the
    // owner's choice for #627). If the list can't be loaded (429, git error)
    // or is empty, fall back to the deploy branch, so the commit browser and
    // Deploy history still load (#629 review).
    async function loadBranches() {
        let branches = [];
        let failure  = null;
        try {
            const r = await authFetch('/deploy/branches');
            if (!r.ok) throw new Error(`HTTP ${r.status}`);
            ({ branches = [] } = await r.json());
        } catch (e) {
            failure = e.message || 'request failed';
        }

        const fallback = deployBranchFor(deployEnv);
        const list     = branches.length ? branches : [fallback];
        branchSelect.innerHTML = list.map(b =>
            `<option value="${escapeHtml(b)}">${escapeHtml(b)}</option>`
        ).join('') + '<option value="__other__">Other (type below)</option>';

        branchSelect.value = list[0];
        branchInput.value  = list[0];
        if (!branches.length) {
            console.warn(`[deploy] branch list unavailable (${failure || 'empty'}) — showing ${fallback}`);
            setMessage(`Could not load the branch list (${failure || 'no branches'}) — showing ${fallback}. Type another branch under Other.`, false, true);
        }
        loadHistory(list[0]);
    }

    branchSelect.addEventListener('change', () => {
        if (branchSelect.value === '__other__') {
            branchInput.value = '';
            branchInput.focus();
        } else {
            branchInput.value = branchSelect.value;
            loadHistory(branchSelect.value);
        }
    });

    branchInput.addEventListener('change', () => {
        const b = branchInput.value.trim();
        if (b) loadHistory(b);
    });

    // ── Data loaders ───────────────────────────────────────────────────────────

    // Returns { status, down }: down if the backend gave no answer of its own
    // (nginx's 502-504, or no connection), as while a deploy restarts it.
    async function loadStatus() {
        let down = true;
        try {
            const r = await authFetch('/deploy/status');
            down = [502, 503, 504].includes(r.status);
            if (!r.ok) throw new Error(down ? `the backend is not answering (HTTP ${r.status})` : await r.text());
            const status = await r.json();
            renderStatus(status);
            return { status, down };
        } catch (e) {
            statusRow.innerHTML =
                `<span style="color:var(--color-error)">Status unavailable: ${escapeHtml(e.message)}</span>`;
            return { status: null, down };
        }
    }

    async function loadHistory(branch) {
        const url = branch ? `/deploy/history?branch=${encodeURIComponent(branch)}` : '/deploy/history';
        try {
            const r = await authFetch(url);
            if (!r.ok) throw new Error();
            renderLog(await r.json());
        } catch {
            logList.innerHTML = '<p class="hint">Could not load history.</p>';
            commitList.innerHTML = '<li class="commit-row"><span class="hint">Could not load commits.</span></li>';
        }
    }

    // ── Event listeners ────────────────────────────────────────────────────────

    fetchBtn.addEventListener('click', async () => {
        setMessage('');
        try {
            await runStream('POST', '/deploy/fetch');
            setMessage('Fetch complete.');
            setBusy(false);
            await loadStatus();
        } catch (e) {
            setBusy(false);
            setMessage(e.message, true);
        }
    });

    deployBtn.addEventListener('click', async () => {
        const branch = deployEnv === 'prod' ? 'main' : selectedBranch();
        if (!branch) {
            setMessage('Choose a branch to deploy.', true);
            return;
        }
        const options = selectedOptions();
        const names   = Object.keys(options);
        const withText = names.length ? `\n\nOptions: ${names.map(n => OPTION_LABELS[n] || n).join(', ')}.` : '';
        const restart  = options.dry_run
            ? '\n\nDry run: fetches the branch and runs the pre-flight checks on the current checkout. Nothing is switched, rebuilt or restarted, and .env and the database are not changed.'
            : '\n\nThe backend will restart briefly.';
        // #742: mark_deploy_good leaves the rollback target alone when tests are skipped
        const skipsTests = !options.dry_run && names.some(n => n.startsWith('skip_'))
            ? '\n\nTests are skipped, so a later failed deploy will not roll back to it.' : '';
        // #652: installed host scripts outlive the deploy, so name the branch
        const hostScripts = !options.install_host_scripts ? ''
            : options.dry_run
                ? `\n\nHost scripts: the dry run only reports what it would install from ${branch}; nothing is installed.`
                : `\n\nHost scripts will be installed from ${branch} and keep running after a reboot until main is reinstalled.`;
        if (!confirm(`${options.dry_run ? 'Dry run of deploying' : 'Deploy'} ${branch} (latest commit on GitHub) to ${deployEnv}?${withText}${restart}${skipsTests}${hostScripts}`)) return;
        setMessage('');
        try {
            // Prod ignores any branch server-side too; only dev sends one.
            // Options only when ticked, so a plain deploy sends what it always did.
            const body = deployEnv === 'prod' ? {} : { branch };
            if (names.length) body.options = options;
            const { status } = await runStream('POST', '/deploy/', Object.keys(body).length ? body : undefined);
            // Options apply to one deploy: the next one is plain unless ticked again
            optionsBox.querySelectorAll('input').forEach(input => { input.checked = false; });
            const m = outcomeMessage('deploy', status);
            setMessage(m.text, m.isError, m.isHint);
            setBusy(false);
            await loadStatus();
            await loadHistory(deployEnv === 'prod' ? undefined : branch);
        } catch (e) {
            setBusy(false);
            setMessage(e.message, true);
        }
    });

    copyOutputBtn.addEventListener('click', async () => {
        try {
            await navigator.clipboard.writeText(output.textContent);
            const prev = copyOutputBtn.textContent;
            copyOutputBtn.textContent = 'Copied!';
            setTimeout(() => { copyOutputBtn.textContent = prev; }, 1500);
        } catch {
            setMessage('Could not copy to clipboard.', true);
        }
    });

    // Resolves to the env the backend reported ('prod' if it couldn't say),
    // so the page entry can start the dev-only Sample data section (#616).
    return loadStatus().then(async ({ status, down }) => {
        if (down) {
            // Opened while a deploy restarts the backend (#738)
            setMessage('The backend is not answering — it may be restarting for a deploy. Trying again…', false, true);
            status = await pollUntilBack();
            setMessage(status ? '' : 'The backend is still not answering — check it on the server.', !status);
        }
        if (status?.active_run) followActiveRun(status.active_run);   // runs on; the rest of the page loads meanwhile
        if (deployEnv === 'prod') {
            branchGroup.classList.add('hidden');
            loadHistory();
        } else {
            loadBranches();
        }
        return deployEnv;
    });
}
