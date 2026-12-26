/**
 * Shared loader for the post detail pages (#648): /blog/post/, /ai-blog/post/
 * and /travel/post/.
 *
 * Each page has the same DOM contract: #post-loading is shown first, then
 * either #post-body (the post) or #post-error ("not found"). The heading is
 * #post-header-title and the post title #post-title.
 */
import { API_BASE } from '../config.js';

// ── Visible state

export function showPostError() {
    document.getElementById('post-loading').classList.add('hidden');
    document.getElementById('post-error').classList.remove('hidden');
}

function showPostBody() {
    document.getElementById('post-loading').classList.add('hidden');
    document.getElementById('post-body').classList.remove('hidden');
}

// Sets the tab title ("<title><suffix>") and both on-page headings
export function setPostTitle(title, suffix) {
    document.title = title + suffix;
    document.getElementById('post-header-title').textContent = title;
    document.getElementById('post-title').textContent = title;
}

// ── Loader

/**
 * Reads the post key from the query string (`param`), fetches
 * API_BASE + apiPath + key, then calls `render(data)` (which may return a
 * promise) and shows the post body. `afterShow(data)` runs once the body is
 * visible, for work that needs it laid out (e.g. a map). A missing key or a
 * non-OK response shows the "not found" message. So does a render failure,
 * which is also logged: error-logger.js reports console.error to the backend.
 */
export async function loadPostDetail({ param, apiPath, render, afterShow }) {
    const key = new URLSearchParams(window.location.search).get(param);
    if (!key) {
        showPostError();
        return;
    }

    let data;
    try {
        const res = await fetch(API_BASE + apiPath + encodeURIComponent(key));
        if (!res.ok) throw new Error('not found');
        data = await res.json();
    } catch {
        showPostError();
        return;
    }

    try {
        await render(data);
    } catch (err) {
        console.error('[post-detail] render failed — ' + apiPath + ': ' + (err && (err.message || String(err))));
        showPostError();
        return;
    }

    showPostBody();
    if (afterShow) afterShow(data);
}
