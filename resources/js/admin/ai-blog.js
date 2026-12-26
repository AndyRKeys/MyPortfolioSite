import { authFetch, todayIso } from './auth.js';
import { escapeHtml } from '../utils/html.js';
import { markdownToPlainText } from '../utils/format.js';
import { createMessenger } from '../utils/messenger.js';

// ── Entry body template ───────────────────────────────────────────────────────

const ENTRY_TEMPLATE = `_One-line summary of today's session._

## What we worked on

Brief description of the issue or feature tackled this session.

## What we built

- Key change one
- Key change two
- Key change three

## What broke / what was tricky

Honest note about any obstacles, wrong turns, or surprising complexity.

## What we learned

Any insight worth capturing — about the codebase, the tools, or the process.

## Next up

What's queued for the next session.
`;

// ── Helpers ───────────────────────────────────────────────────────────────────

const setMessage    = createMessenger('ai-blog-message');
const setGenMessage = createMessenger('ai-blog-gen-message');

function clearForm() {
    document.getElementById('ai-blog-edit-id').value = '';
    document.getElementById('ai-blog-title').value = '';
    document.getElementById('ai-blog-body').value = '';
    document.getElementById('ai-blog-date').value = todayIso();
    document.getElementById('ai-blog-cancel-btn').classList.add('hidden');
    setMessage('');
}

function buildRow(entry) {
    const div = document.createElement('div');
    div.className = 'saved-memory-row';

    const info = document.createElement('div');
    info.className = 'saved-memory-info ai-blog-row-info';
    const statusLabel = entry.published_at
        ? '<span class="post-status published">Published</span>'
        : '<span class="post-status draft">Draft</span>';
    info.innerHTML = '<strong>' + escapeHtml(entry.title) + '</strong> ' + statusLabel;
    const dateSpan = document.createElement('span');
    dateSpan.className = 'saved-memory-date';
    dateSpan.textContent = ' · ' + new Date(entry.created_at).toLocaleDateString();
    info.append(dateSpan);

    // Plain-text preview of the excerpt, so drafts don't look empty (#682).
    // textContent only: the excerpt is raw Markdown from the model.
    const previewText = markdownToPlainText(entry.excerpt);
    if (previewText) {
        const preview = document.createElement('p');
        preview.className = 'ai-blog-preview';
        preview.textContent = previewText;
        info.append(preview);
    }

    const actions = document.createElement('div');
    actions.className = 'post-admin-actions';

    const editBtn = document.createElement('button');
    editBtn.type = 'button';
    editBtn.className = 'btn-small';
    editBtn.textContent = 'Edit';
    editBtn.addEventListener('click', () => loadForEdit(entry));

    const toggleBtn = document.createElement('button');
    toggleBtn.type = 'button';
    toggleBtn.className = 'btn-small';
    toggleBtn.textContent = entry.published_at ? 'Unpublish' : 'Publish';
    toggleBtn.addEventListener('click', () => togglePublish(entry));

    const delBtn = document.createElement('button');
    delBtn.type = 'button';
    delBtn.className = 'btn-small btn-danger';
    delBtn.textContent = 'Delete';
    delBtn.addEventListener('click', () => deleteEntry(entry.id));

    actions.append(editBtn, toggleBtn, delBtn);
    div.append(info, actions);
    return div;
}

// ── Data operations ───────────────────────────────────────────────────────────

/** Reload the All entries list (used by the Draft now card, #696). */
export async function reloadAiBlogList() {
    await loadAll();
}

/** Open the entry with this id in the form (Draft now's "Edit draft", #696). */
export async function editAiBlogEntry(id) {
    try {
        const r = await authFetch(`/ai-blog/admin/${encodeURIComponent(id)}`);
        if (!r.ok) throw new Error();
        await loadForEdit(await r.json());
    } catch {
        setMessage('Could not open that draft — find it under All entries.', true);
    }
}

