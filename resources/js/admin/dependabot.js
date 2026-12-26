import { authFetch } from './auth.js';
import { escapeHtml } from '../utils/html.js';
import { createMessenger } from '../utils/messenger.js';
import { formatRelativeDate } from '../utils/date.js';

// AI Lab Security alerts card (#695): the repo's open Dependabot alerts, from
// GET /api/ai-lab/dependabot. Every value from GitHub is escaped.

// ── Constants

const SEVERITIES = ['critical', 'high', 'medium', 'low', 'unknown'];

const SEVERITY_BADGE = {
    critical: 'activity-danger dependabot-critical',
    high:     'activity-danger',
    medium:   'activity-warn',
    low:      'activity-info',
    unknown:  'activity-info',
};

const SCOPE_TEXT = { runtime: 'Runtime', development: 'Development' };

const STATE_TEXT = {
    no_token:  'GITHUB_READ_TOKEN is not set, so alerts are not loaded. Set it to a token with "Dependabot alerts: read-only" (RUNBOOK §8).',
    no_access: 'The token cannot read Dependabot alerts. Give GITHUB_READ_TOKEN "Dependabot alerts: read-only", and check Dependabot alerts are on for the repo (RUNBOOK §8).',
    empty:     'No open Dependabot alerts.',
};

const setError = createMessenger('ai-lab-dependabot-error');

// ── Formatting

// A link only to GitHub itself: anything else is shown as plain text
function githubLink(url, text) {
    if (typeof url === 'string' && url.startsWith('https://github.com/')) {
        return `<a href="${escapeHtml(url)}" target="_blank" rel="noopener noreferrer">${escapeHtml(text)}</a>`;
    }
    return escapeHtml(text);
}

/** "1 critical · 2 medium", or "none open"; severities with no alerts are left out. */
export function countsText(counts = {}) {
    const parts = SEVERITIES.filter(s => counts[s] > 0).map(s => `${counts[s]} ${s}`);
    return parts.length ? parts.join(' · ') : 'none open';
}

function alertRow(a) {
    const severity = SEVERITIES.includes(a.severity) ? a.severity : 'unknown';
    const ids = [a.ghsaId, a.cveId].filter(Boolean).map(escapeHtml).join(' · ');
    return `
            <tr data-severity="${severity}">
                <td><span class="activity-badge ${SEVERITY_BADGE[severity]}">${escapeHtml(severity)}</span></td>
                <td>${escapeHtml(a.package || '—')}${a.ecosystem ? ` <span class="dependabot-sub">(${escapeHtml(a.ecosystem)})</span>` : ''}</td>
                <td>${escapeHtml(SCOPE_TEXT[a.scope] || '—')}</td>
                <td class="dependabot-manifest">${escapeHtml(a.manifest || '—')}</td>
                <td>${githubLink(a.url, a.summary || `Alert #${a.number}`)}${ids ? `<br><span class="dependabot-sub">${ids}</span>` : ''}</td>
                <td>${escapeHtml(a.fixedIn || 'no fix yet')}</td>
                <td class="activity-ts">${escapeHtml(a.createdAt ? formatRelativeDate(a.createdAt) : '')}</td>
            </tr>`;
}

// ── Card

export function initDependabot() {
    const countsEl   = document.getElementById('ai-lab-dependabot-counts');
    const metaEl     = document.getElementById('ai-lab-dependabot-meta');
    const refreshBtn = document.getElementById('ai-lab-dependabot-refresh');
    const stateEl    = document.getElementById('ai-lab-dependabot-state');
    const table      = document.getElementById('ai-lab-dependabot-table');
    const limitedEl  = document.getElementById('ai-lab-dependabot-limited');
    if (!countsEl || !metaEl || !refreshBtn || !stateEl || !table) return;

    function showState(text) {
        stateEl.textContent = text || '';
        stateEl.classList.toggle('hidden', !text);
    }

    function render(data) {
        const alerts = data.state === 'ok' && Array.isArray(data.alerts) ? data.alerts : [];
        metaEl.textContent = [
            data.repo || '',
            data.fetchedAt ? `checked ${new Date(data.fetchedAt).toLocaleString()}` : '',
        ].filter(Boolean).join(' · ');
        countsEl.textContent = data.state === 'ok' ? `— ${countsText(data.counts)}` : '';
        if (data.state === 'ok') showState(alerts.length ? '' : STATE_TEXT.empty);
        else showState(STATE_TEXT[data.state] || `Unexpected state: ${data.state}`);
        table.classList.toggle('hidden', alerts.length === 0);
        table.tBodies[0].innerHTML = alerts.map(alertRow).join('');
        limitedEl.classList.toggle('hidden', !(data.state === 'ok' && data.limited));
    }

    function fail(message, status) {
        setError(message, true);
        if (metaEl.textContent === 'Loading…') metaEl.textContent = '';
        console.warn('[ai-lab/dependabot] load failed', status);
    }

    // A plain GET: the server decides the repo, the token and the cache. Never throws,
    // so a GitHub problem cannot stop the rest of the page.
    async function load() {
        refreshBtn.disabled = true;
        let status = 0;
        try {
            const res = await authFetch('/ai-lab/dependabot');
            status = res.status;
            if (res.status === 401) {
                location.replace('/login/');
                return;
            }
            const data = await res.json().catch(() => ({}));
            if (!res.ok) {
                fail(data.error || `Could not load Dependabot alerts (HTTP ${res.status}).`, status);
                return;
            }
            setError('');
            render(data);
        } catch {
            fail('Could not load Dependabot alerts.', status);
        } finally {
            refreshBtn.disabled = false;
        }
    }

    refreshBtn.addEventListener('click', load);
    load();
}
