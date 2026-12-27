import { authFetch as rawAuthFetch } from './auth.js';
import { escapeHtml } from '../utils/html.js';
import { createMessenger } from '../utils/messenger.js';
import { formatRelativeDate } from '../utils/date.js';

// ── Constants ─────────────────────────────────────────────────────────────────

const STATUS_POLL_MS = 10000;
const RUN_POLL_MS    = 2000;
const RUN_MAX_WAIT_MS = 60000;

const setMessage = createMessenger('ai-lab-message');

// Last path segment only: the full folder is not needed on screen
function folderName(folder) {
    const parts = String(folder || '').split('/').filter(Boolean);
    return parts.length ? parts[parts.length - 1] : '';
}

// What a tmux window holds, from its name: r-<id8> is a resumed conversation (titled from
// the recent list when it is there), n-<MMDD-HHMMSS> a new one (titled the same way when the
// daemon says which conversation it holds), anything else the main window
function describeWindow({ name, session_id: sessionId }, recent) {
    const resumed = /^r-([0-9a-f]{8})$/.exec(name);
    if (resumed) {
        const match = recent.find(r => r.id.startsWith(resumed[1]));
        return match ? `Resumed: ${match.title || '(untitled)'}` : 'Resumed conversation';
    }
    const fresh = /^n-(\d{2})(\d{2})-(\d{2})(\d{2})\d{2}$/.exec(name);
    const held  = fresh && sessionId && recent.find(r => r.id === sessionId);
    if (held && held.title) return `New: ${held.title}`;
    if (fresh) return `New conversation (started ${fresh[2]}/${fresh[1]} ${fresh[3]}:${fresh[4]})`;
    return 'Main window';
}

// An expired session sends the admin back to the login page
async function authFetch(path, opts) {
    const res = await rawAuthFetch(path, opts);
    if (res.status === 401) location.replace('/login/');
    return res;
}

function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

