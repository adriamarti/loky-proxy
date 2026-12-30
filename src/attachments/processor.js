import { anonymizeTextAsync } from '../engine/anonymizer.js';
import { extractDocx, extractPlainText, extractXlsx } from './extractors/office.js';
import { extractPdfPages, renderPdfToPngBuffers } from './extractors/pdf.js';
import {
  AttachmentError,
  DOCX_MIME,
  XLSX_MIME,
  classifyPart,
  neutralizeFilename,
  parseDataUri,
  sha256Hex,
  sniffMimeType,
} from './inspect.js';
import { normalizeImageForOcr, redactImageBuffer } from './visualRedact.js';

function mergeCounts(target, source) {
  for (const [type, count] of Object.entries(source || {})) {
    target[type] = (target[type] || 0) + count;
  }
}

function isTextMime(mime) {
  return mime.startsWith('text/') || mime === 'application/json' || mime === 'application/xml';
}

function buildImagePart(descriptor, mime, buffer) {
  const dataUri = `data:${mime};base64,${buffer.toString('base64')}`;

  if (descriptor.partType === 'input_image') {
    const part = { type: 'input_image', image_url: dataUri };
    if (descriptor.detail) {
      part.detail = descriptor.detail;
    }
    return part;
  }

  const imageUrl = { url: dataUri };
  if (descriptor.detail) {
    imageUrl.detail = descriptor.detail;
  }
  return { type: 'image_url', image_url: imageUrl };
}

function buildPlaceholderNote(placeholders, label = 'Imagen redactada') {
  return {
    type: 'text',
    text: `[${label}: datos personales ocultados con ${placeholders.join(', ')}. Usa estos marcadores exactamente si haces referencia a ellos.]`,
  };
}

