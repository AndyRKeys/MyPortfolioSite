// ── Server status: scheduled jobs and storage (#606, #534)
// Stats page panels (loadJobs, loadStorage) and the dashboard warning
// (initServerStatusAlert). Every value from the API is set as text, never HTML.
import { authFetch } from './auth.js';
import { el } from '../utils/dom.js';
import { formatBytes } from '../utils/format.js';

const STATE_TEXT = { ok: 'OK', fail: 'Failed', unknown: 'No information', off: 'Off' };

// Reason codes from GET /stats/jobs in plain words ('ok' says nothing extra)
const REASON_TEXT = {
    'failed':             'Last run failed',
    'stale':              'Last run over 26 hours ago',
    'not-running':        'Not checked in for over 5 minutes',
    'not-running-1m':     'Not checked in for over a minute',
    'containers-down':    'Not all running and healthy',
    'stale-check':        'Last check over 15 minutes ago',
    'not-configured':     'AI Lab queue folder not mounted',
    'queue-stuck':        'A deploy request has waited over 30 minutes',
    'missing':            'No status file yet',
    'unreadable':         'Status file unreadable',
    'unreachable':        'Could not read the certificate',
    'expiring':           'Under 14 days left',
    'no-result-recorded': 'Result not recorded yet',
    'clock-skew':         'Clock mismatch',
    'no-queue':           'Deploy queue folder not mounted',
    'off':                'Switched off',
};

function formatWhen(iso) {
    const d = new Date(iso);
    if (!iso || Number.isNaN(d.getTime())) return '—';
    return d.toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
}

const seconds = (s) => (s < 120 ? `${s} s` : `${Math.round(s / 60)} min`);

// The Details column: the reason in words, then what the job reported
function jobDetails(job) {
    const d = job.details || {};
    const parts = [];
    if (REASON_TEXT[job.reason]) parts.push(REASON_TEXT[job.reason]);
    switch (job.id) {
        case 'backup':
            if (d.failedParts) parts.push(`failed: ${d.failedParts}`);
            if (Number.isFinite(d.dbBytes)) parts.push(`DB ${formatBytes(d.dbBytes)}`);
            if (Number.isFinite(d.uploadsBytes)) {
                const files = Number.isFinite(d.uploadsFiles) ? ` (${d.uploadsFiles.toLocaleString('en-GB')} files)` : '';
                parts.push(`uploads ${formatBytes(d.uploadsBytes)}${files}`);
            }
            if (d.note) parts.push(d.note);
            break;
        case 'ai-drafts':
            if (d.schedule) parts.push(`Schedule ${d.schedule}`);
            break;
        case 'tls-cert':
        case 'dev-cert':
            if (d.step) parts.push(`failed at: ${d.step}`);
            if (Number.isInteger(d.daysLeft)) parts.push(`${d.daysLeft} days left`);
            break;
        case 'deploy-daemon':
            if (Number.isFinite(d.heartbeatAgeSeconds)) parts.push(`Checked in ${seconds(d.heartbeatAgeSeconds)} ago`);
            if (Number.isFinite(d.queued)) {
                parts.push(d.queued === 0 ? 'queue empty'
                    : `${d.queued} queued, oldest ${seconds(d.oldestQueuedSeconds ?? 0)}`);
            }
            break;
        case 'containers':
            if (Number.isInteger(d.total) && Number.isInteger(d.running)) parts.push(`${d.running} of ${d.total} running and healthy`);
            if (d.problems) parts.push(d.problems);
            break;
        case 'ai-lab':
            if (Number.isFinite(d.heartbeatAgeSeconds)) parts.push(`Checked in ${seconds(d.heartbeatAgeSeconds)} ago`);
            if (typeof d.sessionRunning === 'boolean') {
                parts.push(d.sessionRunning ? `Claude running (${d.windows ?? 0} windows)` : 'Claude stopped');
            }
            break;
        default:
            break;
    }
    return parts.join(' · ');
}

