/**
 * The Outlook link allow-list for forwarded emails (#731, #767 pulled into
 * #764): only Outlook's own https links are kept. Made-up links only.
 */
import { describe, it, expect } from 'vitest';
import { outlookWebLink, OUTLOOK_HOSTS, WEB_LINK_MAX } from '../../utils/tripMailLink.js';

describe('outlookWebLink', () => {
  it.each(OUTLOOK_HOSTS)('keeps an https link on %s', (host) => {
    const link = `https://${host}/owa/?ItemID=AAMk%2Bsample&exvsurl=1&viewmodel=ReadMessageItem`;
    expect(outlookWebLink(link)).toEqual({ link, dropped: null });
  });

  it('nothing given: null, not dropped', () => {
    expect(outlookWebLink(undefined)).toEqual({ link: null, dropped: null });
    expect(outlookWebLink(null)).toEqual({ link: null, dropped: null });
    expect(outlookWebLink('')).toEqual({ link: null, dropped: null });
  });

  it.each([
    ['http, not https', 'http://outlook.live.com/owa/?ItemID=x', 'not-https'],
    ['javascript:', 'javascript:alert(1)', 'not-https'],
    ['another host', 'https://evil.example/owa/?ItemID=x', 'not-outlook'],
    ['a look-alike suffix', 'https://outlook.live.com.evil.example/owa/', 'not-outlook'],
    ['a subdomain', 'https://x.outlook.live.com/owa/', 'not-outlook'],
    ['a user part', 'https://outlook.live.com@evil.example/owa/', 'not-outlook'],
    ['credentials on the right host', 'https://user:pw@outlook.live.com/owa/', 'not-outlook'],
    ['a port', 'https://outlook.live.com:8443/owa/', 'not-outlook'],
    ['not a URL', 'outlook.live.com/owa', 'bad-url'],
    ['not text', 42, 'not-text'],
    ['too long', `https://outlook.live.com/owa/?ItemID=${'a'.repeat(WEB_LINK_MAX)}`, 'too-long'],
  ])('drops %s', (_label, value, dropped) => {
    expect(outlookWebLink(value)).toEqual({ link: null, dropped });
  });

  it('host case does not matter (URLs lower-case it)', () => {
    expect(outlookWebLink('https://OUTLOOK.LIVE.COM/owa/?ItemID=x').link).toBe('https://outlook.live.com/owa/?ItemID=x');
  });
});
