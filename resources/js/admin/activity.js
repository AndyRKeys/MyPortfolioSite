/**
 * Admin activity log (#155)
 *
 * Fetches recent audit log entries from GET /audit and renders them
 * in a filterable, auto-refreshable table in the admin activity page.
 */
import { authFetch } from './auth.js';
import { escapeHtml } from '../utils/html.js';

// ── Colour coding by action prefix ───────────────────────────────────────────

const ACTION_CLASS = {
  'auth.login':          'activity-success',
  'auth.login_failed':   'activity-danger',
  'auth.login_blocked':  'activity-danger',
  'auth.rate_limited':   'activity-warn',
  'post.create':         'activity-success',
  'post.publish':        'activity-success',
  'post.update':         'activity-info',
  'post.unpublish':      'activity-warn',
  'post.delete':         'activity-danger',
  'travel.create':       'activity-success',
  'travel.publish':      'activity-success',
  'travel.update':       'activity-info',
  'travel.unpublish':    'activity-warn',
  'travel.delete':       'activity-danger',
  'cv.upload':           'activity-info',
  'cv.delete':           'activity-danger',
  'deploy.start':        'activity-success',
  'deploy.rollback':     'activity-warn',
  'deploy.fetch':        'activity-info',
  'workspace.task.create':   'activity-success',
  'workspace.task.update':   'activity-info',
  'workspace.task.complete': 'activity-success',
  'workspace.task.reopen':   'activity-warn',
  'workspace.task.delete':   'activity-danger',
  'workspace.note.create':   'activity-success',
  'workspace.note.update':   'activity-info',
  'workspace.note.pin':      'activity-info',
  'workspace.note.unpin':    'activity-info',
  'workspace.note.delete':   'activity-danger',
  'workspace.snippet.create':  'activity-success',
  'workspace.snippet.update':  'activity-info',
  'workspace.snippet.delete':  'activity-danger',
  'workspace.bookmark.create': 'activity-success',
  'workspace.bookmark.update': 'activity-info',
  'workspace.bookmark.delete': 'activity-danger',
  'workspace.routine.create': 'activity-success',
  'workspace.routine.update': 'activity-info',
  'workspace.routine.pause':  'activity-info',
  'workspace.routine.resume': 'activity-info',
  'workspace.routine.run':    'activity-success',
  'workspace.routine.task':   'activity-success',
  'workspace.routine.delete': 'activity-danger',
  'workspace.tag.rename':    'activity-info',
  'workspace.tag.delete':    'activity-danger',
  'seed.add':                'activity-success',
  'seed.remove':             'activity-danger',
};

function actionClass(action) {
  return ACTION_CLASS[action] || 'activity-info';
}

// ── Icon by action prefix ────────────────────────────────────────────────────

const ACTION_ICON = {
  'auth.login':        '✓',
  'auth.login_failed': '✗',
  'auth.login_blocked': '⊘',
  'auth.rate_limited': '⏱',
  'post.create':       '+',
  'post.publish':      '▶',
  'post.update':       '✎',
  'post.unpublish':    '⏸',
  'post.delete':       '✗',
  'travel.create':     '+',
  'travel.publish':    '▶',
  'travel.update':     '✎',
  'travel.unpublish':  '⏸',
  'travel.delete':     '✗',
  'cv.upload':         '↑',
  'cv.delete':         '✗',
  'deploy.start':      '▶',
  'deploy.rollback':   '↩',
  'deploy.fetch':      '↓',
  'workspace.task.create':   '+',
  'workspace.task.update':   '✎',
  'workspace.task.complete': '✓',
  'workspace.task.reopen':   '↩',
  'workspace.task.delete':   '✗',
  'workspace.note.create':   '+',
  'workspace.note.update':   '✎',
  'workspace.note.pin':      '★',
  'workspace.note.unpin':    '☆',
  'workspace.note.delete':   '✗',
  'workspace.snippet.create':  '+',
  'workspace.snippet.update':  '✎',
  'workspace.snippet.delete':  '✗',
  'workspace.bookmark.create': '+',
  'workspace.bookmark.update': '✎',
  'workspace.bookmark.delete': '✗',
  'workspace.routine.create': '+',
  'workspace.routine.update': '✎',
  'workspace.routine.pause':  '⏸',
  'workspace.routine.resume': '▶',
  'workspace.routine.run':    '↻',
  'workspace.routine.task':   '↻',
  'workspace.routine.delete': '✗',
  'workspace.tag.rename':    '✎',
  'workspace.tag.delete':    '✗',
  'seed.add':                '+',
  'seed.remove':             '✗',
};

function actionIcon(action) {
  return ACTION_ICON[action] || '•';
}

// ── Relative time formatter ───────────────────────────────────────────────────

