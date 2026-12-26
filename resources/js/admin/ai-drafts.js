// ── Nightly AI drafts card on the AI Dev Blog page (#605)
// GET / PUT /api/ai-blog/schedule: the switch, the daily time (UK), the next
// run and how the last one ended. Every value from the API is set as text.
// Draft now (#696): POST /api/ai-blog/schedule/run-now starts the same job at
// once (202), then the card polls GET /schedule until running is false.
import { authFetch } from './auth.js';
import { createMessenger } from '../utils/messenger.js';
import { editAiBlogEntry, reloadAiBlogList } from './ai-blog.js';

const setMessage = createMessenger('ai-drafts-message');

const POLL_MS = 5000;
const POLL_LIMIT_MS = 15 * 60 * 1000; // past the worst case: fetch + GitHub + Ollama + Anthropic timeouts
let polling = false;

const LAST_RESULT_TEXT = {
    'saved':               'draft saved',
    'no-activity':         'skipped, no git or PR activity',
    'off':                 'skipped, switched off',
    'failed':              'failed',
    'settings-unreadable': 'skipped, could not read the settings',
};

function formatUk(iso) {
    const d = new Date(iso);
    if (!iso || Number.isNaN(d.getTime())) return '—';
    return d.toLocaleString('en-GB', {
        timeZone: 'Europe/London', weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit',
    });
}

function setText(id, text) {
    const node = document.getElementById(id);
    if (node) node.textContent = text;
}

function setDisabled(disabled) {
    for (const id of ['ai-drafts-enabled', 'ai-drafts-time', 'ai-drafts-save-btn']) {
        document.getElementById(id).disabled = disabled;
    }
}

// ── Draft now (#696)

function setRunResult(text, kind = '') {
    const node = document.getElementById('ai-drafts-run-result');
    if (!node) return;
    node.replaceChildren(document.createTextNode(text));
    node.dataset.state = kind;
    node.style.color = kind === 'error' ? 'var(--color-error)' : '';
}

// The card's result line for a finished run, with an Edit button for a saved draft
function showRunOutcome(last) {
    if (!last || typeof last.result !== 'string') {
        setRunResult('Finished — no result was recorded. Check the backend logs for [ai-drafts].', 'error');
        return;
    }
    if (last.result === 'saved') {
        setRunResult('Draft saved. ', 'saved');
        if (last.draftId !== undefined && last.draftId !== null) {
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.className = 'btn-small';
            btn.id = 'ai-drafts-run-edit';
            btn.textContent = 'Edit draft';
            btn.addEventListener('click', () => editAiBlogEntry(last.draftId));
            document.getElementById('ai-drafts-run-result').append(btn);
        }
        reloadAiBlogList();
    } else if (last.result === 'no-activity') {
        setRunResult('Skipped: no git or PR activity since the last run, so no draft.', 'skipped');
    } else {
        const words = LAST_RESULT_TEXT[last.result] || String(last.result);
        const error = last.error ? `: ${String(last.error)}` : '';
        setRunResult(`Failed — ${words}${error}`, 'error');
    }
}

function setRunButton(running) {
    const btn = document.getElementById('ai-drafts-run-btn');
    if (!btn) return;
    btn.disabled = running;
    btn.textContent = running ? 'Drafting…' : 'Draft now';
}

// Poll GET /schedule until the run is over, then show how it ended
async function pollRun(startedAtMs) {
    if (polling) return;
    polling = true;
    setRunButton(true);
    const start = Date.now();
    try {
        while (Date.now() - start < POLL_LIMIT_MS) {
            const secs = Math.floor((Date.now() - start) / 1000);
            setRunResult(`Drafting… (${secs}s) — collecting commits and PRs, then writing with Ollama. This can take a few minutes.`, 'running');
            await new Promise((r) => setTimeout(r, POLL_MS));
            let view;
            try {
                const res = await authFetch('/ai-blog/schedule');
                if (!res.ok) continue;
                view = await res.json();
            } catch {
                continue;
            }
            if (view.running) continue;
            renderDrafts(view);
            const last = view.lastRun;
            const lastAt = last ? Date.parse(last.at) : NaN;
            showRunOutcome(Number.isNaN(lastAt) || lastAt + 1000 < startedAtMs ? null : last);
            return;
        }
        setRunResult('Still running after 15 minutes — check the backend logs for [ai-drafts].', 'error');
    } finally {
        polling = false;
        setRunButton(false);
    }
}

