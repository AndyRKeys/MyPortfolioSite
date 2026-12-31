// Calls to /api/workspace, and the wording of everything that can go wrong with them
import { ApiError, apiRequest } from '../api-request.js';

export { ApiError };

// path is relative to /api/workspace, e.g. "/tasks"
export function api(method, path, body) {
    return apiRequest('/workspace', method, path, body);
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
