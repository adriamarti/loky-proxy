import { createCanvas, DOMMatrix, ImageData, Path2D } from '@napi-rs/canvas';
import * as pdfjsLib from 'pdfjs-dist/legacy/build/pdf.mjs';
import { AttachmentError } from '../inspect.js';

if (typeof globalThis.DOMMatrix === 'undefined') {
  globalThis.DOMMatrix = DOMMatrix;
}
if (typeof globalThis.ImageData === 'undefined') {
  globalThis.ImageData = ImageData;
}
if (typeof globalThis.Path2D === 'undefined') {
  globalThis.Path2D = Path2D;
}

const IMAGE_PAINT_OPS = new Set([
  pdfjsLib.OPS.paintImageXObject,
  pdfjsLib.OPS.paintInlineImageXObject,
  pdfjsLib.OPS.paintImageMaskXObject,
].filter((op) => typeof op === 'number'));

function normalizeLineForDedup(line) {
  return line.trim().toLowerCase().replace(/\s+/g, ' ');
}

function isEncryptedPdfError(err) {
  if (!err) return false;
  if (err.name === 'PasswordException') return true;
  if (typeof err.message === 'string' && /password|encrypted/i.test(err.message)) {
    return true;
  }
  return false;
}

async function openPdfDocument(buffer, maxPages) {
  let loadingTask;
  let pdfDoc;
  try {
    loadingTask = pdfjsLib.getDocument({
      data: new Uint8Array(buffer),
      useSystemFonts: true,
      isEvalSupported: false,
      disableFontFace: true,
      verbosity: pdfjsLib.VerbosityLevel?.ERRORS ?? 0,
    });
    pdfDoc = await loadingTask.promise;
  } catch (err) {
    await loadingTask?.destroy?.().catch(() => {});
    if (isEncryptedPdfError(err)) {
      throw new AttachmentError(
        422,
        'encrypted_pdf_unsupported',
        'Encrypted or password-protected PDFs cannot be inspected for personal data',
      );
    }
    throw new AttachmentError(422, 'malformed_attachment', `Failed to parse PDF: ${err.message}`);
  }

  if (pdfDoc.numPages > maxPages) {
    await loadingTask.destroy();
    throw new AttachmentError(
      413,
      'attachment_page_limit_exceeded',
      `PDF has ${pdfDoc.numPages} pages, exceeding the maximum allowed limit of ${maxPages}`,
    );
  }

  return { pdfDoc, loadingTask };
}

export async function renderPageToPng(page, scale = 2.0) {
  const viewport = page.getViewport({ scale });
  const width = Math.max(1, Math.ceil(viewport.width));
  const height = Math.max(1, Math.ceil(viewport.height));
  const canvas = createCanvas(width, height);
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

export async function extractPageDigitalText(page) {
  const textContent = await page.getTextContent();
  const items = Array.isArray(textContent?.items) ? textContent.items : [];
  if (items.length === 0) return '';

  let output = '';
  let lastY = null;

  for (const item of items) {
    if (!item || typeof item.str !== 'string') continue;
    const str = item.str;
    const y = Array.isArray(item.transform) ? item.transform[5] : null;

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

export async function pageHasEmbeddedImages(page) {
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

function mergeDigitalAndOcrText(digitalText, ocrText) {
  if (!ocrText || !ocrText.trim()) return digitalText;
  const normalizedDigital = normalizeLineForDedup(digitalText);
  const newLines = [];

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
  buffer,
  {
    maxPages = 30,
    ocrEngine = null,
    minDigitalChars = 30,
    scale = 2.0,
  } = {},
) {
  const { pdfDoc, loadingTask } = await openPdfDocument(buffer, maxPages);
  const pages = [];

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
    await loadingTask.destroy();
  }
}

export async function renderPdfToPngBuffers(buffer, { maxPages = 30, scale = 2.0 } = {}) {
  const { pdfDoc, loadingTask } = await openPdfDocument(buffer, maxPages);
  const buffers = [];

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
    await loadingTask.destroy();
  }
}
