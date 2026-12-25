// ── Nightly AI drafts card on the AI Dev Blog page (#605)
// GET / PUT /api/ai-blog/schedule: the switch, the daily time (UK), the next
// run and how the last one ended. Every value from the API is set as text.
import { authFetch } from './auth.js';
import { createMessenger } from '../utils/messenger.js';

const setMessage = createMessenger('ai-drafts-message');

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
        renderDrafts(await res.json());
        setDisabled(false);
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
    loadDrafts();
}
