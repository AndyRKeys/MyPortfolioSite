import { requireAuth, setLogout }  from './admin/auth.js';
import { initWorkspaceRoutines }   from './admin/workspace/routines.js';

requireAuth();
setLogout();
initWorkspaceRoutines();
