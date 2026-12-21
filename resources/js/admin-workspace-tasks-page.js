import { requireAuth, setLogout } from './admin/auth.js';
import { initTasks }              from './admin/workspace/tasks.js';

requireAuth();
setLogout();
initTasks();
