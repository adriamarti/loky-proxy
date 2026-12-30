import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createDocprocClient } from '../../src/attachments/docprocClient.ts';
import { AttachmentError } from '../../src/attachments/inspect.ts';

describe('docproc sidecar client', () => {
  it('returns disabled client when url is unset', () => {
    const client = createDocprocClient({});
    assert.equal(client.enabled, false);
    assert.deepEqual(client.getStatus(), { enabled: false });
  });

  it('calls analyzeImage, extractPdfPages, and renderPdfToPngBuffers with auth header', async () => {
    const calls: Array<{ url: string; headers: Record<string, string>; body: Record<string, unknown> }> = [];
    const mockFetch: typeof globalThis.fetch = async (input, options) => {
      const url = String(input);
      const headers = (options?.headers ?? {}) as Record<string, string>;
      const body = JSON.parse(String(options?.body ?? '{}')) as Record<string, unknown>;
      calls.push({ url, headers, body });

      if (url.endsWith('/v1/analyze-image')) {
        return new Response(JSON.stringify({
          width: 400,
          height: 200,
          text: 'DNI 12345678Z',
          words: [{ text: '12345678Z', bbox: { x0: 10, y0: 10, x1: 100, y1: 30 }, lineIndex: 0 }],
          visualPii: [{ type: 'SIGNATURE', bbox: { x0: 20, y0: 80, x1: 150, y1: 120 }, confidence: 0.9 }],
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (url.endsWith('/v1/extract-pdf')) {
        return new Response(JSON.stringify({
          numPages: 1,
          pages: [{ pageNumber: 1, text: 'Contrato DNI 12345678Z', usedOcr: false }],
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (url.endsWith('/v1/render-pdf')) {
        return new Response(JSON.stringify({
          numPages: 1,
          pagesBase64: [Buffer.from('fake-png').toString('base64')],
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return new Response('not found', { status: 404 });
    };

    const client = createDocprocClient(
      {
        url: 'http://docproc.internal:8000/',
        authToken: 'secret-docproc',
        timeoutMs: 5000,
        detectFaces: true,
        detectQr: true,
        detectSignatures: true,
      },
      { fetchImpl: mockFetch },
    );

    assert.equal(client.enabled, true);
    const status = client.getStatus();
    assert.equal(status.host, 'docproc.internal:8000');
    assert.equal('authToken' in status, false);

    const imgRes = await client.analyzeImage!(Buffer.from('img-bytes'));
    assert.equal(imgRes.visualPii.length, 1);
    assert.equal(imgRes.visualPii[0].type, 'SIGNATURE');

    const pdfRes = await client.extractPdfPages!(Buffer.from('%PDF-1.4'), { maxPages: 10 });
    assert.equal(pdfRes.numPages, 1);

    const pages = await client.renderPdfToPngBuffers!(Buffer.from('%PDF-1.4'), { maxPages: 10 });
    assert.equal(pages.length, 1);
    assert.equal(pages[0].toString('utf8'), 'fake-png');

    for (const call of calls) {
      assert.equal(call.headers.authorization, 'Bearer secret-docproc');
    }
    assert.equal(calls[0].body.detect_signatures, true);
    assert.equal(calls[1].body.max_pages, 10);
  });

  it('maps 413/422 sidecar errors to AttachmentError and fails closed with 503 on 5xx/network errors', async () => {
    const client422 = createDocprocClient(
      { url: 'http://docproc:8000' },
      {
        fetchImpl: async () => new Response(
          JSON.stringify({ error: { code: 'encrypted_pdf_unsupported', message: 'Encrypted PDF' } }),
          { status: 422, headers: { 'content-type': 'application/json' } },
        ),
      },
    );
    await assert.rejects(
      () => client422.extractPdfPages!(Buffer.from('%PDF-1.4')),
      (err: unknown) => err instanceof AttachmentError && err.statusCode === 422 && err.code === 'encrypted_pdf_unsupported',
    );

    const client413 = createDocprocClient(
      { url: 'http://docproc:8000' },
      {
        fetchImpl: async () => new Response(
          JSON.stringify({ error: { code: 'attachment_page_limit_exceeded', message: 'Too many pages' } }),
          { status: 413, headers: { 'content-type': 'application/json' } },
        ),
      },
    );
    await assert.rejects(
      () => client413.renderPdfToPngBuffers!(Buffer.from('%PDF-1.4')),
      (err: unknown) => err instanceof AttachmentError && err.statusCode === 413 && err.code === 'attachment_page_limit_exceeded',
    );

    const client500 = createDocprocClient(
      { url: 'http://docproc:8000' },
      { fetchImpl: async () => new Response('boom', { status: 500 }) },
    );
    await assert.rejects(
      () => client500.analyzeImage!(Buffer.from('img')),
      (err: unknown) => err instanceof AttachmentError && err.statusCode === 503 && err.code === 'attachment_processing_unavailable',
    );

    const clientNetErr = createDocprocClient(
      { url: 'http://docproc:8000' },
      { fetchImpl: async () => { throw new Error('ECONNREFUSED'); } },
    );
    await assert.rejects(
      () => clientNetErr.analyzeImage!(Buffer.from('img')),
      (err: unknown) => err instanceof AttachmentError && err.statusCode === 503 && err.code === 'attachment_processing_unavailable',
    );
  });
});
