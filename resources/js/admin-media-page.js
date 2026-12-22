import { requireAuth, setLogout } from './admin/auth.js';
import { initCv }                 from './admin/cv.js';

requireAuth();
setLogout();
initCv();
