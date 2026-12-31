import { requireAuth, setLogout } from './admin/auth.js';
import { initTrip }               from './admin/trips/trip.js';

requireAuth();
setLogout();
initTrip();
