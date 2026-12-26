import { requireAuth, setLogout } from './admin/auth.js';
import { initAiLab }              from './admin/ai-lab.js';
import { initAiLabGithub }        from './admin/ai-lab-github.js';
import { initDependabot }         from './admin/dependabot.js';

requireAuth();
setLogout();
// The cards first: a throw in initAiLab cannot then stop them
initAiLabGithub();
initDependabot();
initAiLab();
