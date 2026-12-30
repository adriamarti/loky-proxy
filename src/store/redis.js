import Redis from 'ioredis';

const DEFAULT_TTL_SECONDS = 3600;
const DEFAULT_KEY_PREFIX = 'lokyproxy';
const DEFAULT_CLEANUP_INTERVAL_MS = 60_000;

function buildKey(keyPrefix, tenantId, sessionId) {
  return `${keyPrefix}:${tenantId}:session:${sessionId}`;
}

function buildAttachmentCacheKey(keyPrefix, tenantId, sessionId, hash) {
  return `${keyPrefix}:${tenantId}:session:${sessionId}:att:${hash}`;
}

function createMemoryStore({ ttlSeconds, keyPrefix, logger, cleanupIntervalMs }) {
  logger?.warn?.(
    'REDIS_URL not configured; using in-memory session store with TTL (not suitable for multi-instance production)',
  );

  const entries = new Map();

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

    async getMapping(sessionId, tenantId = 'default') {
      const key = buildKey(keyPrefix, tenantId, sessionId);
      const entry = entries.get(key);
      if (!entry) return null;

      if (Date.now() >= entry.expiresAt) {
        entries.delete(key);
        return null;
      }

      return JSON.parse(entry.value);
    },

    async saveMapping(sessionId, mapping, ttl = ttlSeconds, tenantId = 'default') {
      const key = buildKey(keyPrefix, tenantId, sessionId);
      entries.set(key, {
        value: JSON.stringify(mapping),
        expiresAt: Date.now() + ttl * 1000,
      });
    },

    async deleteMapping(sessionId, tenantId = 'default') {
      const key = buildKey(keyPrefix, tenantId, sessionId);
      entries.delete(key);
    },

    async getAttachmentCache(tenantId, sessionId, hash) {
      const key = buildAttachmentCacheKey(keyPrefix, tenantId, sessionId, hash);
      const entry = entries.get(key);
      if (!entry) return null;

      if (Date.now() >= entry.expiresAt) {
        entries.delete(key);
        return null;
      }

      return JSON.parse(entry.value);
    },

    async saveAttachmentCache(tenantId, sessionId, hash, value, ttl = ttlSeconds) {
      const key = buildAttachmentCacheKey(keyPrefix, tenantId, sessionId, hash);
      entries.set(key, {
        value: JSON.stringify(value),
        expiresAt: Date.now() + ttl * 1000,
      });
    },

    async close() {
      clearInterval(timer);
      entries.clear();
    },
  };
}

function createRedisStore({ redisUrl, ttlSeconds, keyPrefix, logger, redisClient }) {
  const client = redisClient ?? new Redis(redisUrl, {
    maxRetriesPerRequest: 3,
    enableReadyCheck: true,
  });

  if (typeof client.on === 'function') {
    client.on('error', (err) => {
      logger?.error?.({ err: err.message }, 'Redis client error');
    });
  }

  return {
    type: 'redis',

    async getMapping(sessionId, tenantId = 'default') {
      const key = buildKey(keyPrefix, tenantId, sessionId);
      const raw = await client.get(key);
      return raw ? JSON.parse(raw) : null;
    },

    async saveMapping(sessionId, mapping, ttl = ttlSeconds, tenantId = 'default') {
      const key = buildKey(keyPrefix, tenantId, sessionId);
      const exSeconds = Math.max(1, Math.ceil(ttl));
      await client.set(key, JSON.stringify(mapping), 'EX', exSeconds);
    },

    async deleteMapping(sessionId, tenantId = 'default') {
      const key = buildKey(keyPrefix, tenantId, sessionId);
      await client.del(key);
    },

    async getAttachmentCache(tenantId, sessionId, hash) {
      const key = buildAttachmentCacheKey(keyPrefix, tenantId, sessionId, hash);
      const raw = await client.get(key);
      return raw ? JSON.parse(raw) : null;
    },

    async saveAttachmentCache(tenantId, sessionId, hash, value, ttl = ttlSeconds) {
      const key = buildAttachmentCacheKey(keyPrefix, tenantId, sessionId, hash);
      const exSeconds = Math.max(1, Math.ceil(ttl));
      await client.set(key, JSON.stringify(value), 'EX', exSeconds);
    },

    async close() {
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
} = {}) {
  if (redisClient || redisUrl) {
    return createRedisStore({ redisUrl, ttlSeconds, keyPrefix, logger, redisClient });
  }

  return createMemoryStore({ ttlSeconds, keyPrefix, logger, cleanupIntervalMs });
}
