import { requireAuth, setLogout } from './admin/auth.js';
import { initAiBlog }            from './admin/ai-blog.js';
import { initAiDrafts }          from './admin/ai-drafts.js';

requireAuth();
setLogout();
initAiDrafts();
initAiBlog();