async function draftNow() {
    setRunButton(true);
    setRunResult('Starting…', 'running');
    try {
        const res = await authFetch('/ai-blog/schedule/run-now', { method: 'POST' });
        const data = await res.json().catch(() => ({}));
        if (res.status === 409) {
            setRunResult(data.error || 'A drafts run is already in progress.', 'busy');
            setRunButton(false);
            return;
        }
        if (res.status !== 202) throw new Error(data.error || `HTTP ${res.status}`);
        const startedAtMs = Date.parse(data.startedAt);
        pollRun(Number.isNaN(startedAtMs) ? Date.now() : startedAtMs);
    } catch (err) {
        setRunResult(`Could not start: ${err.message || 'request failed'}`, 'error');
        setRunButton(false);
    }
}

// Fill the card from a GET or PUT response
export function renderDrafts(view) {
    document.getElementById('ai-drafts-enabled').checked = view.enabled === true;
    document.getElementById('ai-drafts-time').value = typeof view.time === 'string' ? view.time : '';

    setText('ai-drafts-next', view.enabled
        ? `Next run: ${view.nextRunAt ? formatUk(view.nextRunAt) : '—'} (UK time)`
        : 'Switched off: no drafts will be generated. Generate with AI below still works.');

    const last = view.lastRun;
    if (last && typeof last.result === 'string') {
        const words = LAST_RESULT_TEXT[last.result] || String(last.result);
        const error = last.result === 'failed' && last.error ? ` (${String(last.error)})` : '';
        setText('ai-drafts-last', `Last run: ${formatUk(last.at)}, ${words}${error}`);
        document.getElementById('ai-drafts-last').style.color =
            last.result === 'failed' || last.result === 'settings-unreadable' ? 'var(--color-error)' : '';
    } else {
        setText('ai-drafts-last', 'Last run: none recorded yet');
        document.getElementById('ai-drafts-last').style.color = '';
    }

    setText('ai-drafts-source', view.source === 'env'
        ? 'Not saved here yet: using AI_BLOG_SCHEDULE from the server .env. Once you save, these settings always win.'
        : 'Saved here: AI_BLOG_SCHEDULE in the server .env is ignored.');
}

async function loadDrafts() {
    try {
        const res = await authFetch('/ai-blog/schedule');
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const view = await res.json();
        renderDrafts(view);
        setDisabled(false);
        setRunButton(false);
        // A run started earlier (timer or another tab) is still going
        if (view.running === true) pollRun(0);
    } catch {
        setText('ai-drafts-next', '');
        setMessage('Could not load the nightly drafts settings.', true);
    }
}

async function saveDrafts(event) {
    event.preventDefault();
    const enabled = document.getElementById('ai-drafts-enabled').checked;
    const time = document.getElementById('ai-drafts-time').value;
    if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) {
        setMessage('Choose a time, for example 23:59.', true);
        return;
    }
    setDisabled(true);
    setMessage('Saving…', false, true);
    try {
        const res = await authFetch('/ai-blog/schedule', {
            method: 'PUT',
            body: JSON.stringify({ enabled, time }),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || 'Save failed');
        renderDrafts(data);
        setMessage(enabled ? `Saved: nightly drafts on at ${time} UK time.` : 'Saved: nightly drafts off.');
    } catch (err) {
        setMessage(err.message || 'Could not save the nightly drafts settings.', true);
    } finally {
        setDisabled(false);
    }
}

export function initAiDrafts() {
    if (!document.getElementById('ai-drafts-form')) return;
    document.getElementById('ai-drafts-form').addEventListener('submit', saveDrafts);
    document.getElementById('ai-drafts-run-btn')?.addEventListener('click', draftNow);
    loadDrafts();
}