function relativeTime(dateStr) {
  const diff = Date.now() - new Date(dateStr).getTime();
  const s = Math.floor(diff / 1000);
  if (s < 60)          return `${s}s ago`;
  const m = Math.floor(s / 60);
  if (m < 60)          return `${m}m ago`;
  const h = Math.floor(m / 60);
  if (h < 24)          return `${h}h ago`;
  const d = Math.floor(h / 24);
  return `${d}d ago`;
}

function absoluteTime(dateStr) {
  return new Date(dateStr).toLocaleString('en-GB', {
    day: '2-digit', month: 'short', year: 'numeric',
    hour: '2-digit', minute: '2-digit',
  });
}

// ── Detail summary ────────────────────────────────────────────────────────────

// Login security events (#684): method, reason, masked email or limiter, and the IP
function authSummary(r) {
  const d = r.detail || {};
  // email_full (#549): a blocked request's submitted address, for the owner's review; escaped below
  const submitted = typeof d.email_full === 'string' && d.email_full ? `submitted ${d.email_full}` : null;
  const parts = [d.method, d.reason, d.email, submitted, d.limiter && `limit ${d.limiter}`, d.browser, r.ip && `IP ${r.ip}`]
    .filter((v) => typeof v === 'string' && v);
  return parts.length ? escapeHtml(parts.join(' · ')) : '';
}

function detailSummary(detail, r = {}) {
  if (typeof r.action === 'string' && r.action.startsWith('auth.')) return authSummary(r);
  if (!detail) return '';
  if (detail.title) return escapeHtml(detail.title);
  if (detail.sha)   return escapeHtml(detail.sha.slice(0, 8));
  if (detail.env)   return escapeHtml(detail.env);
  // Sample data (#616): seed.add / seed.remove
  if (typeof detail.added === 'number') return escapeHtml(`added ${detail.added}, ${detail.skipped ?? 0} already there`);
  if (typeof detail.removed?.total === 'number') {
    return escapeHtml(`removed ${detail.removed.total}${detail.kind === 'older-copies' ? ' older copies' : ''}`);
  }
  return '';
}

// A script's service token has no user: name its scope (service:test-runner, #615)
function actorLabel(r) {
  if (r.username) return r.username;
  if (typeof r.detail?.actor === 'string' && r.detail.actor) return r.detail.actor;
  return '—';
}

// ── Render ────────────────────────────────────────────────────────────────────

function renderRows(rows) {
  if (!rows.length) {
    return '<tr><td colspan="5" class="activity-empty">No activity recorded yet.</td></tr>';
  }
  return rows.map(r => {
    const cls     = actionClass(r.action);
    const icon    = actionIcon(r.action);
    const rel     = relativeTime(r.created_at);
    const abs     = absoluteTime(r.created_at);
    const detail  = detailSummary(r.detail, r);
    const entity  = r.entity_type ? escapeHtml(r.entity_type) : '';
    return `<tr class="${escapeHtml(cls)}">
      <td class="activity-ts" title="${escapeHtml(abs)}">${escapeHtml(rel)}</td>
      <td class="activity-action"><span class="activity-badge ${escapeHtml(cls)}" title="${escapeHtml(r.action)}"><span aria-hidden="true">${escapeHtml(icon)}</span>${escapeHtml(r.action)}</span></td>
      <td class="activity-entity">${entity}</td>
      <td class="activity-detail">${detail}</td>
      <td class="activity-user">${escapeHtml(actorLabel(r))}</td>
    </tr>`;
  }).join('');
}

// ── Load ──────────────────────────────────────────────────────────────────────

let _currentType   = 'all';
let _refreshTimer  = null;

async function loadActivity(type = _currentType) {
  _currentType = type;
  const tbody = document.getElementById('activity-tbody');
  if (!tbody) return;

  try {
    const qs  = new URLSearchParams({ limit: '50' });
    if (type !== 'all') qs.set('type', type);
    const res = await authFetch(`/audit?${qs}`);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const rows = await res.json();
    tbody.innerHTML = renderRows(rows);
  } catch {
    if (tbody) tbody.innerHTML = '<tr><td colspan="5" class="activity-empty" style="color:var(--color-error)">Failed to load activity log.</td></tr>';
  }
}

// ── Init ──────────────────────────────────────────────────────────────────────

export function initActivity() {
  const container = document.getElementById('activity-log');
  if (!container) return;

  // Filter buttons
  container.querySelectorAll('[data-activity-filter]').forEach(btn => {
    btn.addEventListener('click', () => {
      container.querySelectorAll('[data-activity-filter]').forEach(b => b.classList.remove('active'));
      btn.classList.add('active');
      loadActivity(btn.dataset.activityFilter);
    });
  });

  // Refresh button
  const refreshBtn = document.getElementById('activity-refresh');
  if (refreshBtn) {
    refreshBtn.addEventListener('click', () => loadActivity());
  }

  // Auto-refresh every 60 s
  if (_refreshTimer) clearInterval(_refreshTimer);
  _refreshTimer = setInterval(() => loadActivity(), 60_000);

  loadActivity();
}
