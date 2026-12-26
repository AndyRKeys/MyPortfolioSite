// Where may this send the browser? (#549) One check, shared by the service
// worker (a tapped notification's url) and the login page (?next=, set by the
// admin's login redirect). Only a same-origin path is allowed: it starts with
// exactly one "/", has no backslash, no encoded "/" or "\", no whitespace or
// control character, and isn't the login page itself. Anything else (another
// site, "//host", "javascript:", junk) gives the fallback.
//
// A classic script (no import/export), like sw-rules.js: the worker loads it
// with importScripts and modules import it for its side effect. It assigns
// globalThis.PortfolioSafePath.
(function () {
  var BASE = 'https://same-origin.invalid';
  var MAX_LENGTH = 2000;

  function safeLocalPath(raw, fallback) {
    var fb = typeof fallback === 'string' ? fallback : '/admin/';
    if (typeof raw !== 'string' || raw.length > MAX_LENGTH) return fb;
    if (!/^\/(?![\/\\])/.test(raw)) return fb;                 // one leading "/"
    if (/[\\\s\u0000-\u001f\u007f]/.test(raw)) return fb;      // backslash, whitespace, control
    if (/%(2f|5c)/i.test(raw)) return fb;                       // encoded "/" or "\"
    var url;
    try {
      url = new URL(raw, BASE);
    } catch (e) {
      return fb;
    }
    if (url.origin !== BASE) return fb;
    if (url.pathname === '/login' || url.pathname.indexOf('/login/') === 0) return fb;
    var out = url.pathname + url.search + url.hash;
    // The returned value is checked too: dot-segments normalise, so "/.//host"
    // or "/a/..//host" would come out as the protocol-relative "//host"
    if (!/^\/(?![\/\\])/.test(out) || out.indexOf('\\') !== -1) return fb;
    return out;
  }

  function loginUrlFor(path) {
    return '/login/?next=' + encodeURIComponent(safeLocalPath(path));
  }

  function nextFromLocation(search) {
    return safeLocalPath(new URLSearchParams(search || '').get('next'));
  }

  globalThis.PortfolioSafePath = { safeLocalPath: safeLocalPath, loginUrlFor: loginUrlFor, nextFromLocation: nextFromLocation };
})();
