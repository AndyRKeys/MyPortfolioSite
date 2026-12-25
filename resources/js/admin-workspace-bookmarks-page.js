import { requireAuth, setLogout }  from './admin/auth.js';
import { initWorkspaceBookmarks }  from './admin/workspace/bookmarks.js';

requireAuth();
setLogout();
initWorkspaceBookmarks();
