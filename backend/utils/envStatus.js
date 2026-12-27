/**
 * Settings row for the admin Stats page: which env vars the backend container
 * has. Reports NAMES and set / not set only: never a value, a length, a prefix
 * or a hash. Only names from the fixed lists below are ever reported, never
 * other keys from the environment.
 *
 * It checks the container's own environment, which is what the code reads.
 * A var set in .env but not passed through docker-compose.yml's `environment:`
 * block shows as not set here (#357).
 *
 * fail, in this order of precedence:
 *   required-missing       a REQUIRED_ENV var is unset (startup normally refuses first)
 *   email-not-set          neither Outlook nor SMTP is set: login links can't be sent
 *   partial                a group is half set (some Outlook vars, SMTP user xor password, or some VAPID vars)
 *   service-secret-reused  SERVICE_JWT_SECRET equals JWT_SECRET, so service tokens are refused
 * ok otherwise. Unset optional vars are listed in details.optionalUnset but are not a failure.
 */
import { REQUIRED_ENV } from './validateEnv.js';
import { VAPID_ENV } from './vapidConfig.js';

const OUTLOOK = ['OUTLOOK_CLIENT_ID', 'OUTLOOK_CLIENT_SECRET', 'OUTLOOK_REFRESH_TOKEN', 'OUTLOOK_EMAIL'];
const SMTP_LOGIN = ['SMTP_USER', 'SMTP_PASS'];
// Each switches one feature on; unset is a legitimate choice
export const OPTIONAL_ENV = [
  'ERROR_WEBHOOK_URL',   // error alerts to a webhook
  'SECURITY_WEBHOOK_URL', // login alerts to a Home Assistant webhook (#684); unset = email only
  'SERVICE_KEY',         // regression runner's rate-limit exemption
  'SERVICE_JWT_SECRET',  // scoped service tokens: deploy webhook, regression run (#615)
  'ANTHROPIC_API_KEY',   // AI drafts fallback when Ollama is down
  'GITHUB_TOKEN',        // higher GitHub API limit for the scheduler
  'GITHUB_READ_TOKEN',   // AI Lab GitHub card (#654); unset shares 60 req/h with the homepage widget
  'ALLOW_TEST_RUNNER_TOKENS', // test-runner tokens off the dev site (#615); unset = dev only
  'WORKSPACE_ROUTINE_SCHEDULE', // Workspace routines daily job time (#552); unset runs it at 00:05 UK
  'DEPLOY_REPORT_EMAIL', // deploy report email all|failures|off, read by deploy.sh (#689); unset = all
  ...VAPID_ENV,          // push notifications (#549); all three or none, unset = push off
];

const isSet = (env, k) => env[k] !== undefined && env[k] !== null && String(env[k]).trim() !== '';

export function envRow(env = process.env) {
  const missing = REQUIRED_ENV.filter((k) => !isSet(env, k));
  const outlookSet = OUTLOOK.filter((k) => isSet(env, k));
  const smtpSet = SMTP_LOGIN.filter((k) => isSet(env, k));
  const vapidSet = VAPID_ENV.filter((k) => isSet(env, k));
  const partial = [
    ...(outlookSet.length && outlookSet.length < OUTLOOK.length ? OUTLOOK.filter((k) => !isSet(env, k)) : []),
    ...(smtpSet.length === 1 ? SMTP_LOGIN.filter((k) => !isSet(env, k)) : []),
    ...(vapidSet.length && vapidSet.length < VAPID_ENV.length ? VAPID_ENV.filter((k) => !isSet(env, k)) : []),
  ];
  let email = null;
  if (outlookSet.length === OUTLOOK.length) email = 'outlook';
  else if (smtpSet.length === SMTP_LOGIN.length && isSet(env, 'SMTP_HOST')) email = 'smtp';
  const optionalUnset = OPTIONAL_ENV.filter((k) => !isSet(env, k));
  // Compared here, never returned: the row says only whether they match
  const serviceSecretReused = isSet(env, 'SERVICE_JWT_SECRET') && env.SERVICE_JWT_SECRET === env.JWT_SECRET;

  let reason = 'ok';
  if (missing.length) reason = 'required-missing';
  else if (!email) reason = 'email-not-set';
  else if (partial.length) reason = 'partial';
  else if (serviceSecretReused) reason = 'service-secret-reused';

  return {
    id: 'settings', label: 'Settings (env vars)', state: reason === 'ok' ? 'ok' : 'fail', reason, lastRunAt: null,
    details: { missing, partial, optionalUnset, email, serviceSecretReused },
  };
}
