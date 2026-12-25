import { requireAuth, setLogout } from './admin/auth.js';
import { initWorkspaceSnippets }  from './admin/workspace/snippets.js';

requireAuth();
setLogout();
initWorkspaceSnippets();
