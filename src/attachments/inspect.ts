import crypto from 'node:crypto';
import path from 'node:path';

export const DOCX_MIME = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
export const XLSX_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

const DATA_URI_REGEX = /^data:([^;,]+)?(?:;[^;,]*)*;base64,([\s\S]*)$/i;
const REMOTE_URL_REGEX = /^(?:https?|file|ftp):\/\//i;
const BASE64_CLEAN_REGEX = /\s+/g;
const BASE64_VALID_REGEX = /^[A-Za-z0-9+/]*={0,2}$/;

const TEXT_EXTENSIONS = new Map<string, string>([
  ['.txt', 'text/plain'],
  ['.csv', 'text/csv'],
  ['.md', 'text/markdown'],
  ['.markdown', 'text/markdown'],
  ['.json', 'application/json'],
  ['.xml', 'application/xml'],
  ['.html', 'text/html'],
  ['.htm', 'text/html'],
]);

const MIME_TO_SAFE_NAME = new Map<string, (index: number) => string>([
  ['application/pdf', (i) => `documento_${i}.pdf`],
  [DOCX_MIME, (i) => `documento_${i}.docx`],
  [XLSX_MIME, (i) => `hoja_calculo_${i}.xlsx`],
  ['image/png', (i) => `imagen_${i}.png`],
  ['image/jpeg', (i) => `imagen_${i}.jpg`],
  ['image/webp', (i) => `imagen_${i}.webp`],
  ['image/gif', (i) => `imagen_${i}.gif`],
  ['image/tiff', (i) => `imagen_${i}.tiff`],
  ['image/bmp', (i) => `imagen_${i}.bmp`],
  ['text/plain', (i) => `archivo_${i}.txt`],
  ['text/csv', (i) => `tabla_${i}.csv`],
  ['text/markdown', (i) => `archivo_${i}.md`],
  ['text/html', (i) => `archivo_${i}.html`],
  ['application/json', (i) => `archivo_${i}.json`],
  ['application/xml', (i) => `archivo_${i}.xml`],
]);

export interface ParsedDataUri {
  buffer: Buffer;
  declaredMime: string | null;
}

export interface ParseDataUriOptions {
  allowRemoteUrls?: boolean;
  allowRawBase64?: boolean;
  maxBytes?: number | null;
}

export type AttachmentKind = 'image' | 'file' | 'audio' | 'unknown';

export interface ClassifiedAttachmentPart {
  kind: AttachmentKind;
  partType: string;
  rawData: string | null;
  declaredMime: string | null;
  filename: string | null;
  detail: string | null;
}

export class AttachmentError extends Error {
  readonly statusCode: number;
  readonly code: string;
  readonly details: unknown;

  constructor(statusCode: number, code: string, message: string, details: unknown = null) {
    super(message);
    this.name = 'AttachmentError';
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
  }
}

export function sha256Hex(buffer: Buffer | string): string {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

export function neutralizeFilename(mime: string, index = 1): string {
  const normalized = String(mime || '').split(';')[0].trim().toLowerCase();
  const builder = MIME_TO_SAFE_NAME.get(normalized);
  if (builder) {
    return builder(index);
  }
  if (normalized.startsWith('text/')) {
    return `archivo_${index}.txt`;
  }
  if (normalized.startsWith('image/')) {
    return `imagen_${index}.png`;
  }
  return `adjunto_${index}.bin`;
}

export function isValidUtf8TextBuffer(buffer: Buffer): boolean {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
    return false;
  }
  if (buffer.includes(0x00)) {
    return false;
  }
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(buffer);
    return true;
  } catch {
    return false;
  }
}

function hasOfficeEntry(buffer: Buffer, entryName: string): boolean {
  return buffer.includes(Buffer.from(entryName, 'ascii'));
}

