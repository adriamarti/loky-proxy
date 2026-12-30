import { createRequire } from 'node:module';
import * as pdfjsLib from 'pdfjs-dist/legacy/build/pdf.mjs';
import { AttachmentError } from '../inspect.ts';
import type { OcrEngine } from '../ocr.ts';

interface CanvasContextLike {
  fillStyle: string;
  fillRect(x: number, y: number, w: number, h: number): void;
}

interface CanvasLike {
  getContext(type: '2d'): CanvasContextLike;
  toBuffer(mime: 'image/png'): Buffer;
}

interface NapiCanvasModule {
  createCanvas(width: number, height: number): CanvasLike;
  DOMMatrix: unknown;
  ImageData: unknown;
  Path2D: unknown;
}

const require = createRequire(import.meta.url);
const napiCanvas = require('@napi-rs/canvas') as NapiCanvasModule;
const globalPolyfills = globalThis as Record<string, unknown>;

if (typeof globalPolyfills.DOMMatrix === 'undefined') {
  globalPolyfills.DOMMatrix = napiCanvas.DOMMatrix;
}
if (typeof globalPolyfills.ImageData === 'undefined') {
  globalPolyfills.ImageData = napiCanvas.ImageData;
}
if (typeof globalPolyfills.Path2D === 'undefined') {
  globalPolyfills.Path2D = napiCanvas.Path2D;
}

const IMAGE_PAINT_OPS = new Set<number>(
  [
    pdfjsLib.OPS.paintImageXObject,
    pdfjsLib.OPS.paintInlineImageXObject,
    pdfjsLib.OPS.paintImageMaskXObject,
  ].filter((op): op is number => typeof op === 'number'),
);

export interface ExtractedPdfPage {
  pageNumber: number;
  text: string;
  usedOcr: boolean;
}

export interface ExtractPdfResult {
  numPages: number;
  pages: ExtractedPdfPage[];
}

export interface ExtractPdfOptions {
  maxPages?: number;
  ocrEngine?: Pick<OcrEngine, 'enabled' | 'recognize'> | null;
  minDigitalChars?: number;
  scale?: number;
}

interface PdfPageLike {
  getViewport(params: { scale: number }): { width: number; height: number };
  render(params: { canvasContext: unknown; viewport: unknown }): { promise: Promise<void> };
  getTextContent(): Promise<{ items?: unknown[] }>;
  getOperatorList?(): Promise<{ fnArray?: ArrayLike<number> }>;
  cleanup?(): void;
}

interface PdfDocumentLike {
  numPages: number;
  getPage(pageNumber: number): Promise<PdfPageLike>;
}

interface PdfLoadingTaskLike {
  promise: Promise<PdfDocumentLike>;
  destroy?(): Promise<void>;
}

function normalizeLineForDedup(line: string): string {
  return line.trim().toLowerCase().replace(/\s+/g, ' ');
}

function isEncryptedPdfError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const typed = err as { name?: string; message?: string };
  if (typed.name === 'PasswordException') return true;
  if (typeof typed.message === 'string' && /password|encrypted/i.test(typed.message)) {
    return true;
  }
  return false;
}

async function openPdfDocument(
  buffer: Buffer,
  maxPages: number,
): Promise<{ pdfDoc: PdfDocumentLike; loadingTask: PdfLoadingTaskLike }> {
  let loadingTask: PdfLoadingTaskLike | undefined;
  let pdfDoc: PdfDocumentLike;
  try {
    loadingTask = pdfjsLib.getDocument({
      data: new Uint8Array(buffer),
      useSystemFonts: true,
      disableFontFace: true,
      verbosity: pdfjsLib.VerbosityLevel?.ERRORS ?? 0,
    }) as unknown as PdfLoadingTaskLike;
    pdfDoc = await loadingTask.promise;
  } catch (err) {
    await loadingTask?.destroy?.()?.catch(() => {});
    if (isEncryptedPdfError(err)) {
      throw new AttachmentError(
        422,
        'encrypted_pdf_unsupported',
        'Encrypted or password-protected PDFs cannot be inspected for personal data',
      );
    }
    const message = err instanceof Error ? err.message : String(err);
    throw new AttachmentError(422, 'malformed_attachment', `Failed to parse PDF: ${message}`);
  }

  if (pdfDoc.numPages > maxPages) {
    await loadingTask.destroy?.();
    throw new AttachmentError(
      413,
      'attachment_page_limit_exceeded',
      `PDF has ${pdfDoc.numPages} pages, exceeding the maximum allowed limit of ${maxPages}`,
    );
  }

  return { pdfDoc, loadingTask };
}

export async function renderPageToPng(page: PdfPageLike, scale = 2.0): Promise<Buffer> {
  const viewport = page.getViewport({ scale });
  const width = Math.max(1, Math.ceil(viewport.width));
  const height = Math.max(1, Math.ceil(viewport.height));
  const canvas = napiCanvas.createCanvas(width, height);
  const context = canvas.getContext('2d');

  // White background ensures transparent PDFs OCR reliably
  context.fillStyle = '#FFFFFF';
  context.fillRect(0, 0, width, height);

  await page.render({
    canvasContext: context,
    viewport,
  }).promise;

  return canvas.toBuffer('image/png');
}

