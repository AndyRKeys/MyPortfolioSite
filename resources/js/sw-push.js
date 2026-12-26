// Push notifications in the service worker (#549): what a push shows and where
// a tap goes. Pure helpers; sw.js wires them to the push and notificationclick
// events. Nothing about a payload is ever logged.
//
// A classic script (no import/export), like sw-rules.js. Needs safe-path.js
// loaded first. It assigns globalThis.PortfolioSwPush.
(function () {
  var DEFAULT_NOTIFICATION = { title: 'andykeys.me', body: 'You have a new notification.', url: '/admin/', tag: 'general' };
  var TITLE_MAX = 120;
  var BODY_MAX = 1000;

  function clip(v, max) {
    return String(v).trim().slice(0, max);
  }

  // Chrome shows its own "site updated in the background" note for a push that
  // shows nothing, so a payload that can't be read still gives a notification
  function parsePushPayload(text) {
    var data = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch (e) {
      data = null;
    }
    if (!data || typeof data !== 'object' || Array.isArray(data) || typeof data.title !== 'string' || !data.title.trim()) {
      return { title: DEFAULT_NOTIFICATION.title, body: DEFAULT_NOTIFICATION.body, url: DEFAULT_NOTIFICATION.url, tag: DEFAULT_NOTIFICATION.tag };
    }
    return {
      title: clip(data.title, TITLE_MAX),
      body: typeof data.body === 'string' ? clip(data.body, BODY_MAX) : '',
      url: typeof data.url === 'string' ? data.url : DEFAULT_NOTIFICATION.url,
      tag: typeof data.tag === 'string' && data.tag ? clip(data.tag, 64) : DEFAULT_NOTIFICATION.tag,
    };
  }

  function notificationTarget(url, origin) {
    return origin + globalThis.PortfolioSafePath.safeLocalPath(url);
  }

  globalThis.PortfolioSwPush = {
    DEFAULT_NOTIFICATION: DEFAULT_NOTIFICATION,
    parsePushPayload: parsePushPayload,
    notificationTarget: notificationTarget,
  };
})();
