/**
 * Email copy tests (#522 L9) — the magic-link expiry copy must be derived from
 * MAGIC_LINK_TTL in constants.js so email text can never drift from the real TTL.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { MAGIC_LINK_TTL } from '../../utils/constants.js';

// email.js imports nodemailer at module load — mock so no real SMTP setup runs.
vi.mock('nodemailer', () => ({
  default: { createTransport: vi.fn() },
}));

const { buildMagicLinkEmail, getGraphAccessToken } = await import('../../utils/email.js');

describe('buildMagicLinkEmail', () => {
  const url = 'https://example.com/login/?token=abc';

  it('derives the expiry copy from MAGIC_LINK_TTL in both html and text', () => {
    const { html, text } = buildMagicLinkEmail(url);
    expect(html).toContain(`expires in ${MAGIC_LINK_TTL}`);
    expect(text).toContain(`expires in ${MAGIC_LINK_TTL}`);
  });

  it('includes the login URL in both html and text', () => {
    const { html, text } = buildMagicLinkEmail(url);
    expect(html).toContain(url);
    expect(text).toContain(url);
  });
});

// ── getGraphAccessToken scope (#731): the trips mail check asks for Mail.Read;
// every existing caller passes nothing and keeps Mail.Send.
describe('getGraphAccessToken', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function stubTokenFetch() {
    const fetchMock = vi.fn().mockResolvedValue({
      json: async () => ({ access_token: 'test-access-token' }),
    });
    vi.stubGlobal('fetch', fetchMock);
    return fetchMock;
  }

  function sentScope(fetchMock) {
    const [, options] = fetchMock.mock.calls[0];
    return new URLSearchParams(options.body.toString()).get('scope');
  }

  it('asks for Mail.Send when no scope is given', async () => {
    const fetchMock = stubTokenFetch();
    await expect(getGraphAccessToken()).resolves.toBe('test-access-token');
    expect(sentScope(fetchMock)).toBe('https://graph.microsoft.com/Mail.Send');
  });

  it('asks for the scope the caller gives', async () => {
    const fetchMock = stubTokenFetch();
    await expect(getGraphAccessToken('https://graph.microsoft.com/Mail.Read')).resolves.toBe('test-access-token');
    expect(sentScope(fetchMock)).toBe('https://graph.microsoft.com/Mail.Read');
  });

  it('throws the Graph error when the token request is refused', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      json: async () => ({ error: 'invalid_scope', error_description: 'scope not granted' }),
    }));
    await expect(getGraphAccessToken('https://graph.microsoft.com/Mail.Read')).rejects.toThrow('invalid_scope: scope not granted');
  });
});
