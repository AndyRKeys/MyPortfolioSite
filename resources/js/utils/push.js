// Push notification helpers for the admin pages (#549). Pure: no DOM and no
// imports, so node runs them in scripts/tests/test-push-client.mjs.

/** A VAPID public key (base64url) as the bytes pushManager.subscribe() wants. */
export function urlBase64ToUint8Array(s) {
    const base64 = String(s).replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (String(s).length % 4)) % 4);
    const raw = atob(base64);
    const out = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
    return out;
}

/** Was this subscription made with key b? (a: subscription.options.applicationServerKey) */
export function sameKey(a, b) {
    if (!a || !b) return false;
    const x = a instanceof Uint8Array ? a : new Uint8Array(a);
    if (x.length !== b.length) return false;
    for (let i = 0; i < x.length; i++) if (x[i] !== b[i]) return false;
    return true;
}

/** SHA-256 hex of the endpoint, first 16 chars: the same as the server's endpointHash. */
export async function endpointHash(endpoint) {
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(endpoint));
    return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('').slice(0, 16);
}

/**
 * What to do about this browser's subscription when an admin page opens:
 *   none              no subscription here
 *   resubscribe       made with another VAPID key (keys rotated): Enable makes a new one
 *   ok                the server lists it
 *   register          the browser rotated it on its own: register the new one
 *   removed-elsewhere removed from the list on purpose: never re-added by itself
 */
export function decideResync({ hasSubscription, keyMatches, currentHash, storedHash, listedHashes }) {
    if (!hasSubscription) return 'none';
    if (!keyMatches) return 'resubscribe';
    if (listedHashes.includes(currentHash)) return 'ok';
    if (storedHash !== currentHash) return 'register';
    return 'removed-elsewhere';
}
