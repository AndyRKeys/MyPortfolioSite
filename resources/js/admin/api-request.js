// One JSON request to the admin API, shared by Workspace and Trips (#731), so
// how a failure is reported can't drift between them
import { authFetch } from './auth.js';

export class ApiError extends Error {
    // status is 0 when the server couldn't be reached
    constructor(status, message) {
        super(message);
        this.status = status;
    }
}

// prefix: the API area, e.g. "/workspace"; path is relative to it, e.g. "/tasks"
export async function apiRequest(prefix, method, path, body) {
    let res;
    try {
        res = await authFetch(`${prefix}${path}`, { method, body: body && JSON.stringify(body) });
    } catch (err) {
        throw new ApiError(0, err.message);
    }
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new ApiError(res.status, data.error || `HTTP ${res.status}`);
    return data;
}
