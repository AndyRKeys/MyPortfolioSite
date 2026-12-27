import { requireAuth, setLogout } from './admin/auth.js';
import { initPasskeys }           from './admin/passkeys.js';
import { initPushSettings }      from './admin/push.js';

requireAuth();
setLogout();
initPasskeys();
initPushSettings();
