import path from 'node:path';

export type NerDtype = 'q8' | 'fp32' | 'fp16' | 'q4' | 'auto';
export type NerEntityType = 'PERSON' | 'ORG' | 'LOC' | 'ADDRESS';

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
  blockBinaryAttachments: boolean;
  ner: NerConfig;
}

const TRUTHY_VALUES = new Set(['true', '1', 'yes']);
const FALSY_VALUES = new Set(['false', '0', 'no']);
const ALLOWED_NER_DTYPES = new Set<string>(['q8', 'fp32', 'fp16', 'q4', 'auto']);
const ALLOWED_NER_ENTITIES = new Set<string>(['PERSON', 'ORG', 'LOC', 'ADDRESS']);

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
  const blockBinaryAttachments = parseBoolean(env.BLOCK_BINARY_ATTACHMENTS, true);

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
    blockBinaryAttachments,
    ner,
  };
}