export function initAiLab() {
    const wakeBtn     = document.getElementById('ai-lab-wake-btn');
    const newBtn      = document.getElementById('ai-lab-new-btn');
    const killBtn     = document.getElementById('ai-lab-kill-btn');
    const tbody       = document.getElementById('ai-lab-tbody');
    const table       = document.getElementById('ai-lab-table');
    const emptyEl     = document.getElementById('ai-lab-empty');
    const unconfigEl  = document.getElementById('ai-lab-unconfigured');
    const statusEl    = document.getElementById('ai-lab-status');
    const daemonEl    = document.getElementById('ai-lab-daemon');
    const sessionEl   = document.getElementById('ai-lab-session');
    const remoteEl    = document.getElementById('ai-lab-remote');
    const modeEl      = document.getElementById('ai-lab-mode');
    const winTable    = document.getElementById('ai-lab-windows-table');
    const winTbody    = document.getElementById('ai-lab-windows-tbody');
    const winEmpty    = document.getElementById('ai-lab-windows-empty');

    let online         = false;
    let busy           = false;
    let sessionRunning = false;
    let pollTimer      = null;

    // ── Rendering ─────────────────────────────────────────────────────────────

    function updateButtons() {
        wakeBtn.disabled = !online || busy;
        newBtn.disabled  = !online || busy;
        killBtn.disabled = !online || busy || !sessionRunning;
        tbody.querySelectorAll('button[data-session-id]').forEach(btn => {
            btn.disabled = !online || busy || btn.dataset.open === 'true';
        });
        winTbody.querySelectorAll('button[data-window-id]').forEach(btn => {
            btn.disabled = !online || busy;
        });
    }

    function renderStatus(data) {
        const configured = Boolean(data.configured);
        const daemonOnline = configured && Boolean(data.daemon && data.daemon.online);
        // A daemon that does not obey this site (ALLOW_ENVS) is treated like an offline one
        const allowed = data.env_allowed !== false;
        online = daemonOnline && allowed;

        unconfigEl.classList.toggle('hidden', configured);
        statusEl.classList.toggle('hidden', !configured);

        sessionRunning = false;
        if (configured) {
            const reason = data.daemon && data.daemon.reason;
            daemonEl.textContent = online ? 'Online'
                : daemonOnline ? 'Online, but this site may not control it (ALLOW_ENVS in the session config)'
                : `Offline${reason ? ` (${reason})` : ''}`;
            daemonEl.style.color = online ? 'var(--color-success)' : 'var(--color-error)';

            const session = data.session || {};
            const windows = (session.windows || []).length;
            sessionRunning = Boolean(session.running);
            sessionEl.textContent = session.running
                ? `Running (${windows} ${windows === 1 ? 'window' : 'windows'})`
                : 'Not running';
            remoteEl.textContent = data.remote_control ? 'On' : 'Off';
            modeEl.textContent   = data.mode || '—';
        }

        const session = data.session || {};
        renderWindows(session.running ? (session.window_list || []) : [], data.recent || []);
        renderRecent(data.recent || [], configured);
        updateButtons();
    }

    function renderWindows(windows, recent) {
        winTable.classList.toggle('hidden', windows.length === 0);
        winEmpty.classList.toggle('hidden', windows.length !== 0);
        winTbody.innerHTML = windows.map(w => `
            <tr>
                <td>${escapeHtml(w.name)}</td>
                <td>${escapeHtml(describeWindow(w, recent))}</td>
                <td><button type="button" class="btn-small btn-danger" data-window-id="${escapeHtml(w.id)}" data-window-name="${escapeHtml(w.name)}" data-last="${windows.length === 1 ? 'true' : 'false'}">Close</button></td>
            </tr>`).join('');
    }

    function renderRecent(recent, configured) {
        table.classList.toggle('hidden', recent.length === 0);
        emptyEl.classList.toggle('hidden', !configured || recent.length !== 0);
        tbody.innerHTML = recent.map(r => `
            <tr>
                <td>${escapeHtml(r.title || '(untitled)')}</td>
                <td>${escapeHtml(folderName(r.folder))}</td>
                <td>${escapeHtml(r.branch || '')}</td>
                <td class="activity-ts">${escapeHtml(r.updated_at ? formatRelativeDate(r.updated_at) : '')}</td>
                <td><button type="button" class="btn-small" data-session-id="${escapeHtml(r.id)}" data-open="${r.open ? 'true' : 'false'}">${r.open ? 'Open' : 'Resume'}</button></td>
            </tr>`).join('');
    }

    // ── Status polling ────────────────────────────────────────────────────────

    async function loadStatus() {
        try {
            const res = await authFetch('/ai-lab/status');
            if (!res.ok) throw new Error(`HTTP ${res.status}`);
            renderStatus(await res.json());
        } catch (err) {
            online = false;
            daemonEl.textContent = 'Status unavailable';
            daemonEl.style.color = 'var(--color-error)';
            updateButtons();
            console.warn('[ai-lab] status load failed', err.message);
        }
    }

    function startPolling() {
        if (pollTimer) return;
        pollTimer = setInterval(loadStatus, STATUS_POLL_MS);
    }

    function stopPolling() {
        clearInterval(pollTimer);
        pollTimer = null;
    }

    // ── Actions ───────────────────────────────────────────────────────────────

    // Wait for the daemon's result for a queued run, up to RUN_MAX_WAIT_MS
    async function waitForRun(runId) {
        const deadline = Date.now() + RUN_MAX_WAIT_MS;
        while (Date.now() < deadline) {
            await sleep(RUN_POLL_MS);
            const res = await authFetch(`/ai-lab/runs/${encodeURIComponent(runId)}`);
            if (res.status === 200) return res.json();
            if (res.status !== 202) throw new Error(`HTTP ${res.status}`);
        }
        return null;
    }

    async function runAction(path, body) {
        if (busy) return;
        busy = true;
        updateButtons();
        setMessage('Queued…', false, true);
        try {
            const res = await authFetch(path, { method: 'POST', body: JSON.stringify(body || {}) });
            const data = await res.json().catch(() => ({}));
            if (res.status !== 202) {
                setMessage(data.error || `Request failed (HTTP ${res.status}).`, true);
                return;
            }
            const result = await waitForRun(data.run_id);
            if (!result) {
                setMessage('No answer from the daemon within 60 seconds — check Status and RUNBOOK §9.', true);
            } else {
                setMessage(result.message || (result.ok ? 'Done.' : 'Failed.'), !result.ok);
            }
        } catch (err) {
            setMessage(`Request failed: ${err.message}`, true);
        } finally {
            busy = false;
            await loadStatus();
        }
    }

    wakeBtn.addEventListener('click', () => runAction('/ai-lab/wake'));

    // A fresh conversation in its own window; the server picks the folder
    newBtn.addEventListener('click', () => runAction('/ai-lab/new'));

    killBtn.addEventListener('click', () => {
        if (!confirm('Stop the Claude session? Any open conversation windows end immediately. Wait a couple of minutes before pressing Wake, or Remote Control may not start.')) return;
        runAction('/ai-lab/kill');
    });

    winTbody.addEventListener('click', event => {
        const btn = event.target.closest('button[data-window-id]');
        if (!btn || btn.disabled) return;
        const last = btn.dataset.last === 'true';
        const question = last
            ? `Close window ${btn.dataset.windowName}? It is the last one, so the whole Claude session stops. Wait a couple of minutes before pressing Wake, or Remote Control may not start.`
            : `Close window ${btn.dataset.windowName}? The Claude conversation in it ends now; the other windows keep running.`;
        if (!confirm(question)) return;
        runAction('/ai-lab/close', { window_id: btn.dataset.windowId });
    });

    tbody.addEventListener('click', event => {
        const btn = event.target.closest('button[data-session-id]');
        if (!btn || btn.disabled) return;
        runAction('/ai-lab/resume', { session_id: btn.dataset.sessionId });
    });

    // Don't poll while the tab is hidden; refresh as soon as it is shown again
    document.addEventListener('visibilitychange', () => {
        if (document.hidden) {
            stopPolling();
        } else {
            loadStatus();
            startPolling();
        }
    });

    loadStatus();
    startPolling();
}
