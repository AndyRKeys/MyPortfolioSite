/**
 * utils/tripMailGraph.js fetchMessage (#731, PR #764 round 6): one forwarded
 * email by its internetMessageId, for the dev-only viewer
 * (scripts/trip-mail-view.js). Read only: one GET, never the folder listing.
 * The listing itself is tested in tests/utils/tripMailJob.test.js. Made-up data.
 */
import { describe, it, expect, vi } from 'vitest';
import { fetchMessage, MailCheckError, MAIL_READ_SCOPE } from '../../utils/tripMailGraph.js';

const GRAPH = 'https://graph.microsoft.com/v1.0';
const MSG = {
  internetMessageId: "<abc'1@mail.example.test>", receivedDateTime: '2027-01-02T09:00:00Z',
  from: { emailAddress: { address: 'sam@example.org' } }, subject: 'Fwd: Your flight',
  body: { contentType: 'html', content: '<p>Flight EY 12</p>' },
  internetMessageHeaders: [{ name: 'Authentication-Results', value: 'dmarc=pass' }], webLink: 'https://outlook.office365.com/owa/?ItemID=x',
};
const okFetch = (value) => vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ value }) }));

describe('fetchMessage', () => {
  it('asks for Mail.Read and GETs /me/messages filtered by the internetMessageId, with the job\'s fields', async () => {
    const fetchImpl = okFetch([MSG]);
    const getToken = vi.fn(async () => 'tok');
    const msg = await fetchMessage(MSG.internetMessageId, { fetchImpl, getToken });
    expect(getToken).toHaveBeenCalledWith(MAIL_READ_SCOPE);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, opts] = fetchImpl.mock.calls[0];
    expect(url.startsWith(`${GRAPH}/me/messages?`)).toBe(true);
    expect(url).not.toMatch(/mailFolders/);
    const params = new URL(url).searchParams;
    // a quote in the id is doubled for OData
    expect(params.get('$filter')).toBe("internetMessageId eq '<abc''1@mail.example.test>'");
    expect(params.get('$select')).toBe('internetMessageId,receivedDateTime,from,subject,body,internetMessageHeaders,webLink');
    expect(opts.headers.Authorization).toBe('Bearer tok');
    expect(opts.method ?? 'GET').toBe('GET');
    expect(msg).toEqual({
      internetMessageId: MSG.internetMessageId, receivedDateTime: MSG.receivedDateTime, from: 'sam@example.org', subject: 'Fwd: Your flight',
      html: '<p>Flight EY 12</p>', text: null, headers: MSG.internetMessageHeaders, webLink: MSG.webLink,
    });
  });

  it('no such message → MailCheckError message-not-found', async () => {
    await expect(fetchMessage('<gone@x>', { fetchImpl: okFetch([]), getToken: async () => 't' }))
      .rejects.toMatchObject({ code: 'message-not-found' });
  });

  it('a Graph refusal → MailCheckError with its code and status', async () => {
    const fetchImpl = vi.fn(async () => ({ ok: false, status: 403, json: async () => ({ error: { code: 'ErrorAccessDenied' } }) }));
    const err = await fetchMessage('<m@x>', { fetchImpl, getToken: async () => 't' }).catch((e) => e);
    expect(err).toBeInstanceOf(MailCheckError);
    expect(err).toMatchObject({ code: 'ErrorAccessDenied', status: 403, notConfigured: true });
  });

  it('a token refusal → MailCheckError (no-consent codes are notConfigured)', async () => {
    const err = await fetchMessage('<m@x>', { fetchImpl: okFetch([MSG]), getToken: async () => { throw new Error('invalid_grant: expired'); } }).catch((e) => e);
    expect(err).toMatchObject({ code: 'invalid_grant', notConfigured: true });
  });

  it('refuses an empty id without calling Graph', async () => {
    const fetchImpl = okFetch([MSG]);
    await expect(fetchMessage('', { fetchImpl, getToken: async () => 't' })).rejects.toMatchObject({ code: 'no-message-id' });
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});
