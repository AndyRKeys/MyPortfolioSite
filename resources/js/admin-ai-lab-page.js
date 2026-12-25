import { requireAuth, setLogout } from './admin/auth.js';
import { initAiLab }              from './admin/ai-lab.js';
import { initAiLabGithub }        from './admin/ai-lab-github.js';

requireAuth();
setLogout();
initAiLab();
initAiLabGithub();
