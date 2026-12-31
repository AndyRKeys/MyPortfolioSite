// ── Server status: scheduled jobs and storage (#606, #534)
// Stats page panels (loadJobs, loadStorage, loadSystem) and the dashboard warning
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
    'no-heartbeat':       'No heartbeat file (daemon old, never started, or cannot write it)',
    'not-running-1m':     'Not checked in for over a minute',
    'containers-down':    'Not all running and healthy',
    'stale-check':        'Last check over 15 minutes ago',
    'not-configured':     'AI Lab queue folder not mounted',
    'queue-stuck':        'A deploy request has waited over 30 minutes',
    'missing':            'No status file yet',
    'unreadable':         'Status file unreadable',
    'unreachable':        'Could not read the certificate',
    'expiring':           'Under 14 days left',
    'expired':            'Certificate has expired',
    'invalid':            'Certificate not valid for this site (browsers will warn)',
    'no-result-recorded': 'Result not recorded yet',
    'no-activity':        'Last run skipped: no git or PR activity',
    'settings-unreadable': 'Could not read the settings',
    'clock-skew':         'Clock mismatch',
    'no-queue':           'Deploy queue folder not mounted',
    'off':                'Switched off',
    'required-missing':   'A required setting is missing',
    'email-not-set':      'No email login set: login links cannot be sent',
    'partial':            'Some settings in a group are missing',
    'service-secret-reused': 'SERVICE_JWT_SECRET is the same as JWT_SECRET, so service tokens are refused',
    // Security (login alerts, #684)
    'alert-failed':       'Last login alert could not be sent (webhook and email both failed)',
    'webhook-failed':     'Webhook failed: the last login alert went by email instead',
    'webhook-invalid':    'SECURITY_WEBHOOK_URL is not usable (must be https, or http for a LAN host)',
    'no-channel':         'No way to send login alerts: set SECURITY_WEBHOOK_URL or email',
    'audit-unreadable':   'Could not read the audit log',
    // Trips mail check (#731)
    'stale-mail':         'Last run over 20 minutes ago',
    'mail-not-configured': 'Not configured: the Outlook token has no Mail.Read yet (RUNBOOK §16)',
    'token-refused':      'The Outlook token worked before and is now refused: re-run the token script (RUNBOOK §16)',
};

const SECURITY_ACTION_TEXT = { 'auth.login_failed': 'failed login', 'auth.login_blocked': 'blocked link request', 'auth.rate_limited': 'rate limit hit' };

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
            if (d.lastResult === 'saved') parts.push('Draft saved');
            if (d.error) parts.push(String(d.error));
            if (typeof d.time === 'string') parts.push(`Daily at ${d.time} UK`);
            if (d.source === 'env') parts.push('from AI_BLOG_SCHEDULE (not saved in the portal)');
            break;
        case 'routines':
            if (Number.isInteger(d.created)) parts.push(`${d.created} task${d.created === 1 ? '' : 's'} created`);
            if (Number.isInteger(d.checked)) parts.push(`${d.checked} active routine${d.checked === 1 ? '' : 's'} checked`);
            if (d.error) parts.push(String(d.error));
            if (typeof d.time === 'string') parts.push(`Daily at ${d.time} UK`);
            if (d.source === 'invalid') parts.push('WORKSPACE_ROUTINE_SCHEDULE not understood, using the default');
            break;
        case 'trips-mail':
            if (Number.isInteger(d.checked)) {
                const n = (v) => (Number.isInteger(v) ? v : 0);
                parts.push(`${n(d.checked)} new: ${n(d.imported)} imported, ${n(d.unreadable)} unreadable, ${n(d.duplicate)} duplicate, ${n(d.rejected)} rejected`);
            }
            break;
        case 'tls-cert':
        case 'dev-cert':
            if (d.step) parts.push(`failed at: ${d.step}`);
            if (d.code) parts.push(String(d.code));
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
        case 'security': {
            const n = (v) => (Number.isInteger(v) ? v : 0);
            parts.push(`Last 24 h: ${n(d.failed24h)} failed, ${n(d.blocked24h)} blocked, ${n(d.rateLimited24h)} rate limited`);
            if (d.lastAction) {
                const what = SECURITY_ACTION_TEXT[d.lastAction] || String(d.lastAction);
                parts.push(`last: ${what}${d.lastReason ? ` (${d.lastReason})` : ''}`);
            }
            // #549: push and the webhook send together; email is the fallback
            const channels = Array.isArray(d.channels) ? d.channels.map(String) : [];
            const primary = channels.filter((c) => c !== 'email');
            if (primary.length) parts.push(`alerts by ${primary.join(' + ')}${channels.includes('email') ? ', email fallback' : ''}`);
            else if (channels.includes('email')) parts.push('alerts by email only');
            if (d.pushError) parts.push(`push error: ${d.pushError}`);
            if (d.webhookError) parts.push(`webhook error: ${d.webhookError}`);
            if (d.lastSendAt) {
                const by = Array.isArray(d.lastSendDelivered) && d.lastSendDelivered.length ? d.lastSendDelivered.map(String).join(' + ') : d.lastSendChannel;
                parts.push(`last alert ${d.lastSendResult === 'sent' ? `sent by ${by}` : 'not sent'} ${formatWhen(d.lastSendAt)}`);
            }
            break;
        }
        case 'settings': {
            const names = (list) => (Array.isArray(list) ? list.map(String).join(', ') : '');
            if (d.missing?.length) parts.push(`missing: ${names(d.missing)}`);
            if (d.partial?.length) parts.push(`not set: ${names(d.partial)}`);
            if (d.email) parts.push(`email via ${d.email === 'outlook' ? 'Outlook' : 'SMTP'}`);
            if (d.optionalUnset?.length) parts.push(`optional, not set: ${names(d.optionalUnset)}`);
            break;
        }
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

