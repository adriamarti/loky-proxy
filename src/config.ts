import path from 'node:path';

export type NerDtype = 'q8' | 'fp32' | 'fp16' | 'q4' | 'auto';
export type NerEntityType = 'PERSON' | 'ORG' | 'LOC' | 'ADDRESS';
export type AttachmentsMode = 'anonymize' | 'block' | 'passthrough';
export type ImageRedactionMode = 'visual_redact' | 'extract_text' | 'block';
export type PdfRedactionMode = 'extract_text' | 'visual_images' | 'block';

export interface NerConfig {
  enabled: boolean;
  model: string;
  dtype: NerDtype;
  minScore: number;
  entities: NerEntityType[];
  cacheDir: string;
  allowlist: string[];
  warmup: boolean;
  failOpen: boolean;
}

export interface AttachmentsConfig {
  mode: AttachmentsMode;
  imageMode: ImageRedactionMode;
  pdfMode: PdfRedactionMode;
  maxFileSizeBytes: number;
  maxPages: number;
  maxAttachmentsPerRequest: number;
  allowRemoteUrls: boolean;
  appendPlaceholderNote: boolean;
  failOpen: boolean;
  maxImageDimension: number;
  cacheMaxBytes: number;
}

export interface DocprocConfig {
  url: string | null;
  authToken: string | null;
  timeoutMs: number;
  detectFaces: boolean;
  detectQr: boolean;
  detectSignatures: boolean;
}

export interface OcrConfig {
  enabled: boolean;
  languages: string[];
  cacheDir: string;
  warmup: boolean;
}

export interface AppConfig {
  port: number;
  host: string;
  nodeEnv: string;
  proxyAuthToken: string;
  upstreamApiUrl: string;
  upstreamApiKey: string;
  redisUrl: string | null;
  sessionTtlSeconds: number;
  debugLogRedacted: boolean;
  maxBodyBytes: number;
  blockBinaryAttachments: boolean;
  attachments: AttachmentsConfig;
  docproc: DocprocConfig;
  ocr: OcrConfig;
  ner: NerConfig;
}

const TRUTHY_VALUES = new Set(['true', '1', 'yes']);
const FALSY_VALUES = new Set(['false', '0', 'no']);
const ALLOWED_NER_DTYPES = new Set<string>(['q8', 'fp32', 'fp16', 'q4', 'auto']);
const ALLOWED_NER_ENTITIES = new Set<string>(['PERSON', 'ORG', 'LOC', 'ADDRESS']);
const ALLOWED_ATTACHMENT_MODES = new Set<string>(['anonymize', 'block', 'passthrough']);
const ALLOWED_IMAGE_MODES = new Set<string>(['visual_redact', 'extract_text', 'block']);
const ALLOWED_PDF_MODES = new Set<string>(['extract_text', 'visual_images', 'block']);
const OCR_LANG_REGEX = /^[a-z]{3}(?:_[a-z]+)?$/;

function parsePositiveInt(
  raw: string | undefined,
  name: string,
  fallback: number,
  { max }: { max?: number } = {},
): number {
  const valueStr = raw === undefined || raw === null || String(raw).trim() === ''
    ? String(fallback)
    : String(raw).trim();

  if (!/^\d+$/.test(valueStr)) {
    throw new Error(`Invalid ${name}: expected a positive integer, got "${raw}"`);
  }

  const parsed = Number.parseInt(valueStr, 10);
  if (!Number.isSafeInteger(parsed) || parsed < 1 || (max !== undefined && parsed > max)) {
    const range = max !== undefined ? `between 1 and ${max}` : 'greater than 0';
    throw new Error(`Invalid ${name}: expected an integer ${range}, got "${raw}"`);
  }

  return parsed;
}

function parseBoolean(raw: string | undefined, fallback: boolean): boolean {
  if (raw === undefined || raw === null || String(raw).trim() === '') {
    return fallback;
  }
  const normalized = String(raw).trim().toLowerCase();
  if (TRUTHY_VALUES.has(normalized)) return true;
  if (FALSY_VALUES.has(normalized)) return false;
  return fallback;
}

function parseFloatRange(
  raw: string | undefined,
  name: string,
  fallback: number,
  min: number,
  max: number,
): number {
  if (raw === undefined || raw === null || String(raw).trim() === '') {
    return fallback;
  }
  const parsed = Number.parseFloat(String(raw).trim());
  if (!Number.isFinite(parsed) || parsed < min || parsed > max) {
    throw new Error(`Invalid ${name}: expected a number between ${min} and ${max}, got "${raw}"`);
  }
  return parsed;
}

function parseEnum<T extends string>(
  raw: string | undefined,
  name: string,
  allowedSet: Set<string>,
  fallback: T,
): T {
  if (raw === undefined || raw === null || String(raw).trim() === '') {
    return fallback;
  }
  const normalized = String(raw).trim().toLowerCase();
  if (!allowedSet.has(normalized)) {
    throw new Error(
      `Invalid ${name} "${raw}": allowed values are ${Array.from(allowedSet).join(', ')}`,
    );
  }
  return normalized as T;
}

