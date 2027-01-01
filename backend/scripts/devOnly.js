// The dev-only guard and the safe error text shared by the scripts that read
// the owner's forwarded trip emails (trip-mail-view.js, trip-mail-bench.js).
// Dev only: DEPLOY_ENV=dev, and neither the env given nor the process itself
// points at prod (its database or NODE_ENV), whatever DEPLOY_ENV says.

export const PROD_DB = 'portfolio_prod';

export const looksProd = (e) => e.DEPLOY_ENV === 'prod' || e.DB_NAME === PROD_DB || e.NODE_ENV === 'production';

export const isDev = (env) => env.DEPLOY_ENV === 'dev' && !looksProd(env) && !looksProd(process.env);

/** The one line a script prints when it refuses to run off dev. */
export function refusedLine(script, env) {
  return `[${script}] refused — dev only (needs DEPLOY_ENV=dev, and not DB_NAME=${PROD_DB} or NODE_ENV=production; DEPLOY_ENV=${env.DEPLOY_ENV ?? 'unset'})`;
}

/** A name or code for the screen: word characters, dots and dashes only. */
export const safeCode = (v) => String(v).replace(/[^\w.-]/g, '').slice(0, 40);

/** An error as `err=Name[ code=Code]`: never its message or stack, which could quote the mail. */
export function errorSummary(err) {
  const name = safeCode(err?.name ?? 'Error') || 'Error';
  const code = err?.code != null ? ` code=${safeCode(err.code)}` : '';
  return `err=${name}${code}`;
}