async function loadAll() {
    const list = document.getElementById('ai-blog-admin-list');
    list.innerHTML = '<p class="hint">Loading…</p>';
    try {
        const res = await authFetch('/ai-blog/all');
        if (!res.ok) throw new Error();
        const entries = await res.json();
        if (!entries.length) { list.innerHTML = '<p class="hint">No entries yet.</p>'; return; }
        list.innerHTML = '';
        entries.forEach(e => list.append(buildRow(e)));
    } catch {
        list.innerHTML = '<p class="hint" style="color:var(--color-error)">Failed to load entries.</p>';
    }
}

async function loadForEdit(entry) {
    document.getElementById('ai-blog-edit-id').value = entry.id;
    document.getElementById('ai-blog-title').value = entry.title;
    document.getElementById('ai-blog-cancel-btn').classList.remove('hidden');
    setMessage('Editing: ' + entry.title);
    document.getElementById('ai-blog-title').scrollIntoView({ behavior: 'smooth' });

    try {
        const r = await authFetch(`/ai-blog/admin/${entry.id}`);
        if (!r.ok) throw new Error();
        const full = await r.json();
        document.getElementById('ai-blog-body').value = full.body_markdown || '';
        document.getElementById('ai-blog-date').value = full.post_date ? String(full.post_date).slice(0, 10) : todayIso();
    } catch {
        setMessage('Failed to load entry body — please try again.', true);
    }
}

async function togglePublish(entry) {
    try {
        const res = await authFetch(`/ai-blog/${entry.id}`, {
            method: 'PUT',
            // Omit body_markdown: the list endpoint only returns an excerpt, so
            // sending it here would wipe the stored body. The backend COALESCEs
            // the missing field to the existing value (#522 H1).
            body: JSON.stringify({
                title:         entry.title,
                post_date:     entry.post_date ? String(entry.post_date).slice(0, 10) : null,
                publish:       !entry.published_at,
            }),
        });
        if (!res.ok) throw new Error();
        await loadAll();
    } catch {
        alert('Failed to update entry.');
    }
}

async function deleteEntry(id) {
    if (!confirm('Delete this entry? This cannot be undone.')) return;
    try {
        const res = await authFetch(`/ai-blog/${id}`, { method: 'DELETE' });
        if (!res.ok) throw new Error();
        clearForm();
        await loadAll();
    } catch {
        alert('Failed to delete entry.');
    }
}

// ── Generate with AI (#703) ───────────────────────────────────────────────────
// POST /ai-blog/generate answers 202 { jobId } at once and the draft is made in
// the background (it can take minutes: longer than nginx waits for one reply);
// the page polls GET /ai-blog/generate/:jobId until it is done or failed.

const GEN_POLL_MS = 3000;
// Past the worst case: git fetch 30 s + Ollama 150 s + Anthropic 150 s
const GEN_POLL_LIMIT_MS = 6 * 60 * 1000;
const GEN_NOT_CONFIGURED = 'AI generation not configured (ANTHROPIC_API_KEY not set).';

function genFailureMessage(code, reason) {
    if (code === 503) return GEN_NOT_CONFIGURED;
    return reason ? `Generation failed — ${reason}` : 'Generation failed — try again.';
}

