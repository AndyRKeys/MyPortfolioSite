// Calls to /api/trips (#731). Errors are worded by the Workspace helpers, so
// every admin page says the same thing for the same failure.
import { authFetch } from '../auth.js';
import { ApiError, showError } from '../workspace/api.js';

export { ApiError, showError };

// path is relative to /api/trips, e.g. "" or "/<id>/bookings"
export async function tripsApi(method, path, body) {
    let res;
    try {
        res = await authFetch(`/trips${path}`, { method, body: body && JSON.stringify(body) });
    } catch (err) {
        throw new ApiError(0, err.message);
    }
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new ApiError(res.status, data.error || `HTTP ${res.status}`);
    return data;
}
