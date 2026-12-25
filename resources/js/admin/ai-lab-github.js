import { authFetch } from './auth.js';
import { escapeHtml } from '../utils/html.js';
import { createMessenger } from '../utils/messenger.js';
import { formatRelativeDate } from '../utils/date.js';

// ── Constants ─────────────────────────────────────────────────────────────────

const NO_TOKEN_NOTE = 'no token: 60 requests an hour shared with the homepage widget, refreshed every 10 minutes (set GITHUB_READ_TOKEN)';

const ISSUE_PAGE = 50; // AI_LAB_GITHUB_ISSUE_LIMIT on the server

const CHECKS_TEXT = { success: 'Passing', failure: 'Failing', pending: 'Running', none: 'No checks' };
const REVIEW_TEXT = { approved: 'Approved', changes_requested: 'Changes requested', commented: 'Commented', none: 'No review' };

const setError = createMessenger('ai-lab-github-error');

// ── Formatting ────────────────────────────────────────────────────────────────

// Minutes and hours for the view's age; whole days come from the shared helper
function formatAge(iso) {
    const minutes = Math.floor((Date.now() - new Date(iso).getTime()) / 60000);
    if (!Number.isFinite(minutes)) return '';
    if (minutes < 1) return 'just now';
    if (minutes < 60) return `${minutes} ${minutes === 1 ? 'minute' : 'minutes'} ago`;
    const hours = Math.floor(minutes / 60);
    if (hours < 24) return `${hours} ${hours === 1 ? 'hour' : 'hours'} ago`;
    return formatRelativeDate(iso);
}

// A link only to GitHub itself: anything else is shown as plain text
function githubLink(url, text) {
    if (typeof url === 'string' && url.startsWith('https://github.com/')) {
        return `<a href="${escapeHtml(url)}" target="_blank" rel="noopener noreferrer">${escapeHtml(text)}</a>`;
    }
    return escapeHtml(text);
}

function mergeText(pr) {
    // Past the detail limit nothing was asked, so there is nothing to wait for
    if (pr.checks === null && pr.review === null && pr.mergeable === null) return '—';
    // GitHub reports branch protection as mergeable: true with state 'blocked'
    if (pr.mergeableState === 'blocked') return 'Blocked';
    if (pr.mergeable === true) return 'Ready';
    if (pr.mergeable === false) return 'Conflicts';
    return 'Checking…';
}

function updatedText(iso) {
    return iso ? formatRelativeDate(iso) : '';
}

// ── Card ──────────────────────────────────────────────────────────────────────

export function initAiLabGithub() {
    const metaEl       = document.getElementById('ai-lab-github-meta');
    const refreshBtn   = document.getElementById('ai-lab-github-refresh');
    const issuesTitle  = document.getElementById('ai-lab-github-issues-title');
    const issuesTable  = document.getElementById('ai-lab-github-issues');
    const issuesEmpty  = document.getElementById('ai-lab-github-issues-empty');
    const pullsTitle   = document.getElementById('ai-lab-github-pulls-title');
    const pullsTable   = document.getElementById('ai-lab-github-pulls');
    const pullsEmpty   = document.getElementById('ai-lab-github-pulls-empty');
    const limitedEl    = document.getElementById('ai-lab-github-limited');
    if (!metaEl || !refreshBtn || !issuesTable || !pullsTable) return;

    // A full page from GitHub is the newest 50, not the total
    function renderIssues(issues, limited) {
        issuesTitle.textContent = limited ? `Open issues (latest ${ISSUE_PAGE})` : `Open issues (${issues.length})`;
        issuesTable.classList.toggle('hidden', issues.length === 0);
        issuesEmpty.classList.toggle('hidden', issues.length !== 0);
        issuesTable.tBodies[0].innerHTML = issues.map(i => `
            <tr>
                <td>${githubLink(i.url, `#${i.number}`)}</td>
                <td>${githubLink(i.url, i.title)}</td>
                <td>${(i.labels || []).map(escapeHtml).join(', ')}</td>
                <td>${escapeHtml(i.assignee || '—')}</td>
                <td class="activity-ts">${escapeHtml(updatedText(i.updatedAt))}</td>
            </tr>`).join('');
    }

    function renderPulls(pulls) {
        pullsTitle.textContent = `Open pull requests (${pulls.length})`;
        pullsTable.classList.toggle('hidden', pulls.length === 0);
        pullsEmpty.classList.toggle('hidden', pulls.length !== 0);
        pullsTable.tBodies[0].innerHTML = pulls.map(p => `
            <tr>
                <td>${githubLink(p.url, `#${p.number}`)}</td>
                <td>${githubLink(p.url, p.title)}${p.draft ? ' (draft)' : ''}</td>
                <td>${escapeHtml(p.branch)}</td>
                <td>${escapeHtml(CHECKS_TEXT[p.checks] || '—')}</td>
                <td>${escapeHtml(REVIEW_TEXT[p.review] || '—')}</td>
                <td>${escapeHtml(mergeText(p))}</td>
                <td class="activity-ts">${escapeHtml(updatedText(p.updatedAt))}</td>
            </tr>`).join('');
    }

    function render(data) {
        const age = data.fetchedAt ? formatAge(data.fetchedAt) : '';
        metaEl.textContent = [
            data.repo || '',
            age ? `updated ${age}` : '',
            data.authenticated ? '' : NO_TOKEN_NOTE,
        ].filter(Boolean).join(' · ');
        renderIssues(Array.isArray(data.issues) ? data.issues : [], Boolean(data.issuesLimited));
        renderPulls(Array.isArray(data.pulls) ? data.pulls : []);
        limitedEl.classList.toggle('hidden', !data.detailsLimited);
    }

    function fail(message, status) {
        setError(message, true);
        if (metaEl.textContent === 'Loading…') metaEl.textContent = '';
        console.warn('[ai-lab/github] load failed', status);
    }

    // A plain GET: the server decides the repo and the cache. Never throws, so a GitHub
    // problem cannot stop the rest of the page.
    async function load() {
        refreshBtn.disabled = true;
        let status = 0;
        try {
            const res = await authFetch('/ai-lab/github');
            status = res.status;
            if (res.status === 401) {
                location.replace('/login/');
                return;
            }
            const data = await res.json().catch(() => ({}));
            if (!res.ok) {
                fail(data.error || `Could not load GitHub (HTTP ${res.status}).`, status);
                return;
            }
            setError('');
            render(data);
        } catch {
            fail('Could not load GitHub.', status);
        } finally {
            refreshBtn.disabled = false;
        }
    }

    refreshBtn.addEventListener('click', load);
    load();
}
