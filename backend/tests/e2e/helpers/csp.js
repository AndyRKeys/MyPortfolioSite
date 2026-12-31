/**
 * The CSP violation collector shared by the CSP specs (#341, #342, #535).
 *
 * installCspCollector(page) answers error-report POSTs (so headless-browser
 * noise never writes to the live client_errors table or sends alert emails)
 * and records every `securitypolicyviolation` event from the first byte of
 * each document. firstPartyViolations(page) reads them with KNOWN_NOISE
 * filtered out; resetViolations(page) clears the list between interactions.
 */

// ISP-injected inline scripts arrive as blockedURI='inline' but there is no
// reliable way to tell them from our own inline scripts beyond noting that our
// pages intentionally have no inline scripts at all (CSP is 'self' only).
// We flag ALL violations including inline so that if we accidentally add an
// inline script it's caught — ISP noise is expected and documented.
// To suppress known-noise ISP violations, maintainers should record the
// violatedDirective + sourceFile pattern here:
export const KNOWN_NOISE = [
  // Example — uncomment and adjust if ISP injection becomes too noisy:
  // { blockedURI: 'inline', violatedDirective: 'script-src-elem', sourceFile: '' },
];

export function isKnownNoise(v) {
  return KNOWN_NOISE.some(
    (n) =>
      n.blockedURI === v.blockedURI &&
      n.violatedDirective === v.violatedDirective &&
      (n.sourceFile === undefined || n.sourceFile === v.sourceFile),
  );
}

// ── Setup: answer error reports, collect violations from the first byte
export async function installCspCollector(page) {
  await page.route('**/api/debug/errors', (route) => {
    if (route.request().method() !== 'POST') return route.continue();
    return route.fulfill({ status: 200, contentType: 'application/json', body: '{"received":true}' });
  });
  await page.addInitScript(() => {
    window.__cspViolations = [];
    document.addEventListener('securitypolicyviolation', (e) => {
      window.__cspViolations.push({
        blockedURI: e.blockedURI,
        violatedDirective: e.violatedDirective,
        effectiveDirective: e.effectiveDirective,
        sourceFile: e.sourceFile || '',
        lineNumber: e.lineNumber || 0,
        columnNumber: e.columnNumber || 0,
        sample: e.sample || '',
      });
    });
  });
}

// ── Reading and clearing
export async function firstPartyViolations(page) {
  const all = await page.evaluate(() => window.__cspViolations || []);
  return all.filter((v) => !isKnownNoise(v));
}

export function resetViolations(page) {
  return page.evaluate(() => { window.__cspViolations = []; });
}

// ── Reporting
export function printViolations(label, violations) {
  const icon = violations.length === 0 ? '✅' : '❌';
  console.log(`  ${icon} ${label} — ${violations.length} violation(s)`);
  for (const v of violations) {
    console.log(`       blocked: ${v.blockedURI}`);
    console.log(`       directive: ${v.violatedDirective} (${v.effectiveDirective})`);
    if (v.sourceFile) console.log(`       source: ${v.sourceFile}:${v.lineNumber}`);
    if (v.sample) console.log(`       sample: ${v.sample.slice(0, 120)}`);
  }
  if (violations.length) {
    console.log('     Action required: update scripts/config/nginx-security-headers.conf');
    console.log('       Add the blocked resource to the appropriate CSP directive.');
    console.log('       See docs/AI.md → Security for the CSP maintenance rule.');
  }
}
