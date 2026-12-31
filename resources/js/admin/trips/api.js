// Calls to /api/trips (#731). Requests and error wording are shared with
// Workspace, so every admin page says the same thing for the same failure.
import { ApiError, apiRequest } from '../api-request.js';
import { showError } from '../workspace/api.js';

export { ApiError, showError };

// path is relative to /api/trips, e.g. "" or "/<id>/bookings"
export function tripsApi(method, path, body) {
    return apiRequest('/trips', method, path, body);
}
