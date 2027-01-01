/**
 * utils/tripMailGraph.js fetchMessage (#731, PR #764 round 6): one forwarded
 * email by its internetMessageId, for the dev-only viewer
 * (scripts/trip-mail-view.js). Read only: one GET, never the folder listing.
 * The listing itself is tested in tests/utils/tripMailJob.test.js. Made-up data.
 */
import { describe, it, expect, vi } from 'vitest';
import {
  fetchMessage, MailCheckError, MAIL_READ_SCOPE, selectPdfAttachments, isPdfBytes, fetchPdfAttachments, graphMailSource,
} from '../../utils/tripMailGraph.js';
import { PDF_LIMITS } from '../../utils/tripMailPdf.js';

const GRAPH = 'https://graph.microsoft.com/v1.0';
const MSG = {
  internetMessageId: "<abc'1@mail.example.test>", receivedDateTime: '2027-01-02T09:00:00Z',
  from: { emailAddress: { address: 'sam@example.org' } }, subject: 'Fwd: Your flight',
  body: { contentType: 'html', content: '<p>Flight EY 12</p>' },
  internetMessageHeaders: [{ name: 'Authentication-Results', value: 'dmarc=pass' }], webLink: 'https://outlook.office365.com/owa/?ItemID=x',
  id: 'AAMk-msg1', hasAttachments: true,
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
    expect(params.get('$select')).toBe('id,internetMessageId,receivedDateTime,from,subject,body,internetMessageHeaders,webLink,hasAttachments');
    expect(opts.headers.Authorization).toBe('Bearer tok');
    expect(opts.method ?? 'GET').toBe('GET');
    expect(msg).toEqual({
      internetMessageId: MSG.internetMessageId, receivedDateTime: MSG.receivedDateTime, from: 'sam@example.org', subject: 'Fwd: Your flight',
      html: '<p>Flight EY 12</p>', text: null, headers: MSG.internetMessageHeaders, webLink: MSG.webLink,
      graphId: 'AAMk-msg1', hasAttachments: true,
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

// ── PDF attachments (#760)

const FILE = '#microsoft.graph.fileAttachment';
const att = (over = {}) => ({ '@odata.type': FILE, id: 'a1', name: 'ticket.pdf', contentType: 'application/pdf', size: 2000, isInline: false, ...over });
const pdfBytes = (n = 64) => { const b = new Uint8Array(n).fill(0x20); b.set([0x25, 0x50, 0x44, 0x46, 0x2d]); return b; };
const MB = 1024 * 1024;

describe('selectPdfAttachments', () => {
  it('skips inline PDFs, attached messages and other file types', () => {
    const { keep, skipped } = selectPdfAttachments([
      att({ id: 'inline', isInline: true }),
      att({ '@odata.type': '#microsoft.graph.itemAttachment', id: 'item', contentType: null, name: 'Fwd: something' }),
      att({ id: 'png', contentType: 'image/png', name: 'logo.png' }),
      att({ '@odata.type': '#microsoft.graph.referenceAttachment', id: 'ref' }),
    ]);
    expect(keep).toEqual([]);
    expect(skipped).toEqual({ inline: 1, item: 1, 'not-pdf': 2 });
  });

  it('keeps a file named .pdf whatever its content type, case-insensitively', () => {
    const a = att({ contentType: 'application/octet-stream', name: 'TICKET.PDF' });
    expect(selectPdfAttachments([a]).keep).toEqual([a]);
  });

  it('skips one listed over 10 MB', () => {
    expect(selectPdfAttachments([att({ size: 10485761 })])).toEqual({ keep: [], skipped: { 'too-big': 1 } });
    expect(selectPdfAttachments([att({ size: 10485760 })]).keep).toHaveLength(1);
  });

  it('keeps the first three PDFs in Graph\'s order', () => {
    const list = [1, 2, 3, 4, 5].map((i) => att({ id: `a${i}` }));
    const { keep, skipped } = selectPdfAttachments(list);
    expect(keep.map((a) => a.id)).toEqual(['a1', 'a2', 'a3']);
    expect(skipped).toEqual({ 'over-count': 2 });
    expect(PDF_LIMITS.maxFiles).toBe(3);
  });
});

describe('isPdfBytes', () => {
  it('needs the %PDF- prefix', () => {
    expect(isPdfBytes(pdfBytes())).toBe(true);
    expect(isPdfBytes(new TextEncoder().encode('<html>%PDF-'))).toBe(false);
    expect(isPdfBytes(new Uint8Array([0x25, 0x50]))).toBe(false);
  });
});

// fetch answering the attachment list, then each attachment's bytes (a stream)
function attachmentFetch(list, bodies) {
  return vi.fn(async (url) => {
    const m = /\/attachments\/([^/]+)\/\$value$/.exec(new URL(url).pathname);
    if (!m) return new Response(JSON.stringify({ value: list }), { status: 200 });
    return new Response(bodies[decodeURIComponent(m[1])], { status: 200 });
  });
}

describe('fetchPdfAttachments', () => {
  it('makes no request for a message without attachments', async () => {
    const fetchImpl = vi.fn();
    const getToken = vi.fn(async () => 't');
    expect(await fetchPdfAttachments({ graphId: 'g', hasAttachments: false }, { fetchImpl, getToken })).toEqual({ pdfs: [], skipped: {} });
    expect(await fetchPdfAttachments({ graphId: null, hasAttachments: true }, { fetchImpl, getToken })).toEqual({ pdfs: [], skipped: {} });
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(getToken).not.toHaveBeenCalled();
  });

  it('downloads kept PDFs with the token, from Graph URLs only', async () => {
    const bytes = pdfBytes();
    const fetchImpl = attachmentFetch([att({ id: 'png', contentType: 'image/png', name: 'x.png' }), att({ id: 'a1' })], { a1: bytes });
    const getToken = vi.fn(async () => 'tok');
    const { pdfs, skipped } = await fetchPdfAttachments({ graphId: 'AAMk/1', hasAttachments: true }, { fetchImpl, getToken });
    expect(getToken).toHaveBeenCalledWith(MAIL_READ_SCOPE);
    expect(pdfs).toHaveLength(1);
    expect(pdfs[0].index).toBe(1);
    expect(Array.from(pdfs[0].bytes)).toEqual(Array.from(bytes));
    expect(pdfs[0]).not.toHaveProperty('name');
    expect(skipped).toEqual({ 'not-pdf': 1 });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    const [[listUrl, listOpts], [getUrl, getOpts]] = fetchImpl.mock.calls;
    for (const u of [listUrl, getUrl]) expect(u.startsWith(`${GRAPH}/`)).toBe(true);
    expect(listUrl).toBe(`${GRAPH}/me/messages/AAMk%2F1/attachments?$select=id,name,contentType,size,isInline`);
    expect(getUrl).toBe(`${GRAPH}/me/messages/AAMk%2F1/attachments/a1/$value`);
    expect(listOpts.headers.Authorization).toBe('Bearer tok');
    expect(getOpts.headers.Authorization).toBe('Bearer tok');
  });

  it('aborts a download that streams past the cap', async () => {
    let reads = 0;
    let cancelled = false;
    const stream = new ReadableStream({
      pull(controller) {
        reads++;
        if (reads > 20) { controller.close(); return; }
        const chunk = new Uint8Array(MB);
        if (reads === 1) chunk.set([0x25, 0x50, 0x44, 0x46, 0x2d]);
        controller.enqueue(chunk);
      },
      cancel() { cancelled = true; },
    }, { highWaterMark: 0 });
    const fetchImpl = attachmentFetch([att({ id: 'a1', size: 1000 })], { a1: stream });
    const out = await fetchPdfAttachments({ graphId: 'g', hasAttachments: true }, { fetchImpl, getToken: async () => 't' });
    expect(out).toEqual({ pdfs: [], skipped: { 'too-big': 1 } });
    expect(cancelled).toBe(true);
    expect(reads).toBeLessThanOrEqual(11);
  });

  it('refuses bytes that don\'t start %PDF-', async () => {
    const fetchImpl = attachmentFetch([att({ id: 'a1' })], { a1: new TextEncoder().encode('<html>not a pdf</html>') });
    const out = await fetchPdfAttachments({ graphId: 'g', hasAttachments: true }, { fetchImpl, getToken: async () => 't' });
    expect(out).toEqual({ pdfs: [], skipped: { 'not-pdf': 1 } });
  });

  it('a Graph refusal on the listing or a download → MailCheckError', async () => {
    const refuse = vi.fn(async () => new Response(JSON.stringify({ error: { code: 'ErrorItemNotFound' } }), { status: 404 }));
    await expect(fetchPdfAttachments({ graphId: 'g', hasAttachments: true }, { fetchImpl: refuse, getToken: async () => 't' }))
      .rejects.toMatchObject({ code: 'ErrorItemNotFound', status: 404, notConfigured: false });
    const listOk = vi.fn(async (url) => (String(url).endsWith('/$value')
      ? new Response(JSON.stringify({ error: { code: 'ErrorAccessDenied' } }), { status: 403 })
      : new Response(JSON.stringify({ value: [att()] }), { status: 200 })));
    const err = await fetchPdfAttachments({ graphId: 'g', hasAttachments: true }, { fetchImpl: listOk, getToken: async () => 't' }).catch((e) => e);
    expect(err).toBeInstanceOf(MailCheckError);
    expect(err).toMatchObject({ code: 'ErrorAccessDenied', status: 403, notConfigured: true });
  });

  it('graphMailSource.pdfAttachments is fetchPdfAttachments', async () => {
    const fetchImpl = attachmentFetch([att({ id: 'a1' })], { a1: pdfBytes() });
    const out = await graphMailSource.pdfAttachments({ graphId: 'g', hasAttachments: true }, { fetchImpl, getToken: async () => 't' });
    expect(out.pdfs).toHaveLength(1);
  });
});
