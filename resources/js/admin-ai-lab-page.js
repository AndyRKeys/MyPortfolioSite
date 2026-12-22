import { requireAuth, setLogout } from './admin/auth.js';
import { initAiLab }              from './admin/ai-lab.js';

requireAuth();
setLogout();
initAiLab();
