// Calls to /api/workspace, and the wording of everything that can go wrong with them
import { authFetch } from '../auth.js';

export class ApiError extends Error {
    // status is 0 when the server couldn't be reached
    constructor(status, message) {
        super(message);
        this.status = status;
    }
}

// path is relative to /api/workspace, e.g. "/tasks"
export async function api(method, path, body) {
    let res;
    try {
        res = await authFetch(`/workspace${path}`, { method, body: body && JSON.stringify(body) });
    } catch (err) {
        throw new ApiError(0, err.message);
    }
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new ApiError(res.status, data.error || `HTTP ${res.status}`);
    return data;
}

// thing is what the request was about: "task" or "tag"
export function errorMessage(err, thing = 'task') {
    if (!(err instanceof ApiError)) throw err;
    if (err.status === 0) return "Couldn't reach the server. Check your connection and try again.";
    if (err.status === 401) return 'Your login has expired.';
    if (err.status === 404) return `This ${thing} no longer exists.`;
    if (err.status === 429) return 'Too many requests. Wait a minute, then try again.';
    if (err.status >= 500) return 'Something went wrong on the server. Try again.';
    const text = err.message.replace(/_/g, ' ');
    return text.charAt(0).toUpperCase() + text.slice(1);
}

// Shows the error in box, an element with role="alert". Login opens in a new
// tab, so nothing typed on this page is lost.
export function showError(box, err, thing) {
    box.textContent = errorMessage(err, thing);
    if (err.status !== 401) return;
    const link = document.createElement('a');
    link.href = '/login/';
    link.target = '_blank';
    link.rel = 'noopener';
    link.textContent = 'Log in again';
    box.append(' ', link, ' in a new tab, then come back and try again.');
}
