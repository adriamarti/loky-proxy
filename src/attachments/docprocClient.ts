import type { DocprocConfig } from '../config.ts';
import { AttachmentError } from './inspect.ts';
import type { BoundingBox, OcrWord } from './ocr.ts';

export interface VisualPiiItem {
  type: string;
  bbox: BoundingBox;
  confidence?: number;
}

export interface DocprocImageAnalysis {
  width: number;
  height: number;
  text: string;
  words: OcrWord[];
  visualPii: VisualPiiItem[];
}

export interface DocprocPdfPage {
  pageNumber: number;
  text: string;
  usedOcr: boolean;
}

export interface DocprocPdfExtraction {
  numPages: number;
  pages: DocprocPdfPage[];
}

export interface DocprocStatus {
  enabled: boolean;
  host?: string;
  detectFaces?: boolean;
  detectQr?: boolean;
  detectSignatures?: boolean;
  timeoutMs?: number;
}

export interface DocprocLogger {
  error?: (...args: unknown[]) => void;
}

export interface DocprocClientDeps {
  fetchImpl?: typeof globalThis.fetch;
  logger?: DocprocLogger;
}

export interface DocprocClient {
  enabled: boolean;
  analyzeImage?(imageBuffer: Buffer, options?: { maxDimension?: number }): Promise<DocprocImageAnalysis>;
  extractPdfPages?(
    pdfBuffer: Buffer,
    options?: { maxPages?: number; minDigitalChars?: number; scale?: number },
  ): Promise<DocprocPdfExtraction>;
  renderPdfToPngBuffers?(
    pdfBuffer: Buffer,
    options?: { maxPages?: number; scale?: number },
  ): Promise<Buffer[]>;
  getStatus(): DocprocStatus;
}

export function createDocprocClient(
  docprocConfig: Partial<DocprocConfig> = {},
  deps: DocprocClientDeps = {},
): DocprocClient {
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

  async function postJson<T>(endpoint: string, payload: Record<string, unknown>): Promise<T> {
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (authToken) {
      headers.authorization = `Bearer ${authToken}`;
    }

    let res: Response;
    try {
      res = await fetchImpl(`${baseUrl}${endpoint}`, {
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      logger?.error?.({ endpoint, host: parsedUrl.host, err: message }, 'docproc request failed');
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
        const body = (await res.json()) as { error?: { code?: string; message?: string } };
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
      return (await res.json()) as T;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      logger?.error?.({ endpoint, err: message }, 'Invalid JSON response from docproc');
      throw new AttachmentError(
        503,
        'attachment_processing_unavailable',
        'Document processing sidecar returned an invalid response; request blocked fail-closed',
      );
    }
  }

  return {
    enabled: true,

    async analyzeImage(
      imageBuffer: Buffer,
      { maxDimension = 4096 }: { maxDimension?: number } = {},
    ): Promise<DocprocImageAnalysis> {
      const data = await postJson<Partial<DocprocImageAnalysis>>('/v1/analyze-image', {
        image_base64: imageBuffer.toString('base64'),
        max_dimension: maxDimension,
        detect_faces: detectFaces,
        detect_qr: detectQr,
        detect_signatures: detectSignatures,
      });

      return {
        width: Number(data.width || 0),
        height: Number(data.height || 0),
        text: typeof data.text === 'string' ? data.text : '',
        words: Array.isArray(data.words) ? data.words : [],
        visualPii: Array.isArray(data.visualPii) ? data.visualPii : [],
      };
    },

    async extractPdfPages(
      pdfBuffer: Buffer,
      {
        maxPages = 30,
        minDigitalChars = 30,
        scale = 2.0,
      }: { maxPages?: number; minDigitalChars?: number; scale?: number } = {},
    ): Promise<DocprocPdfExtraction> {
      const data = await postJson<Partial<DocprocPdfExtraction>>('/v1/extract-pdf', {
        pdf_base64: pdfBuffer.toString('base64'),
        max_pages: maxPages,
        min_digital_chars: minDigitalChars,
        scale,
      });

      return {
        numPages: Number(data.numPages || 0),
        pages: Array.isArray(data.pages) ? data.pages : [],
      };
    },

    async renderPdfToPngBuffers(
      pdfBuffer: Buffer,
      { maxPages = 30, scale = 2.0 }: { maxPages?: number; scale?: number } = {},
    ): Promise<Buffer[]> {
      const data = await postJson<{ pagesBase64?: string[] }>('/v1/render-pdf', {
        pdf_base64: pdfBuffer.toString('base64'),
        max_pages: maxPages,
        scale,
      });

      const pagesBase64 = Array.isArray(data.pagesBase64) ? data.pagesBase64 : [];
      return pagesBase64.map((b64) => Buffer.from(b64, 'base64'));
    },

    getStatus(): DocprocStatus {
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