export async function extractPageDigitalText(page: PdfPageLike): Promise<string> {
  const textContent = await page.getTextContent();
  const items = Array.isArray(textContent?.items) ? textContent.items : [];
  if (items.length === 0) return '';

  let output = '';
  let lastY: number | null = null;

  for (const rawItem of items) {
    const item = rawItem as { str?: unknown; transform?: unknown; hasEOL?: boolean };
    if (!item || typeof item.str !== 'string') continue;
    const str = item.str;
    const y = Array.isArray(item.transform) && typeof item.transform[5] === 'number'
      ? item.transform[5]
      : null;

    if (lastY !== null && y !== null && Math.abs(y - lastY) > 2.5 && !output.endsWith('\n')) {
      output += '\n';
    } else if (output.length > 0 && !output.endsWith('\n') && !output.endsWith(' ') && str && !str.startsWith(' ')) {
      output += ' ';
    }

    output += str;
    if (item.hasEOL) {
      output += '\n';
    }
    if (y !== null) {
      lastY = y;
    }
  }

  return output
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .join('\n');
}

export async function pageHasEmbeddedImages(page: PdfPageLike): Promise<boolean> {
  if (IMAGE_PAINT_OPS.size === 0 || typeof page.getOperatorList !== 'function') {
    return false;
  }
  const opList = await page.getOperatorList();
  const fnArray = opList?.fnArray;
  if (!fnArray) return false;
  for (let i = 0; i < fnArray.length; i += 1) {
    if (IMAGE_PAINT_OPS.has(fnArray[i])) {
      return true;
    }
  }
  return false;
}

function mergeDigitalAndOcrText(digitalText: string, ocrText: string): string {
  if (!ocrText || !ocrText.trim()) return digitalText;
  const normalizedDigital = normalizeLineForDedup(digitalText);
  const newLines: string[] = [];

  for (const rawLine of ocrText.split('\n')) {
    const line = rawLine.trim();
    if (!line) continue;
    const normalizedLine = normalizeLineForDedup(line);
    if (normalizedLine.length < 2) continue;
    if (!normalizedDigital.includes(normalizedLine)) {
      newLines.push(line);
    }
  }

  if (newLines.length === 0) return digitalText;
  return `${digitalText}\n${newLines.join('\n')}`;
}

export async function extractPdfPages(
  buffer: Buffer,
  {
    maxPages = 30,
    ocrEngine = null,
    minDigitalChars = 30,
    scale = 2.0,
  }: ExtractPdfOptions = {},
): Promise<ExtractPdfResult> {
  const { pdfDoc, loadingTask } = await openPdfDocument(buffer, maxPages);
  const pages: ExtractedPdfPage[] = [];

  try {
    for (let pageNumber = 1; pageNumber <= pdfDoc.numPages; pageNumber += 1) {
      const page = await pdfDoc.getPage(pageNumber);
      try {
        const digitalText = await extractPageDigitalText(page);
        const hasImages = await pageHasEmbeddedImages(page);
        const isScannedPage = digitalText.length < minDigitalChars;

        if (isScannedPage) {
          if (!ocrEngine?.enabled) {
            throw new AttachmentError(
              503,
              'attachment_processing_unavailable',
              'Scanned PDF page requires OCR, but OCR engine is disabled or unavailable',
            );
          }
          const png = await renderPageToPng(page, scale);
          const ocrResult = await ocrEngine.recognize(png);
          pages.push({
            pageNumber,
            text: typeof ocrResult?.text === 'string' ? ocrResult.text.trim() : '',
            usedOcr: true,
          });
        } else if (hasImages && ocrEngine?.enabled) {
          const png = await renderPageToPng(page, scale);
          const ocrResult = await ocrEngine.recognize(png);
          const merged = mergeDigitalAndOcrText(
            digitalText,
            typeof ocrResult?.text === 'string' ? ocrResult.text : '',
          );
          pages.push({
            pageNumber,
            text: merged,
            usedOcr: true,
          });
        } else {
          pages.push({
            pageNumber,
            text: digitalText,
            usedOcr: false,
          });
        }
      } finally {
        page.cleanup?.();
      }
    }

    return { numPages: pdfDoc.numPages, pages };
  } finally {
    await loadingTask.destroy?.();
  }
}

export async function renderPdfToPngBuffers(
  buffer: Buffer,
  { maxPages = 30, scale = 2.0 }: { maxPages?: number; scale?: number } = {},
): Promise<Buffer[]> {
  const { pdfDoc, loadingTask } = await openPdfDocument(buffer, maxPages);
  const buffers: Buffer[] = [];

  try {
    for (let pageNumber = 1; pageNumber <= pdfDoc.numPages; pageNumber += 1) {
      const page = await pdfDoc.getPage(pageNumber);
      try {
        const png = await renderPageToPng(page, scale);
        buffers.push(png);
      } finally {
        page.cleanup?.();
      }
    }
    return buffers;
  } finally {
    await loadingTask.destroy?.();
  }
}
