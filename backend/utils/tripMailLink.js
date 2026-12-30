/**
 * The link to a forwarded email in Outlook on the web (#731, #767 pulled into
 * #764): Graph's message webLink, saved on its trip_mail_log row so the
 * Forwarded emails list can open the original. Only Outlook's own links are
 * kept: https, no user or port, host exactly one of OUTLOOK_HOSTS, at most
 * 2,048 characters. Anything else is stored as null; the caller logs only
 * the marker web_link=dropped and the reason, never the URL. The page checks
 * the same hosts again before it shows a link (resources/js/admin/trips/format.js).
 */
export const OUTLOOK_HOSTS = Object.freeze(['outlook.live.com', 'outlook.office.com', 'outlook.office365.com', 'outlook.office365.us']);
export const WEB_LINK_MAX = 2048;

/**
 * { link, dropped }: link is the URL to save (or null); dropped is why a
 * given value wasn't kept (not-text, too-long, bad-url, not-https,
 * not-outlook), or null when it was kept or none was given.
 */
export function outlookWebLink(value) {
  if (value == null || value === '') return { link: null, dropped: null };
  if (typeof value !== 'string') return { link: null, dropped: 'not-text' };
  if (value.length > WEB_LINK_MAX) return { link: null, dropped: 'too-long' };
  let url;
  try {
    url = new URL(value);
  } catch {
    return { link: null, dropped: 'bad-url' };
  }
  if (url.protocol !== 'https:') return { link: null, dropped: 'not-https' };
  if (!OUTLOOK_HOSTS.includes(url.hostname) || url.username || url.password || url.port) return { link: null, dropped: 'not-outlook' };
  if (url.href.length > WEB_LINK_MAX) return { link: null, dropped: 'too-long' };
  return { link: url.href, dropped: null };
}