function parseOcrLanguages(raw: string | undefined): string[] {
  if (raw === undefined || raw === null || String(raw).trim() === '') {
    return ['spa', 'eng'];
  }
  const items = String(raw)
    .split(',')
    .map((item) => item.trim().toLowerCase())
    .filter(Boolean);

  if (items.length === 0) {
    return ['spa', 'eng'];
  }

  for (const item of items) {
    if (!OCR_LANG_REGEX.test(item)) {
      throw new Error(
        `Invalid OCR_LANGUAGES entry "${item}": expected 3-letter Tesseract language code (e.g. spa, eng)`,
      );
    }
  }

  return Array.from(new Set(items));
}

function parseNerEntities(raw: string | undefined): NerEntityType[] {
  if (raw === undefined || raw === null || String(raw).trim() === '') {
    return ['PERSON', 'ORG', 'LOC'];
  }
  const items = String(raw)
    .split(',')
    .map((item) => item.trim().toUpperCase())
    .filter(Boolean);

  if (items.length === 0) {
    return ['PERSON', 'ORG', 'LOC'];
  }

  for (const item of items) {
    if (!ALLOWED_NER_ENTITIES.has(item)) {
      throw new Error(
        `Invalid NER_ENTITIES entry "${item}": allowed values are ${Array.from(ALLOWED_NER_ENTITIES).join(', ')}`,
      );
    }
  }

  return Array.from(new Set(items)) as NerEntityType[];
}

