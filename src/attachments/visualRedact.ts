import sharp from 'sharp';
import type { NerDetector } from '../detectors/ner.ts';
import {
  anonymizeTextAsync,
  type AnonymizeStats,
  type AppliedPiiMatch,
  type SessionMapping,
} from '../engine/anonymizer.ts';
import type { DocprocClient, VisualPiiItem } from './docprocClient.ts';
import { AttachmentError } from './inspect.ts';
import type { OcrEngine, OcrWord } from './ocr.ts';

export interface IndexedOcrWord extends OcrWord {
  start: number;
  end: number;
}

export interface RedactionBox {
  x: number;
  y: number;
  width: number;
  height: number;
  label: string;
  type: string;
}

export interface RedactImageOptions {
  ocrEngine?: Pick<OcrEngine, 'enabled' | 'recognize'> | null;
  docprocClient?: Pick<DocprocClient, 'enabled' | 'analyzeImage'> | null;
  nerDetector?: Pick<NerDetector, 'enabled' | 'detect'> | null;
  outputMime?: string;
  maxImageDimension?: number;
}

export interface RedactImageResult {
  buffer: Buffer;
  mime: 'image/png' | 'image/jpeg';
  width: number;
  height: number;
  redactionBoxes: RedactionBox[];
  placeholders: string[];
  stats: AnonymizeStats;
  ocrText: string;
}

