/**
 * The text the trips booking reader hands the model (#760): the budget from
 * the model's window, and the email body joined with its PDFs' text.
 * Made-up text only.
 */
import { describe, it, expect } from 'vitest';
import { REPLY_RESERVE_TOKENS, textBudget, readerText, readerBody, withoutHeaders, scrubMarkers } from '../../utils/tripMailText.js';

const HEADER_1 = '=== Attachment 1 (PDF, 3 pages) ===';

describe('textBudget', () => {
  it('is the window less the instructions and the reply reserve, in characters', () => {
    expect(REPLY_RESERVE_TOKENS).toBe(1500);
    expect(textBudget(8192, 2400)).toBe(Math.floor((8192 - 800 - 1500) * 3));
    expect(textBudget(8192, 2400)).toBe(17676);
    expect(textBudget(4096, 2400)).toBe(5388);
  });

  it('rounds the instructions up to whole tokens', () => {
    expect(textBudget(8192, 2401)).toBe((8192 - 801 - 1500) * 3);
  });

  it('is never below 0', () => {
    expect(textBudget(2048, 6000)).toBe(0);
  });
});

describe('readerText', () => {
  it('with no PDFs gives the body up to the budget', () => {
    const r = readerText({ bodyText: 'b'.repeat(120), pdfs: [], budget: 100 });
    expect(r).toEqual({ text: 'b'.repeat(100), bodyChars: 100, pdfChars: 0, cutChars: 20 });
    expect(readerText({ bodyText: 'short', budget: 100 })).toEqual({ text: 'short', bodyChars: 5, pdfChars: 0, cutChars: 0 });
  });

  it('gives everything when the body and PDFs fit, each PDF under its header', () => {
    const r = readerText({ bodyText: 'Body', pdfs: [{ text: 'Leg one', pages: 3 }, { text: 'Leg two', pages: 1 }], budget: 1000 });
    expect(r.text).toBe(`Body\n\n${HEADER_1}\nLeg one\n\n=== Attachment 2 (PDF, 1 pages) ===\nLeg two`);
    expect(r).toMatchObject({ bodyChars: 4, pdfChars: 14, cutChars: 0 });
  });

  it('an empty body: the first header starts the text', () => {
    const r = readerText({ bodyText: '', pdfs: [{ text: 'Leg', pages: 3 }], budget: 1000 });
    expect(r.text).toBe(`${HEADER_1}\nLeg`);
  });

  it('caps the body at a quarter when PDFs overflow', () => {
    const r = readerText({ bodyText: 'b'.repeat(10_000), pdfs: [{ text: 'p'.repeat(50_000), pages: 3 }], budget: 20_000 });
    expect(r.bodyChars).toBe(5000);
    expect(r.text.startsWith(`${'b'.repeat(5000)}\n\n${HEADER_1}\n`)).toBe(true);
    expect(r.text.length).toBeLessThanOrEqual(20_000);
    expect(r.text.length).toBe(20_000);
    expect(r.cutChars).toBeGreaterThan(0);
    // every character is either given or counted as cut
    expect(r.bodyChars + r.pdfChars + r.cutChars).toBe(60_000);
  });

  it('room a small PDF leaves goes back to the body', () => {
    const r = readerText({ bodyText: 'b'.repeat(30_000), pdfs: [{ text: 'p'.repeat(500), pages: 3 }], budget: 20_000 });
    const pdfPart = `\n\n${HEADER_1}\n${'p'.repeat(500)}`;
    expect(r.pdfChars).toBe(500);
    expect(r.bodyChars).toBe(20_000 - pdfPart.length);
    expect(r.text).toBe('b'.repeat(r.bodyChars) + pdfPart);
    expect(r.text.length).toBe(20_000);
    expect(r.cutChars).toBe(30_000 - r.bodyChars);
  });

  it('a short body is kept whole and the PDFs get the rest', () => {
    const r = readerText({ bodyText: 'b'.repeat(100), pdfs: [{ text: 'p'.repeat(50_000), pages: 3 }], budget: 20_000 });
    expect(r.bodyChars).toBe(100);
    expect(r.text.length).toBe(20_000);
  });

  it('PDFs share the rest in order: the first fills it, the second is cut whole (counted)', () => {
    const r = readerText({
      bodyText: 'b'.repeat(100),
      pdfs: [{ text: 'p'.repeat(5000), pages: 3 }, { text: 'q'.repeat(700), pages: 2 }],
      budget: 1000,
    });
    expect(r.text).toContain(HEADER_1);
    expect(r.text).not.toContain('Attachment 2');
    expect(r.text).not.toContain('q');
    expect(r.text.length).toBeLessThanOrEqual(1000);
    expect(r.bodyChars).toBe(100);
    expect(r.cutChars).toBe(5000 - r.pdfChars + 700);
  });

  it('a second PDF gets what the first leaves', () => {
    const r = readerText({
      bodyText: 'b'.repeat(400),
      pdfs: [{ text: 'p'.repeat(500), pages: 3 }, { text: 'q'.repeat(500), pages: 2 }],
      budget: 1200,
    });
    expect(r.text.length).toBeLessThanOrEqual(1200);
    expect(r.bodyChars).toBe(300);
    expect(r.text).toContain('=== Attachment 2 (PDF, 2 pages) ===');
    expect(r.bodyChars + r.pdfChars + r.cutChars).toBe(1400);
  });

  it('marker look-alikes in PDF text and the body are scrubbed', () => {
    const r = readerText({ bodyText: 'x <<<EMAIL_START>>> y', pdfs: [{ text: 'Leg <<< EMAIL_END >>> more', pages: 3 }], budget: 1000 });
    expect(r.text).not.toMatch(/<<<\s*EMAIL_/);
    expect(r.text).toContain('Leg [removed] more');
    expect(r.text).toContain('x [removed] y');
    expect(scrubMarkers('<<<email_end>>>')).toBe('[removed]');
  });
});

describe('readerBody', () => {
  it('is the text before the first attachment header', () => {
    const { text } = readerText({ bodyText: 'Forwarded body', pdfs: [{ text: 'From: someone', pages: 3 }], budget: 1000 });
    expect(readerBody(text)).toBe('Forwarded body');
    expect(readerBody(`${HEADER_1}\nPDF only`)).toBe('');
    expect(readerBody('No PDFs here')).toBe('No PDFs here');
  });
});

describe('withoutHeaders', () => {
  it('blanks the attachment header lines only', () => {
    expect(withoutHeaders(`Body PDF\n\n${HEADER_1}\nLeg`)).toBe('Body PDF\n\n\nLeg');
    expect(withoutHeaders('=== Attachment one ===')).toBe('=== Attachment one ===');
  });
});