async function generateDraft() {
    const genBtn  = document.getElementById('ai-blog-gen-btn');
    const context = document.getElementById('ai-blog-gen-context').value.trim();
    const start   = Date.now();
    const idleLabel = genBtn.textContent;
    genBtn.disabled = true;
    genBtn.textContent = 'Generating…';
    genBtn.setAttribute('aria-busy', 'true');

    function elapsedStr() {
        const s = Math.floor((Date.now() - start) / 1000);
        return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${s % 60}s`;
    }

    function statusMsg() {
        const s = Math.floor((Date.now() - start) / 1000);
        if (s < 20)  return `Generating… (${elapsedStr()})`;
        if (s < 45)  return `Still generating via Ollama… (${elapsedStr()})`;
        if (s < 180) return `Taking longer than usual — Ollama can be slow on first run… (${elapsedStr()})`;
        return `Still working — may be trying the Anthropic fallback… (${elapsedStr()})`;
    }

    setGenMessage(statusMsg());
    const timer = setInterval(() => setGenMessage(statusMsg()), 1000);

    try {
        const res = await authFetch('/ai-blog/generate', {
            method: 'POST',
            body: JSON.stringify({ context }),
        });
        const started = await res.json().catch(() => ({}));
        // 409: one is already running (another tab, or before a reload): follow it
        if (!(res.status === 202 || res.status === 409) || !started.jobId) {
            setGenMessage(started.error || 'Generation failed — try again.', true);
            return;
        }

        while (Date.now() - start < GEN_POLL_LIMIT_MS) {
            await new Promise((r) => setTimeout(r, GEN_POLL_MS));
            const r = await authFetch(`/ai-blog/generate/${encodeURIComponent(started.jobId)}`);
            if (r.status === 404) {
                setGenMessage('The draft is no longer available (the server may have restarted) — try again.', true);
                return;
            }
            if (!r.ok) continue; // a blip: keep polling until the limit
            const job = await r.json();
            if (job.status === 'done') {
                document.getElementById('ai-blog-title').value = job.title || '';
                document.getElementById('ai-blog-body').value  = job.body_markdown || '';
                setGenMessage('Draft generated — review and save.');
                return;
            }
            if (job.status === 'failed') {
                setGenMessage(genFailureMessage(job.code, job.reason), true);
                return;
            }
        }
        setGenMessage('Gave up waiting after 6 minutes — the draft may still arrive; check the backend logs ([ai-blog/generate]) and try again.', true);
    } catch {
        setGenMessage('Generation failed — try again.', true);
    } finally {
        clearInterval(timer);
        genBtn.disabled = false;
        genBtn.textContent = idleLabel;
        genBtn.removeAttribute('aria-busy');
    }
}

// ── Init ──────────────────────────────────────────────────────────────────────

export function initAiBlog() {
    // Set date field default to today on page load
    document.getElementById('ai-blog-date').value = todayIso();

    loadAll();

    document.getElementById('ai-blog-form').addEventListener('submit', async (event) => {
        event.preventDefault();
        const clickedBtn = document.activeElement;
        const publish = clickedBtn && clickedBtn.id === 'ai-blog-publish-btn';
        const submitBtns = event.currentTarget.querySelectorAll('button[type="submit"]');
        submitBtns.forEach(b => b.disabled = true);
        setMessage('Saving…');

        const id            = document.getElementById('ai-blog-edit-id').value;
        const title         = document.getElementById('ai-blog-title').value.trim();
        const body_markdown = document.getElementById('ai-blog-body').value;
        const post_date     = document.getElementById('ai-blog-date').value || null;

        if (!title) {
            setMessage('Title is required.', true);
            submitBtns.forEach(b => b.disabled = false);
            return;
        }

        try {
            const method = id ? 'PUT' : 'POST';
            const path   = id ? `/ai-blog/${id}` : '/ai-blog';
            const res = await authFetch(path, {
                method,
                body: JSON.stringify({ title, body_markdown, post_date, publish }),
            });
            const data = await res.json();
            if (!res.ok) throw new Error(data.error || 'Save failed');
            setMessage(publish ? 'Entry published.' : 'Draft saved.');
            clearForm();
            await loadAll();
        } catch (err) {
            setMessage(err.message || 'Failed to save entry.', true);
        } finally {
            submitBtns.forEach(b => b.disabled = false);
        }
    });

    document.getElementById('ai-blog-cancel-btn').addEventListener('click', clearForm);

    document.getElementById('ai-blog-clear-btn').addEventListener('click', () => {
        if (document.getElementById('ai-blog-edit-id').value
            || document.getElementById('ai-blog-title').value
            || document.getElementById('ai-blog-body').value) {
            if (!confirm('Clear all fields and start a new entry?')) return;
        }
        clearForm();
    });

    document.getElementById('ai-blog-template-btn').addEventListener('click', () => {
        const body = document.getElementById('ai-blog-body');
        if (body.value.trim() && !confirm('The body has content — replace it with the template?')) return;
        body.value = ENTRY_TEMPLATE;
        body.focus();
    });

    document.getElementById('ai-blog-gen-btn').addEventListener('click', generateDraft);
}
