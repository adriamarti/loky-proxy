import { AttachmentError } from './inspect.js';

export function createDocprocClient(docprocConfig = {}, deps = {}) {
  const rawUrl = typeof docprocConfig.url === 'string' ? docprocConfig.url.trim() : '';
  if (!rawUrl) {
    return {
      enabled: false,
      getStatus() {
        return { enabled: false };
      },
    };
  }

  const baseUrl = rawUrl.replace(/\/+$/, '');
  const parsedUrl = new URL(baseUrl);
  const authToken = docprocConfig.authToken || null;
  const timeoutMs = docprocConfig.timeoutMs ?? 60_000;
  const detectFaces = docprocConfig.detectFaces ?? true;
  const detectQr = docprocConfig.detectQr ?? true;
  const detectSignatures = docprocConfig.detectSignatures ?? true;
  const fetchImpl = deps.fetchImpl ?? globalThis.fetch;
  const logger = deps.logger;

  async function postJson(endpoint, payload) {
    const headers = { 'content-type': 'application/json' };
    if (authToken) {
      headers.authorization = `Bearer ${authToken}`;
    }

    let res;
    try {
      res = await fetchImpl(`${baseUrl}${endpoint}`, {
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      logger?.error?.({ endpoint, host: parsedUrl.host, err: err.message }, 'docproc request failed');
      throw new AttachmentError(
        503,
        'attachment_processing_unavailable',
        'Document processing sidecar unavailable; request blocked fail-closed',
      );
    }

    if (!res.ok) {
      let errorCode = 'attachment_processing_unavailable';
      let errorMessage = `Document processing sidecar returned HTTP ${res.status}`;
      try {
        const body = await res.json();
        if (body?.error?.code) errorCode = String(body.error.code);
        if (body?.error?.message) errorMessage = String(body.error.message);
      } catch {
        // Ignore non-JSON error body
      }

      if (res.status === 400 || res.status === 413 || res.status === 422) {
        throw new AttachmentError(res.status, errorCode, errorMessage);
      }

      logger?.error?.({ endpoint, status: res.status, code: errorCode }, 'docproc sidecar error');
      throw new AttachmentError(
        503,
        'attachment_processing_unavailable',
        'Document processing sidecar unavailable; request blocked fail-closed',
      );
    }

    try {
      return await res.json();
    } catch (err) {
      logger?.error?.({ endpoint, err: err.message }, 'Invalid JSON response from docproc');
      throw new AttachmentError(
        503,
        'attachment_processing_unavailable',
        'Document processing sidecar returned an invalid response; request blocked fail-closed',
      );
    }
  }

  return {
    enabled: true,

    async analyzeImage(imageBuffer, { maxDimension = 4096 } = {}) {
      const data = await postJson('/v1/analyze-image', {
        image_base64: imageBuffer.toString('base64'),
        max_dimension: maxDimension,
        detect_faces: detectFaces,
        detect_qr: detectQr,
        detect_signatures: detectSignatures,
      });

      return {
        width: data.width,
        height: data.height,
        text: typeof data.text === 'string' ? data.text : '',
        words: Array.isArray(data.words) ? data.words : [],
        visualPii: Array.isArray(data.visualPii) ? data.visualPii : [],
      };
    },

    async extractPdfPages(pdfBuffer, { maxPages = 30, minDigitalChars = 30, scale = 2.0 } = {}) {
      const data = await postJson('/v1/extract-pdf', {
        pdf_base64: pdfBuffer.toString('base64'),
        max_pages: maxPages,
        min_digital_chars: minDigitalChars,
        scale,
      });

      return {
        numPages: data.numPages,
        pages: Array.isArray(data.pages) ? data.pages : [],
      };
    },

    async renderPdfToPngBuffers(pdfBuffer, { maxPages = 30, scale = 2.0 } = {}) {
      const data = await postJson('/v1/render-pdf', {
        pdf_base64: pdfBuffer.toString('base64'),
        max_pages: maxPages,
        scale,
      });

      const pagesBase64 = Array.isArray(data.pagesBase64) ? data.pagesBase64 : [];
      return pagesBase64.map((b64) => Buffer.from(b64, 'base64'));
    },

    getStatus() {
      return {
        enabled: true,
        host: parsedUrl.host,
        detectFaces,
        detectQr,
        detectSignatures,
        timeoutMs,
      };
    },
  };
}