function parseAllowlist(raw: string | undefined): string[] {
  if (raw === undefined || raw === null || String(raw).trim() === '') {
    return [];
  }
  return String(raw)
    .split(',')
    .map((item) => item.trim().toLowerCase())
    .filter(Boolean);
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const port = parsePositiveInt(env.PORT, 'PORT', 3000, { max: 65535 });
  const host = String(env.HOST || '').trim() || '0.0.0.0';
  const nodeEnv = String(env.NODE_ENV || '').trim() || 'development';

  const proxyAuthToken = String(env.PROXY_AUTH_TOKEN || '').trim();
  if (!proxyAuthToken) {
    throw new Error('Missing required environment variable: PROXY_AUTH_TOKEN');
  }

  const rawUpstreamUrl = String(env.UPSTREAM_API_URL || '').trim() || 'https://api.openai.com/v1';
  const upstreamApiUrl = rawUpstreamUrl.replace(/\/+$/, '');
  try {
    const parsedUrl = new URL(upstreamApiUrl);
    if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
      throw new Error('Protocol must be http: or https:');
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new Error(`Invalid UPSTREAM_API_URL "${rawUpstreamUrl}": ${message}`);
  }

  const upstreamApiKey = String(env.UPSTREAM_API_KEY || '').trim();
  if (!upstreamApiKey) {
    throw new Error('Missing required environment variable: UPSTREAM_API_KEY');
  }

  const redisUrl = String(env.REDIS_URL || '').trim() || null;
  const sessionTtlSeconds = parsePositiveInt(env.SESSION_TTL_SECONDS, 'SESSION_TTL_SECONDS', 3600);
  const debugLogRedacted = parseBoolean(env.DEBUG_LOG_REDACTED, false);
  const maxBodyBytes = parsePositiveInt(env.MAX_BODY_MB, 'MAX_BODY_MB', 25, { max: 100 }) * 1024 * 1024;

  const hasExplicitAttachmentsMode = env.ATTACHMENTS_MODE !== undefined
    && env.ATTACHMENTS_MODE !== null
    && String(env.ATTACHMENTS_MODE).trim() !== '';
  const hasExplicitBlockBinary = env.BLOCK_BINARY_ATTACHMENTS !== undefined
    && env.BLOCK_BINARY_ATTACHMENTS !== null
    && String(env.BLOCK_BINARY_ATTACHMENTS).trim() !== '';

  let attachmentsMode: AttachmentsMode = 'anonymize';
  if (hasExplicitAttachmentsMode) {
    attachmentsMode = parseEnum<AttachmentsMode>(
      env.ATTACHMENTS_MODE,
      'ATTACHMENTS_MODE',
      ALLOWED_ATTACHMENT_MODES,
      'anonymize',
    );
  } else if (hasExplicitBlockBinary) {
    attachmentsMode = parseBoolean(env.BLOCK_BINARY_ATTACHMENTS, true) ? 'block' : 'passthrough';
  }

  const attachments: AttachmentsConfig = {
    mode: attachmentsMode,
    imageMode: parseEnum<ImageRedactionMode>(
      env.ATTACHMENT_IMAGE_MODE,
      'ATTACHMENT_IMAGE_MODE',
      ALLOWED_IMAGE_MODES,
      'visual_redact',
    ),
    pdfMode: parseEnum<PdfRedactionMode>(
      env.ATTACHMENT_PDF_MODE,
      'ATTACHMENT_PDF_MODE',
      ALLOWED_PDF_MODES,
      'extract_text',
    ),
    maxFileSizeBytes: parsePositiveInt(env.ATTACHMENT_MAX_MB, 'ATTACHMENT_MAX_MB', 10, { max: 50 }) * 1024 * 1024,
    maxPages: parsePositiveInt(env.ATTACHMENT_MAX_PAGES, 'ATTACHMENT_MAX_PAGES', 30, { max: 200 }),
    maxAttachmentsPerRequest: parsePositiveInt(env.ATTACHMENT_MAX_COUNT, 'ATTACHMENT_MAX_COUNT', 10, { max: 50 }),
    allowRemoteUrls: parseBoolean(env.ATTACHMENT_ALLOW_REMOTE_URLS, false),
    appendPlaceholderNote: parseBoolean(env.ATTACHMENT_IMAGE_APPEND_PLACEHOLDER_NOTE, true),
    failOpen: parseBoolean(env.ATTACHMENT_FAIL_OPEN, false),
    maxImageDimension: parsePositiveInt(env.ATTACHMENT_MAX_IMAGE_DIM, 'ATTACHMENT_MAX_IMAGE_DIM', 4096, { max: 8192 }),
    cacheMaxBytes: parsePositiveInt(env.ATTACHMENT_CACHE_MAX_KB, 'ATTACHMENT_CACHE_MAX_KB', 4096, { max: 65536 }) * 1024,
  };

  const blockBinaryAttachments = attachments.mode === 'block';

  const rawDocprocUrl = String(env.DOCPROC_URL || '').trim();
  const docprocUrl = rawDocprocUrl ? rawDocprocUrl.replace(/\/+$/, '') : null;
  if (docprocUrl) {
    try {
      const parsedDocprocUrl = new URL(docprocUrl);
      if (parsedDocprocUrl.protocol !== 'http:' && parsedDocprocUrl.protocol !== 'https:') {
        throw new Error('Protocol must be http: or https:');
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      throw new Error(`Invalid DOCPROC_URL "${rawDocprocUrl}": ${message}`);
    }
  }

  const docproc: DocprocConfig = {
    url: docprocUrl,
    authToken: String(env.DOCPROC_AUTH_TOKEN || '').trim() || null,
    timeoutMs: parsePositiveInt(env.DOCPROC_TIMEOUT_MS, 'DOCPROC_TIMEOUT_MS', 60000, { max: 300000 }),
    detectFaces: parseBoolean(env.DOCPROC_DETECT_FACES, true),
    detectQr: parseBoolean(env.DOCPROC_DETECT_QR, true),
    detectSignatures: parseBoolean(env.DOCPROC_DETECT_SIGNATURES, true),
  };

  const hasExplicitOcrEnabled = env.OCR_ENABLED !== undefined
    && env.OCR_ENABLED !== null
    && String(env.OCR_ENABLED).trim() !== '';
  const ocr: OcrConfig = {
    enabled: hasExplicitOcrEnabled ? parseBoolean(env.OCR_ENABLED, true) : !docproc.url,
    languages: parseOcrLanguages(env.OCR_LANGUAGES),
    cacheDir: path.resolve(String(env.OCR_CACHE_DIR || '').trim() || '.cache/ocr'),
    warmup: parseBoolean(env.OCR_WARMUP, false),
  };

  const nerDtype = String(env.NER_DTYPE || '').trim().toLowerCase() || 'q8';
  if (!ALLOWED_NER_DTYPES.has(nerDtype)) {
    throw new Error(
      `Invalid NER_DTYPE "${nerDtype}": allowed values are ${Array.from(ALLOWED_NER_DTYPES).join(', ')}`,
    );
  }

  const ner: NerConfig = {
    enabled: parseBoolean(env.NER_ENABLED, true),
    model: String(env.NER_MODEL || '').trim() || 'Xenova/bert-base-multilingual-cased-ner-hrl',
    dtype: nerDtype as NerDtype,
    minScore: parseFloatRange(env.NER_MIN_SCORE, 'NER_MIN_SCORE', 0.7, 0, 1),
    entities: parseNerEntities(env.NER_ENTITIES),
    cacheDir: path.resolve(String(env.NER_CACHE_DIR || '').trim() || '.cache/models'),
    allowlist: parseAllowlist(env.NER_ALLOWLIST),
    warmup: parseBoolean(env.NER_WARMUP, true),
    failOpen: parseBoolean(env.NER_FAIL_OPEN, false),
  };

  return {
    port,
    host,
    nodeEnv,
    proxyAuthToken,
    upstreamApiUrl,
    upstreamApiKey,
    redisUrl,
    sessionTtlSeconds,
    debugLogRedacted,
    maxBodyBytes,
    blockBinaryAttachments,
    attachments,
    docproc,
    ocr,
    ner,
  };
}