export function sniffMimeType(
  buffer: Buffer,
  declaredMime: string | null = null,
  filename: string | null = null,
): string {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
    return 'application/octet-stream';
  }

  // PDF: %PDF-
  if (buffer.length >= 5 && buffer.subarray(0, 5).toString('ascii') === '%PDF-') {
    return 'application/pdf';
  }

  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buffer.length >= 8
    && buffer[0] === 0x89
    && buffer[1] === 0x50
    && buffer[2] === 0x4e
    && buffer[3] === 0x47
    && buffer[4] === 0x0d
    && buffer[5] === 0x0a
    && buffer[6] === 0x1a
    && buffer[7] === 0x0a
  ) {
    return 'image/png';
  }

  // JPEG: FF D8 FF
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return 'image/jpeg';
  }

  // WebP: RIFF....WEBP
  if (
    buffer.length >= 12
    && buffer.subarray(0, 4).toString('ascii') === 'RIFF'
    && buffer.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return 'image/webp';
  }

  // GIF: GIF87a / GIF89a
  if (buffer.length >= 6) {
    const header6 = buffer.subarray(0, 6).toString('ascii');
    if (header6 === 'GIF87a' || header6 === 'GIF89a') {
      return 'image/gif';
    }
  }

  // TIFF: II*\0 or MM\0*
  if (buffer.length >= 4) {
    const isLittleEndianTiff = buffer[0] === 0x49 && buffer[1] === 0x49 && buffer[2] === 0x2a && buffer[3] === 0x00;
    const isBigEndianTiff = buffer[0] === 0x4d && buffer[1] === 0x4d && buffer[2] === 0x00 && buffer[3] === 0x2a;
    if (isLittleEndianTiff || isBigEndianTiff) {
      return 'image/tiff';
    }
  }

  // BMP: BM
  if (buffer.length >= 2 && buffer[0] === 0x42 && buffer[1] === 0x4d) {
    return 'image/bmp';
  }

  // ZIP-based OpenXML formats: PK\x03\x04
  if (
    buffer.length >= 4
    && buffer[0] === 0x50
    && buffer[1] === 0x4b
    && buffer[2] === 0x03
    && buffer[3] === 0x04
  ) {
    const normalizedDeclared = String(declaredMime || '').split(';')[0].trim().toLowerCase();
    const ext = filename ? path.extname(filename).toLowerCase() : '';

    if (
      hasOfficeEntry(buffer, 'word/document.xml')
      && (normalizedDeclared === '' || normalizedDeclared === DOCX_MIME || normalizedDeclared === 'application/zip' || normalizedDeclared === 'application/octet-stream' || ext === '.docx')
    ) {
      return DOCX_MIME;
    }
    if (
      hasOfficeEntry(buffer, 'xl/workbook.xml')
      && (normalizedDeclared === '' || normalizedDeclared === XLSX_MIME || normalizedDeclared === 'application/zip' || normalizedDeclared === 'application/octet-stream' || ext === '.xlsx')
    ) {
      return XLSX_MIME;
    }
    if (hasOfficeEntry(buffer, 'word/document.xml')) {
      return DOCX_MIME;
    }
    if (hasOfficeEntry(buffer, 'xl/workbook.xml')) {
      return XLSX_MIME;
    }
    return 'application/octet-stream';
  }

  // Text fallback (CSV, TXT, MD, JSON, XML, HTML)
  const normalizedDeclared = String(declaredMime || '').split(';')[0].trim().toLowerCase();
  const ext = filename ? path.extname(filename).toLowerCase() : '';
  const isDeclaredText = normalizedDeclared.startsWith('text/')
    || normalizedDeclared === 'application/json'
    || normalizedDeclared === 'application/xml';
  const extMime = TEXT_EXTENSIONS.get(ext);

  if ((isDeclaredText || extMime) && isValidUtf8TextBuffer(buffer)) {
    if (isDeclaredText) {
      return normalizedDeclared;
    }
    return extMime as string;
  }

  return 'application/octet-stream';
}

