import { Redis } from 'ioredis';
import type { SessionMapping } from '../engine/anonymizer.ts';

export interface StoreLogger {
  warn?: (...args: unknown[]) => void;
  error?: (...args: unknown[]) => void;
}

export interface RedisLikeClient {
  on?: (event: string, listener: (err: Error) => void) => unknown;
  get(key: string): Promise<string | null>;
  set(key: string, value: string, mode: 'EX', ttl: number): Promise<unknown>;
  del(key: string): Promise<unknown>;
  quit(): Promise<unknown>;
}

export interface StoreOptions {
  redisUrl?: string | null;
  ttlSeconds?: number;
  keyPrefix?: string;
  logger?: StoreLogger;
  redisClient?: RedisLikeClient;
  cleanupIntervalMs?: number;
}

export interface SessionStore {
  type: 'memory' | 'redis';
  getMapping(sessionId: string, tenantId?: string): Promise<SessionMapping | null>;
  saveMapping(sessionId: string, mapping: SessionMapping, ttl?: number, tenantId?: string): Promise<void>;
  deleteMapping(sessionId: string, tenantId?: string): Promise<void>;
  getAttachmentCache(tenantId: string, sessionId: string, hash: string): Promise<unknown>;
  saveAttachmentCache(tenantId: string, sessionId: string, hash: string, value: unknown, ttl?: number): Promise<void>;
  close(): Promise<void>;
}

const DEFAULT_TTL_SECONDS = 3600;
const DEFAULT_KEY_PREFIX = 'lokyproxy';
const DEFAULT_CLEANUP_INTERVAL_MS = 60_000;

function buildKey(keyPrefix: string, tenantId: string, sessionId: string): string {
  return `${keyPrefix}:${tenantId}:session:${sessionId}`;
}

function buildAttachmentCacheKey(keyPrefix: string, tenantId: string, sessionId: string, hash: string): string {
  return `${keyPrefix}:${tenantId}:session:${sessionId}:att:${hash}`;
}

function createMemoryStore({
  ttlSeconds,
  keyPrefix,
  logger,
  cleanupIntervalMs,
}: {
  ttlSeconds: number;
  keyPrefix: string;
  logger?: StoreLogger;
  cleanupIntervalMs: number;
}): SessionStore {
  logger?.warn?.(
    'REDIS_URL not configured; using in-memory session store with TTL (not suitable for multi-instance production)',
  );

  const entries = new Map<string, { value: string; expiresAt: number }>();

  const timer = setInterval(() => {
    const now = Date.now();
    for (const [key, entry] of entries.entries()) {
      if (now >= entry.expiresAt) {
        entries.delete(key);
      }
    }
  }, cleanupIntervalMs);

  timer.unref?.();

  return {
    type: 'memory',

    async getMapping(sessionId: string, tenantId = 'default'): Promise<SessionMapping | null> {
      const key = buildKey(keyPrefix, tenantId, sessionId);
      const entry = entries.get(key);
      if (!entry) return null;

      if (Date.now() >= entry.expiresAt) {
        entries.delete(key);
        return null;
      }

      return JSON.parse(entry.value) as SessionMapping;
    },

    async saveMapping(sessionId: string, mapping: SessionMapping, ttl = ttlSeconds, tenantId = 'default'): Promise<void> {
      const key = buildKey(keyPrefix, tenantId, sessionId);
      entries.set(key, {
        value: JSON.stringify(mapping),
        expiresAt: Date.now() + ttl * 1000,
      });
    },

    async deleteMapping(sessionId: string, tenantId = 'default'): Promise<void> {
      const key = buildKey(keyPrefix, tenantId, sessionId);
      entries.delete(key);
    },

    async getAttachmentCache(tenantId: string, sessionId: string, hash: string): Promise<unknown> {
      const key = buildAttachmentCacheKey(keyPrefix, tenantId, sessionId, hash);
      const entry = entries.get(key);
      if (!entry) return null;

      if (Date.now() >= entry.expiresAt) {
        entries.delete(key);
        return null;
      }

      return JSON.parse(entry.value) as unknown;
    },

    async saveAttachmentCache(
      tenantId: string,
      sessionId: string,
      hash: string,
      value: unknown,
      ttl = ttlSeconds,
    ): Promise<void> {
      const key = buildAttachmentCacheKey(keyPrefix, tenantId, sessionId, hash);
      entries.set(key, {
        value: JSON.stringify(value),
        expiresAt: Date.now() + ttl * 1000,
      });
    },

    async close(): Promise<void> {
      clearInterval(timer);
      entries.clear();
    },
  };
}

function createRedisStore({
  redisUrl,
  ttlSeconds,
  keyPrefix,
  logger,
  redisClient,
}: {
  redisUrl: string | null;
  ttlSeconds: number;
  keyPrefix: string;
  logger?: StoreLogger;
  redisClient?: RedisLikeClient;
}): SessionStore {
  let client: RedisLikeClient;
  if (redisClient) {
    client = redisClient;
  } else if (redisUrl) {
    client = new Redis(redisUrl, {
      maxRetriesPerRequest: 3,
      enableReadyCheck: true,
    });
  } else {
    throw new Error('Either redisClient or redisUrl must be provided');
  }

  if (typeof client.on === 'function') {
    client.on('error', (err) => {
      logger?.error?.({ err: err.message }, 'Redis client error');
    });
  }

  return {
    type: 'redis',

    async getMapping(sessionId: string, tenantId = 'default'): Promise<SessionMapping | null> {
      const key = buildKey(keyPrefix, tenantId, sessionId);
      const raw = await client.get(key);
      return raw ? (JSON.parse(raw) as SessionMapping) : null;
    },

    async saveMapping(sessionId: string, mapping: SessionMapping, ttl = ttlSeconds, tenantId = 'default'): Promise<void> {
      const key = buildKey(keyPrefix, tenantId, sessionId);
      const exSeconds = Math.max(1, Math.ceil(ttl));
      await client.set(key, JSON.stringify(mapping), 'EX', exSeconds);
    },

    async deleteMapping(sessionId: string, tenantId = 'default'): Promise<void> {
      const key = buildKey(keyPrefix, tenantId, sessionId);
      await client.del(key);
    },

    async getAttachmentCache(tenantId: string, sessionId: string, hash: string): Promise<unknown> {
      const key = buildAttachmentCacheKey(keyPrefix, tenantId, sessionId, hash);
      const raw = await client.get(key);
      return raw ? (JSON.parse(raw) as unknown) : null;
    },

    async saveAttachmentCache(
      tenantId: string,
      sessionId: string,
      hash: string,
      value: unknown,
      ttl = ttlSeconds,
    ): Promise<void> {
      const key = buildAttachmentCacheKey(keyPrefix, tenantId, sessionId, hash);
      const exSeconds = Math.max(1, Math.ceil(ttl));
      await client.set(key, JSON.stringify(value), 'EX', exSeconds);
    },

    async close(): Promise<void> {
      await client.quit();
    },
  };
}

export function createStore({
  redisUrl = null,
  ttlSeconds = DEFAULT_TTL_SECONDS,
  keyPrefix = DEFAULT_KEY_PREFIX,
  logger,
  redisClient,
  cleanupIntervalMs = DEFAULT_CLEANUP_INTERVAL_MS,
}: StoreOptions = {}): SessionStore {
  if (redisClient || redisUrl) {
    return createRedisStore({ redisUrl, ttlSeconds, keyPrefix, logger, redisClient });
  }

  return createMemoryStore({ ttlSeconds, keyPrefix, logger, cleanupIntervalMs });
}