function escapeXml(str: string): string {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function buildIndexedOcrText(
  words: readonly OcrWord[] | undefined,
): { text: string; indexedWords: IndexedOcrWord[] } {
  if (!Array.isArray(words) || words.length === 0) {
    return { text: '', indexedWords: [] };
  }

  const validWords = words.filter(
    (w) => w && typeof w.text === 'string' && w.text.trim().length > 0 && w.bbox,
  );

  if (validWords.length === 0) {
    return { text: '', indexedWords: [] };
  }

  const indexedWords: IndexedOcrWord[] = [];
  let text = '';
  let prevLineIndex: number | null = null;

  for (const word of validWords) {
    const cleanText = word.text.trim();
    const lineIndex = Number.isInteger(word.lineIndex) ? word.lineIndex : 0;

    if (prevLineIndex !== null) {
      text += lineIndex === prevLineIndex ? ' ' : '\n';
    }

    const start = text.length;
    text += cleanText;
    const end = text.length;

    indexedWords.push({
      ...word,
      text: cleanText,
      lineIndex,
      start,
      end,
    });

    prevLineIndex = lineIndex;
  }

  return { text, indexedWords };
}

function charWidthWeight(ch: string): number {
  if ("ilI|!.,:;'`1íìîï".includes(ch)) return 0.40;
  if (' tfrj()[]-/'.includes(ch)) return 0.55;
  if ('WMmw@%&'.includes(ch)) return 1.35;
  if ((ch >= '0' && ch <= '9') || (ch >= 'A' && ch <= 'Z') || (ch !== ch.toLowerCase() && ch === ch.toUpperCase())) {
    return 1.12;
  }
  return 0.95;
}

function sliceWordHorizontalBounds(
  word: IndexedOcrWord,
  matchStart: number,
  matchEnd: number,
): { x0: number; x1: number } {
  if ((matchStart <= word.start && matchEnd >= word.end) || word.text.length < 6) {
    return { x0: word.bbox.x0, x1: word.bbox.x1 };
  }

  const relStart = Math.max(0, matchStart - word.start);
  const relEnd = Math.min(word.text.length, matchEnd - word.start);
  const cum: number[] = [0];
  for (let i = 0; i < word.text.length; i += 1) {
    cum.push(cum[i] + charWidthWeight(word.text[i]));
  }
  const totalW = Math.max(1e-6, cum[word.text.length]);
  const wordW = Math.max(0, word.bbox.x1 - word.bbox.x0);
  return {
    x0: word.bbox.x0 + (cum[relStart] / totalW) * wordW,
    x1: word.bbox.x0 + (cum[relEnd] / totalW) * wordW,
  };
}

export function mapSpansToRedactionBoxes(
  indexedWords: readonly IndexedOcrWord[] | undefined,
  appliedMatches: ReadonlyArray<Pick<AppliedPiiMatch, 'type' | 'placeholder' | 'start' | 'end'>> | undefined,
  width: number,
  height: number,
): RedactionBox[] {
  if (
    !Array.isArray(indexedWords)
    || indexedWords.length === 0
    || !Array.isArray(appliedMatches)
    || appliedMatches.length === 0
  ) {
    return [];
  }

  const boxes: RedactionBox[] = [];

  for (const match of appliedMatches) {
    const overlapping = indexedWords.filter(
      (word) => word.start < match.end && word.end > match.start,
    );
    if (overlapping.length === 0) continue;

    const byLine = new Map<number, IndexedOcrWord[]>();
    for (const word of overlapping) {
      const lineKey = Number.isInteger(word.lineIndex) ? word.lineIndex : 0;
      let group = byLine.get(lineKey);
      if (!group) {
        group = [];
        byLine.set(lineKey, group);
      }
      group.push(word);
    }

    for (const lineWords of byLine.values()) {
      let x0 = Infinity;
      let y0 = Infinity;
      let x1 = -Infinity;
      let y1 = -Infinity;

      for (const word of lineWords) {
        const sliced = sliceWordHorizontalBounds(word, match.start, match.end);
        if (sliced.x0 < x0) x0 = sliced.x0;
        if (word.bbox.y0 < y0) y0 = word.bbox.y0;
        if (sliced.x1 > x1) x1 = sliced.x1;
        if (word.bbox.y1 > y1) y1 = word.bbox.y1;
      }

      if (!Number.isFinite(x0) || !Number.isFinite(y0) || x1 <= x0 || y1 <= y0) {
        continue;
      }

      const rawHeight = y1 - y0;
      const padX = Math.max(6, Math.round(rawHeight * 0.30));
      const padY = Math.max(3, Math.round(rawHeight * 0.14));

      const left = Math.max(0, Math.floor(x0 - padX));
      const top = Math.max(0, Math.floor(y0 - padY));
      const right = Math.min(width, Math.ceil(x1 + padX));
      const bottom = Math.min(height, Math.ceil(y1 + padY));

      if (right <= left || bottom <= top) continue;

      boxes.push({
        x: left,
        y: top,
        width: right - left,
        height: bottom - top,
        label: match.placeholder,
        type: match.type,
      });
    }
  }

  return boxes;
}

export function mapVisualPiiToRedactionBoxes(
  visualPii: readonly VisualPiiItem[] | undefined,
  mapping: SessionMapping,
  width: number,
  height: number,
): { boxes: RedactionBox[]; counts: Record<string, number>; total: number; placeholders: string[] } {
  if (!Array.isArray(visualPii) || visualPii.length === 0) {
    return { boxes: [], counts: {}, total: 0, placeholders: [] };
  }

  const boxes: RedactionBox[] = [];
  const counts: Record<string, number> = {};
  const placeholders: string[] = [];
  let total = 0;

  for (const item of visualPii) {
    const bbox = item?.bbox;
    if (
      !item?.type
      || !bbox
      || !Number.isFinite(bbox.x0)
      || !Number.isFinite(bbox.y0)
      || !Number.isFinite(bbox.x1)
      || !Number.isFinite(bbox.y1)
    ) {
      continue;
    }

    const type = String(item.type).toUpperCase();
    const rawW = bbox.x1 - bbox.x0;
    const rawH = bbox.y1 - bbox.y0;
    if (rawW <= 0 || rawH <= 0) continue;

    const padX = Math.max(4, Math.round(rawW * 0.05));
    const padY = Math.max(4, Math.round(rawH * 0.05));

    const left = Math.max(0, Math.floor(bbox.x0 - padX));
    const top = Math.max(0, Math.floor(bbox.y0 - padY));
    const right = Math.min(width, Math.ceil(bbox.x1 + padX));
    const bottom = Math.min(height, Math.ceil(bbox.y1 + padY));
    if (right <= left || bottom <= top) continue;

    const nextIndex = (mapping.counters[type] || 0) + 1;
    mapping.counters[type] = nextIndex;
    const placeholder = `[${type}_${nextIndex}]`;

    boxes.push({
      x: left,
      y: top,
      width: right - left,
      height: bottom - top,
      label: placeholder,
      type,
    });
    counts[type] = (counts[type] || 0) + 1;
    placeholders.push(placeholder);
    total += 1;
  }

  return { boxes, counts, total, placeholders };
}

export function buildRedactionSvg(boxes: readonly RedactionBox[], width: number, height: number): string {
  const elements: string[] = [];

  for (const box of boxes) {
    const label = String(box.label || '[REDACTED]');
    const rectX = Math.max(0, Math.round(box.x));
    const rectY = Math.max(0, Math.round(box.y));
    const rectW = Math.max(1, Math.round(box.width));
    const rectH = Math.max(1, Math.round(box.height));

    const maxByHeight = Math.floor(rectH * 0.65);
    const maxByWidth = Math.floor(Math.max(1, rectW - 4) / (label.length * 0.62));
    const fontSize = Math.max(8, Math.min(maxByHeight, maxByWidth));
    const centerX = rectX + rectW / 2;
    const centerY = rectY + rectH / 2;

    elements.push(
      `<rect x="${rectX}" y="${rectY}" width="${rectW}" height="${rectH}" rx="2" fill="#000000" />`,
    );

    if (rectW >= 24 && rectH >= 10) {
      elements.push(
        `<text x="${centerX}" y="${centerY}" fill="#FFFFFF" font-family="DejaVu Sans, Arial, Helvetica, sans-serif" font-size="${fontSize}" font-weight="bold" text-anchor="middle" dominant-baseline="central">${escapeXml(label)}</text>`,
      );
    }
  }

  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">${elements.join('')}</svg>`;
}

export async function normalizeImageForOcr(
  imageBuffer: Buffer,
  { maxImageDimension = 4096 }: { maxImageDimension?: number } = {},
): Promise<{ buffer: Buffer; width: number; height: number }> {
  try {
    // .rotate() materializes EXIF orientation into actual pixels before OCR and compositing.
    const { data, info } = await sharp(imageBuffer)
      .rotate()
      .resize({
        width: maxImageDimension,
        height: maxImageDimension,
        fit: 'inside',
        withoutEnlargement: true,
      })
      .png()
      .toBuffer({ resolveWithObject: true });

    return {
      buffer: data,
      width: info.width,
      height: info.height,
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new AttachmentError(422, 'malformed_attachment', `Failed to decode image: ${message}`);
  }
}

export async function redactImageBuffer(
  imageBuffer: Buffer,
  mapping: SessionMapping,
  {
    ocrEngine,
    docprocClient,
    nerDetector,
    outputMime = 'image/png',
    maxImageDimension = 4096,
  }: RedactImageOptions = {},
): Promise<RedactImageResult> {
  if (!docprocClient?.enabled && !ocrEngine?.enabled) {
    throw new AttachmentError(
      503,
      'attachment_processing_unavailable',
      'OCR engine and docproc sidecar are disabled or unavailable; cannot visually redact images',
    );
  }

  const normalized = await normalizeImageForOcr(imageBuffer, { maxImageDimension });
  const analysis: { text: string; words: OcrWord[]; visualPii?: VisualPiiItem[] } = docprocClient?.enabled
    ? await docprocClient.analyzeImage!(normalized.buffer, { maxDimension: maxImageDimension })
    : await ocrEngine!.recognize(normalized.buffer);
  const { text, indexedWords } = buildIndexedOcrText(analysis?.words || []);

  // Fallback to raw OCR text if worker returned text without structured word bboxes
  const analysisText = text || (typeof analysis?.text === 'string' ? analysis.text : '');
  const anonymized = await anonymizeTextAsync(analysisText, mapping, {
    nerDetector,
    ocrMode: true,
    returnMatches: true,
  });

  const textBoxes = mapSpansToRedactionBoxes(
    indexedWords,
    anonymized.appliedMatches,
    normalized.width,
    normalized.height,
  );

  // If PII was detected in raw text without word bounding boxes, fail closed instead of leaking pixels.
  if (anonymized.total > 0 && textBoxes.length === 0) {
    throw new AttachmentError(
      422,
      'attachment_redaction_incomplete',
      'Detected personal data in image without bounding boxes; blocking image to prevent PII leak',
    );
  }

  const visualResult = mapVisualPiiToRedactionBoxes(
    analysis?.visualPii,
    mapping,
    normalized.width,
    normalized.height,
  );
  const boxes = [...textBoxes, ...visualResult.boxes];

  let pipeline = sharp(normalized.buffer);
  if (boxes.length > 0) {
    const svg = buildRedactionSvg(boxes, normalized.width, normalized.height);
    pipeline = pipeline.composite([{ input: Buffer.from(svg, 'utf8'), top: 0, left: 0 }]);
  }

  // Always re-encode WITHOUT .withMetadata() so EXIF/GPS/XMP/ICC tags are stripped.
  const targetMime: 'image/png' | 'image/jpeg' = outputMime === 'image/jpeg' ? 'image/jpeg' : 'image/png';
  const redactedBuffer = targetMime === 'image/jpeg'
    ? await pipeline.jpeg({ quality: 90 }).toBuffer()
    : await pipeline.png().toBuffer();

  const mergedCounts: Record<string, number> = { ...anonymized.counts };
  for (const [type, count] of Object.entries(visualResult.counts)) {
    mergedCounts[type] = (mergedCounts[type] || 0) + count;
  }

  const placeholders = Array.from(
    new Set([
      ...(anonymized.appliedMatches || []).map((m) => m.placeholder),
      ...visualResult.placeholders,
    ]),
  );

  return {
    buffer: redactedBuffer,
    mime: targetMime,
    width: normalized.width,
    height: normalized.height,
    redactionBoxes: boxes,
    placeholders,
    stats: {
      counts: mergedCounts,
      total: anonymized.total + visualResult.total,
    },
    ocrText: anonymized.text,
  };
}