export function parseDataUri(
  value: unknown,
  { allowRemoteUrls = false, allowRawBase64 = false, maxBytes = null }: ParseDataUriOptions = {},
): ParsedDataUri {
  if (typeof value !== 'string') {
    throw new AttachmentError(400, 'malformed_attachment', 'Attachment data must be a string');
  }

  const trimmed = value.trim();
  if (!trimmed) {
    throw new AttachmentError(400, 'malformed_attachment', 'Attachment data is empty');
  }

  if (REMOTE_URL_REGEX.test(trimmed)) {
    if (!allowRemoteUrls) {
      throw new AttachmentError(
        400,
        'remote_attachment_blocked',
        'Remote attachment URLs are blocked to prevent unredacted PII leaks and SSRF. Send inline base64 data URIs instead.',
      );
    }
    throw new AttachmentError(
      400,
      'remote_attachment_blocked',
      'Direct fetching of remote attachment URLs is disabled; send inline base64 data URIs instead.',
    );
  }

  let declaredMime: string | null = null;
  let base64Payload: string | null = null;

  const dataMatch = DATA_URI_REGEX.exec(trimmed);
  if (dataMatch) {
    declaredMime = dataMatch[1] ? dataMatch[1].trim().toLowerCase() : null;
    base64Payload = dataMatch[2];
  } else if (trimmed.startsWith('data:')) {
    throw new AttachmentError(
      400,
      'malformed_attachment',
      'Only base64-encoded data URIs are supported for inline attachments',
    );
  } else if (allowRawBase64) {
    base64Payload = trimmed;
  } else {
    throw new AttachmentError(
      400,
      'malformed_attachment',
      'Attachment must be a valid base64 data URI',
    );
  }

  const cleanB64 = base64Payload.replace(BASE64_CLEAN_REGEX, '');
  if (!cleanB64) {
    throw new AttachmentError(400, 'malformed_attachment', 'Attachment base64 payload is empty');
  }

  // Fast pre-check before allocating decoded buffer
  if (maxBytes !== null) {
    const estimatedBytes = Math.floor((cleanB64.length * 3) / 4);
    if (estimatedBytes > maxBytes + 16) {
      throw new AttachmentError(
        413,
        'attachment_too_large',
        `Attachment exceeds maximum allowed size of ${Math.round(maxBytes / (1024 * 1024))} MB`,
      );
    }
  }

  if (cleanB64.length % 4 !== 0 || !BASE64_VALID_REGEX.test(cleanB64)) {
    throw new AttachmentError(400, 'malformed_attachment', 'Attachment contains invalid base64 data');
  }

  const buffer = Buffer.from(cleanB64, 'base64');
  if (buffer.length === 0) {
    throw new AttachmentError(400, 'malformed_attachment', 'Decoded attachment is empty');
  }

  if (maxBytes !== null && buffer.length > maxBytes) {
    throw new AttachmentError(
      413,
      'attachment_too_large',
      `Attachment exceeds maximum allowed size of ${Math.round(maxBytes / (1024 * 1024))} MB`,
    );
  }

  return { buffer, declaredMime };
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' ? (value as Record<string, unknown>) : null;
}

export function classifyPart(part: unknown): ClassifiedAttachmentPart {
  const obj = asRecord(part);
  if (!obj) {
    return {
      kind: 'unknown',
      partType: 'unknown',
      rawData: null,
      declaredMime: null,
      filename: null,
      detail: null,
    };
  }

  const partType = String(obj.type || '').trim();

  if (partType === 'image_url' && obj.image_url !== undefined) {
    const imgObj = asRecord(obj.image_url);
    const url = typeof obj.image_url === 'string'
      ? obj.image_url
      : (typeof imgObj?.url === 'string' ? imgObj.url : null);
    const detail = typeof imgObj?.detail === 'string' ? imgObj.detail : null;
    return {
      kind: 'image',
      partType: 'image_url',
      rawData: url,
      declaredMime: null,
      filename: null,
      detail,
    };
  }

  if (partType === 'input_image') {
    const imgObj = asRecord(obj.image_url);
    const inputImgObj = asRecord(obj.input_image);
    const url = typeof obj.image_url === 'string'
      ? obj.image_url
      : typeof imgObj?.url === 'string'
        ? imgObj.url
        : typeof inputImgObj?.url === 'string'
          ? inputImgObj.url
          : typeof inputImgObj?.image_url === 'string'
            ? inputImgObj.image_url
            : null;
    const detail = typeof obj.detail === 'string'
      ? obj.detail
      : typeof imgObj?.detail === 'string'
        ? imgObj.detail
        : typeof inputImgObj?.detail === 'string'
          ? inputImgObj.detail
          : null;
    return {
      kind: 'image',
      partType: 'input_image',
      rawData: url,
      declaredMime: null,
      filename: null,
      detail,
    };
  }

  if ((partType === 'file' || partType === 'input_file') && (obj.file || obj.input_file || obj.file_data)) {
    const fileObj = asRecord(obj.file) ?? asRecord(obj.input_file) ?? obj;
    const rawData = typeof fileObj.file_data === 'string'
      ? fileObj.file_data
      : typeof fileObj.data === 'string'
        ? fileObj.data
        : typeof fileObj.url === 'string'
          ? fileObj.url
          : null;
    const filename = typeof fileObj.filename === 'string' ? fileObj.filename : null;
    const declaredMime = typeof fileObj.mime_type === 'string'
      ? fileObj.mime_type
      : typeof fileObj.media_type === 'string'
        ? fileObj.media_type
        : null;
    return {
      kind: 'file',
      partType,
      rawData,
      declaredMime,
      filename,
      detail: null,
    };
  }

  if (partType === 'input_audio' || obj.input_audio !== undefined) {
    return {
      kind: 'audio',
      partType: partType || 'input_audio',
      rawData: null,
      declaredMime: null,
      filename: null,
      detail: null,
    };
  }

  return {
    kind: 'unknown',
    partType: partType || 'binary_part',
    rawData: null,
    declaredMime: null,
    filename: null,
    detail: null,
  };
}