// ── Stats page: Server (CPU, load, memory, swap, uptime)
function formatUptime(s) {
    const days = Math.floor(s / 86400);
    const hours = Math.floor((s % 86400) / 3600);
    const mins = Math.floor((s % 3600) / 60);
    if (days) return `${days} day${days === 1 ? '' : 's'} ${hours} h`;
    if (hours) return `${hours} h ${mins} min`;
    return `${mins} min`;
}

function renderMemory(memory) {
    const node = document.getElementById('system-memory');
    if (!node) return;
    if (!memory) { setText('system-memory', 'Could not read', true); return; }
    const meter = el('meter', {
        min: '0', max: '100', low: '80', high: '90', optimum: '0', value: String(memory.usedPercent),
        'aria-label': 'Server memory used',
    });
    node.classList.remove('hint');
    node.replaceChildren(meter, document.createTextNode(
        ` ${memory.usedPercent}% used · ${formatBytes(memory.availableBytes)} free of ${formatBytes(memory.totalBytes)}`));
}

export async function loadSystem() {
    if (!document.getElementById('system-card')) return;
    let v;
    try {
        v = await fetchJson('/stats/system');
    } catch {
        ['system-cpu', 'system-load', 'system-memory', 'system-swap', 'system-uptime'].forEach(id => setText(id, 'Failed to load', true));
        return;
    }
    const cpu = v.cpu;
    setText('system-cpu', cpu
        ? `${Number.isFinite(cpu.usedPercent) ? `${cpu.usedPercent}%` : '—'} · ${cpu.cores} cores` : 'Could not read', !cpu);
    const load = v.load;
    setText('system-load', load
        ? `${load.one} · ${load.five} · ${load.fifteen} (${load.perCore} per core)` : 'Could not read', !load);
    renderMemory(v.memory);
    const swap = v.swap;
    setText('system-swap', swap
        ? (swap.totalBytes ? `${swap.usedPercent}% used of ${formatBytes(swap.totalBytes)}` : 'None') : 'Could not read', !swap);
    const up = v.uptime;
    setText('system-uptime', up
        ? `${formatUptime(up.seconds)} · since ${formatWhen(up.bootedAt)}${up.recentBoot ? ' · restarted in the last 24 hours' : ''}`
        : 'Could not read', !up);
    document.getElementById('system-uptime')?.classList.toggle('system-recent-boot', Boolean(up?.recentBoot));
}

// ── Dashboard: warning when any job failed or the server is past a limit
// Never breaks the dashboard: a failed fetch leaves its part out.
const SYSTEM_ALERT_TEXT = { memory: 'Server memory', swap: 'Server swap', load: 'Server load' };

export async function initServerStatusAlert() {
    const box = document.getElementById('server-status-alert');
    if (!box) return;
    try {
        const [jobsView, systemView] = await Promise.all([
            fetchJson('/stats/jobs').catch(() => null),
            fetchJson('/stats/system').catch(() => null),
        ]);
        const failed = (jobsView?.jobs || []).filter(j => j.state === 'fail').map(j => String(j.label ?? j.id));
        for (const a of systemView?.alerts || []) if (SYSTEM_ALERT_TEXT[a]) failed.push(SYSTEM_ALERT_TEXT[a]);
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