export function createAttachmentProcessor(attachmentsConfig = {}, deps = {}) {
  const mode = attachmentsConfig.mode ?? 'anonymize';
  const imageMode = attachmentsConfig.imageMode ?? 'visual_redact';
  const pdfMode = attachmentsConfig.pdfMode ?? 'extract_text';
  const maxFileSizeBytes = attachmentsConfig.maxFileSizeBytes ?? 10 * 1024 * 1024;
  const maxPages = attachmentsConfig.maxPages ?? 30;
  const maxAttachmentsPerRequest = attachmentsConfig.maxAttachmentsPerRequest ?? 10;
  const allowRemoteUrls = attachmentsConfig.allowRemoteUrls ?? false;
  const appendPlaceholderNote = attachmentsConfig.appendPlaceholderNote ?? true;
  const maxImageDimension = attachmentsConfig.maxImageDimension ?? 4096;
  const cacheMaxBytes = attachmentsConfig.cacheMaxBytes ?? 4 * 1024 * 1024;

  const ocrEngine = deps.ocrEngine ?? null;
  const docprocClient = deps.docprocClient ?? null;
  const store = deps.store ?? null;
  const logger = deps.logger;

  const pdfExtract = deps.extractPdfPages ?? extractPdfPages;
  const pdfRender = deps.renderPdfToPngBuffers ?? renderPdfToPngBuffers;
  const docxExtract = deps.extractDocx ?? extractDocx;
  const xlsxExtract = deps.extractXlsx ?? extractXlsx;

  function checkCountLimit(count) {
    if (count > maxAttachmentsPerRequest) {
      throw new AttachmentError(
        400,
        'too_many_attachments',
        `Request contains more than the maximum allowed ${maxAttachmentsPerRequest} attachments`,
      );
    }
  }

  function rejectLegacyAttachments() {
    throw new AttachmentError(
      400,
      'unsupported_attachment_type',
      'Legacy "attachments" arrays are blocked to prevent unredacted PII leaks. Send inline base64 data URIs inside message content instead.',
    );
  }

  async function processImage(buffer, mime, descriptor, mapping, { nerDetector, safeName, effectiveImageMode }) {
    if (effectiveImageMode === 'block') {
      throw new AttachmentError(
        400,
        'binary_attachment_blocked',
        'Image attachments are blocked by policy (imageMode=block).',
      );
    }

    if (!docprocClient?.enabled && !ocrEngine?.enabled) {
      throw new AttachmentError(
        503,
        'attachment_processing_unavailable',
        'OCR engine and docproc sidecar are disabled or unavailable; cannot safely process image attachment',
      );
    }

    if (effectiveImageMode === 'extract_text') {
      const normalized = await normalizeImageForOcr(buffer, { maxImageDimension });
      const ocrResult = docprocClient?.enabled
        ? await docprocClient.analyzeImage(normalized.buffer, { maxDimension: maxImageDimension })
        : await ocrEngine.recognize(normalized.buffer);
      const rawText = typeof ocrResult?.text === 'string' ? ocrResult.text.trim() : '';
      const anonymized = await anonymizeTextAsync(rawText, mapping, {
        nerDetector,
        ocrMode: true,
      });
      return {
        parts: [{
          type: 'text',
          text: `[Imagen adjunta (OCR): ${safeName}]\n${anonymized.text}`,
        }],
        stats: { counts: anonymized.counts, total: anonymized.total },
      };
    }

    const result = await redactImageBuffer(buffer, mapping, {
      ocrEngine,
      docprocClient,
      nerDetector,
      outputMime: mime,
      maxImageDimension,
    });

    const parts = [buildImagePart(descriptor, result.mime, result.buffer)];
    if (appendPlaceholderNote && result.placeholders.length > 0) {
      parts.push(buildPlaceholderNote(result.placeholders, 'Imagen redactada'));
    }

    return {
      parts,
      stats: result.stats,
    };
  }

  async function processPdf(buffer, mapping, { nerDetector, safeName, effectivePdfMode }) {
    if (effectivePdfMode === 'block') {
      throw new AttachmentError(
        400,
        'binary_attachment_blocked',
        'PDF attachments are blocked by policy (pdfMode=block).',
      );
    }

    if (effectivePdfMode === 'visual_images') {
      if (!docprocClient?.enabled && !ocrEngine?.enabled) {
        throw new AttachmentError(
          503,
          'attachment_processing_unavailable',
          'OCR engine and docproc sidecar are disabled or unavailable; cannot visually redact PDF pages',
        );
      }

      const pagePngs = docprocClient?.enabled
        ? await docprocClient.renderPdfToPngBuffers(buffer, { maxPages })
        : await pdfRender(buffer, { maxPages });
      const parts = [];
      const counts = {};
      let total = 0;
      const allPlaceholders = new Set();

      for (const png of pagePngs) {
        const result = await redactImageBuffer(png, mapping, {
          ocrEngine,
          docprocClient,
          nerDetector,
          outputMime: 'image/png',
          maxImageDimension,
        });
        parts.push({
          type: 'image_url',
          image_url: { url: `data:${result.mime};base64,${result.buffer.toString('base64')}` },
        });
        mergeCounts(counts, result.stats.counts);
        total += result.stats.total;
        for (const ph of result.placeholders) {
          allPlaceholders.add(ph);
        }
      }

      if (appendPlaceholderNote && allPlaceholders.size > 0) {
        parts.push(buildPlaceholderNote(Array.from(allPlaceholders), `PDF redactado (${safeName})`));
      }

      return { parts, stats: { counts, total } };
    }

    const extracted = docprocClient?.enabled
      ? await docprocClient.extractPdfPages(buffer, { maxPages })
      : await pdfExtract(buffer, { maxPages, ocrEngine });
    const counts = {};
    let total = 0;
    const pageSections = [];

    for (const page of extracted.pages) {
      const anonymized = await anonymizeTextAsync(page.text || '', mapping, {
        nerDetector,
        ocrMode: Boolean(page.usedOcr),
      });
      mergeCounts(counts, anonymized.counts);
      total += anonymized.total;
      pageSections.push(`--- Página ${page.pageNumber} ---\n${anonymized.text}`);
    }

    return {
      parts: [{
        type: 'text',
        text: `[Documento adjunto: ${safeName} (${extracted.numPages} páginas)]\n\n${pageSections.join('\n\n')}`,
      }],
      stats: { counts, total },
    };
  }

  async function processPart(
    part,
    mapping,
    {
      nerDetector,
      tenantId = 'default',
      sessionId = 'default',
      attachmentIndex = 1,
      overrides = null,
    } = {},
  ) {
    const descriptor = classifyPart(part);

    if (descriptor.kind === 'audio') {
      throw new AttachmentError(
        400,
        'unsupported_attachment_type',
        'Audio attachments (input_audio) are blocked because local transcription/redaction is not enabled.',
      );
    }

    if (descriptor.kind === 'unknown') {
      throw new AttachmentError(
        400,
        'unsupported_attachment_type',
        `Unsupported attachment part type "${descriptor.partType}".`,
      );
    }

    const effectiveImageMode = overrides?.imageMode ?? imageMode;
    const effectivePdfMode = overrides?.pdfMode ?? pdfMode;
    const policyFingerprint = `${effectiveImageMode}:${effectivePdfMode}:${appendPlaceholderNote}:${Boolean(ocrEngine?.enabled)}:docproc:${Boolean(docprocClient?.enabled)}`;

    const { buffer, declaredMime } = parseDataUri(descriptor.rawData, {
      allowRemoteUrls,
      allowRawBase64: descriptor.kind === 'file',
      maxBytes: maxFileSizeBytes,
    });

    const mime = sniffMimeType(
      buffer,
      declaredMime ?? descriptor.declaredMime,
      descriptor.filename,
    );

    const fileHash = sha256Hex(buffer);
    const cacheKey = `${fileHash}:${sha256Hex(Buffer.from(policyFingerprint, 'utf8')).slice(0, 12)}`;

    if (store && typeof store.getAttachmentCache === 'function') {
      try {
        const cached = await store.getAttachmentCache(tenantId, sessionId, cacheKey);
        if (cached && Array.isArray(cached.parts)) {
          logger?.debug?.({ tenantId, sessionId, mime }, 'Attachment cache hit');
          return {
            parts: cached.parts,
            stats: { counts: {}, total: 0, cached: true },
          };
        }
      } catch (err) {
        logger?.warn?.({ err: err.message }, 'Attachment cache read failed; continuing');
      }
    }

    const safeName = neutralizeFilename(mime, attachmentIndex);

    let result;
    try {
      if (mime.startsWith('image/')) {
        result = await processImage(buffer, mime, descriptor, mapping, {
          nerDetector,
          safeName,
          effectiveImageMode,
        });
      } else if (mime === 'application/pdf') {
        result = await processPdf(buffer, mapping, {
          nerDetector,
          safeName,
          effectivePdfMode,
        });
      } else if (mime === DOCX_MIME) {
        const rawText = await docxExtract(buffer);
        const anonymized = await anonymizeTextAsync(rawText, mapping, { nerDetector });
        result = {
          parts: [{ type: 'text', text: `[Documento adjunto: ${safeName}]\n${anonymized.text}` }],
          stats: { counts: anonymized.counts, total: anonymized.total },
        };
      } else if (mime === XLSX_MIME) {
        const rawText = await xlsxExtract(buffer);
        const anonymized = await anonymizeTextAsync(rawText, mapping, { nerDetector });
        result = {
          parts: [{ type: 'text', text: `[Documento adjunto: ${safeName}]\n${anonymized.text}` }],
          stats: { counts: anonymized.counts, total: anonymized.total },
        };
      } else if (isTextMime(mime)) {
        const rawText = extractPlainText(buffer);
        const anonymized = await anonymizeTextAsync(rawText, mapping, { nerDetector });
        result = {
          parts: [{ type: 'text', text: `[Documento adjunto: ${safeName}]\n${anonymized.text}` }],
          stats: { counts: anonymized.counts, total: anonymized.total },
        };
      } else {
        throw new AttachmentError(
          422,
          'unsupported_attachment_type',
          `Unsupported or unrecognized attachment format (${mime}). Blocked fail-closed to prevent PII leaks.`,
        );
      }
    } catch (err) {
      if (err instanceof AttachmentError) {
        throw err;
      }
      logger?.error?.({ mime, err: err.message }, 'Attachment processing failed');
      throw new AttachmentError(
        503,
        'attachment_processing_unavailable',
        'Attachment privacy processing failed; request blocked fail-closed to prevent unredacted PII leaks.',
      );
    }

    if (store && typeof store.saveAttachmentCache === 'function') {
      try {
        const serializedSize = Buffer.byteLength(JSON.stringify({ parts: result.parts }), 'utf8');
        if (serializedSize <= cacheMaxBytes) {
          await store.saveAttachmentCache(tenantId, sessionId, cacheKey, { parts: result.parts });
        }
      } catch (err) {
        logger?.warn?.({ err: err.message }, 'Attachment cache write failed; continuing');
      }
    }

    return result;
  }

  return {
    mode,
    checkCountLimit,
    rejectLegacyAttachments,
    processPart,
    getStatus() {
      return {
        mode,
        engine: docprocClient?.enabled ? 'docproc' : 'local',
        imageMode,
        pdfMode,
        maxFileSizeBytes,
        maxPages,
        allowRemoteUrls,
        docproc: docprocClient ? docprocClient.getStatus() : { enabled: false },
        ocr: ocrEngine ? ocrEngine.getStatus() : { enabled: false, ready: false, loading: false, languages: [], error: null },
      };
    },
  };
}
