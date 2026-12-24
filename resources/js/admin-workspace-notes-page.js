import { requireAuth, setLogout } from './admin/auth.js';
import { initWorkspaceNotes }     from './admin/workspace/notes.js';

requireAuth();
setLogout();
initWorkspaceNotes();