function jobRow(job) {
    const state = STATE_TEXT[job.state] ? job.state : 'unknown';
    const tr = el('tr', { 'data-job': String(job.id) });
    tr.appendChild(el('td', { textContent: String(job.label ?? job.id) }));
    const badgeCell = el('td');
    badgeCell.appendChild(el('span', { className: `job-state job-state-${state}`, textContent: STATE_TEXT[state] }));
    tr.appendChild(badgeCell);
    tr.appendChild(el('td', { textContent: jobDetails(job) }));
    tr.appendChild(el('td', { textContent: job.lastRunAt ? formatWhen(job.lastRunAt) : '—' }));
    return tr;
}

function messageRow(text, isError) {
    const tr = el('tr');
    tr.appendChild(el('td', { colspan: '4', className: 'hint', textContent: text }));
    if (isError) tr.firstChild.style.color = 'var(--color-error)';
    return tr;
}

async function fetchJson(path) {
    const res = await authFetch(path);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
}

// ── Stats page: Scheduled jobs
export async function loadJobs() {
    const body = document.querySelector('#jobs-table tbody');
    if (!body) return;
    try {
        const view = await fetchJson('/stats/jobs');
        const jobs = Array.isArray(view.jobs) ? view.jobs : [];
        body.replaceChildren(...(jobs.length ? jobs.map(jobRow) : [messageRow('No jobs reported.')]));
    } catch {
        body.replaceChildren(messageRow('Failed to load job status.', true));
    }
}

// ── Stats page: Storage
function setText(id, text, muted = false) {
    const node = document.getElementById(id);
    if (!node) return;
    node.textContent = text;
    node.classList.toggle('hint', muted);
}

function renderDisk(disk) {
    const node = document.getElementById('storage-disk');
    if (!node) return;
    if (!disk) { setText('storage-disk', 'Could not read', true); return; }
    const meter = el('meter', {
        min: '0', max: '100', low: '80', high: '90', optimum: '0', value: String(disk.usedPercent),
        'aria-label': 'Server disk used',
    });
    node.classList.remove('hint');
    node.replaceChildren(meter, document.createTextNode(
        ` ${disk.usedPercent}% used · ${formatBytes(disk.freeBytes)} free of ${formatBytes(disk.totalBytes)}`));
}

export async function loadStorage() {
    if (!document.getElementById('storage-card')) return;
    let view;
    try {
        view = await fetchJson('/stats/storage');
    } catch {
        ['storage-disk', 'storage-database', 'storage-uploads', 'storage-backups'].forEach(id => setText(id, 'Failed to load', true));
        return;
    }
    renderDisk(view.disk);
    setText('storage-database', view.database
        ? `${view.database.name} · ${formatBytes(view.database.bytes)}` : 'Could not read', !view.database);
    if (view.uploads) {
        const skipped = view.uploads.skipped ? ` · ${view.uploads.skipped} unreadable, not counted` : '';
        setText('storage-uploads', `${formatBytes(view.uploads.bytes)} · ${view.uploads.files.toLocaleString('en-GB')} files${skipped}`);
    } else {
        setText('storage-uploads', 'Could not read', true);
    }
    const b = view.backups;
    const when = b && (b.lastRunFailed
        ? `last run failed ${formatWhen(b.lastRunAt)}`
        : `latest ${formatWhen(b.latestAt)}`);
    setText('storage-backups', b
        ? `${formatBytes(b.bytes)} · ${b.files ?? '—'} files · ${when} · ${formatBytes(b.diskFreeBytes)} free`
        : (view.errors?.includes('backups') ? 'Status file unreadable' : 'No information yet (written by the 02:00 prod backup)'), !b);
    const note = document.getElementById('storage-note');
    if (note) note.textContent = view.cached ? `Figures from ${formatWhen(view.generatedAt)}; refreshed every 5 minutes.` : '';
}

// ── Dashboard: warning when any job failed
// Never breaks the dashboard: a failed fetch leaves the warning hidden.
export async function initServerStatusAlert() {
    const box = document.getElementById('server-status-alert');
    if (!box) return;
    try {
        const view = await fetchJson('/stats/jobs');
        const failed = (view.jobs || []).filter(j => j.state === 'fail').map(j => String(j.label ?? j.id));
        if (!failed.length) { box.hidden = true; return; }
        box.replaceChildren(
            document.createTextNode(`Something needs attention: ${failed.join(', ')}. `),
            el('a', { href: '/admin/stats.html', textContent: 'See Stats' }),
        );
        box.hidden = false;
    } catch {
        box.hidden = true;
    }
}
