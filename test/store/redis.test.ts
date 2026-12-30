import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { describe, it } from 'node:test';
import { createStore, type RedisLikeClient } from '../../src/store/redis.ts';

describe('session store', () => {
  it('falls back to in-memory store with TTL and isolation from mutation', async () => {
    const warnings: unknown[] = [];
    const store = createStore({
      redisUrl: null,
      ttlSeconds: 0.08,
      cleanupIntervalMs: 5000,
      logger: { warn: (msg) => warnings.push(msg) },
    });

    assert.equal(store.type, 'memory');
    assert.equal(warnings.length, 1);

    const mapping = { forward: { 'DNI:12345678Z': '[DNI_1]' }, reverse: { '[DNI_1]': '12345678Z' }, counters: { DNI: 1 } };
    await store.saveMapping('sess-1', mapping);

    // Mutate original object; stored copy must remain untouched.
    mapping.reverse['[DNI_1]'] = 'MUTATED';
    const retrieved = await store.getMapping('sess-1');
    assert.ok(retrieved);
    assert.equal(retrieved.reverse['[DNI_1]'], '12345678Z');

    // Tenant isolation
    assert.equal(await store.getMapping('sess-1', 'tenant-b'), null);

    // Wait for TTL expiry
    await delay(110);
    assert.equal(await store.getMapping('sess-1'), null);

    await store.close();
  });

  it('uses deleteMapping cleanly in memory mode', async () => {
    const store = createStore({ redisUrl: null, ttlSeconds: 60 });
    await store.saveMapping('sess-del', { forward: {}, reverse: {}, counters: {} });
    assert.ok(await store.getMapping('sess-del'));
    await store.deleteMapping('sess-del');
    assert.equal(await store.getMapping('sess-del'), null);
    await store.close();
  });

  it('interacts with Redis client using tenant-scoped keys and EX TTL', async () => {
    const calls: unknown[][] = [];
    const backing = new Map<string, string>();
    const mockClient: RedisLikeClient = {
      on() {},
      async get(key) {
        calls.push(['get', key]);
        return backing.get(key) ?? null;
      },
      async set(key, value, mode, ttl) {
        calls.push(['set', key, value, mode, ttl]);
        backing.set(key, value);
      },
      async del(key) {
        calls.push(['del', key]);
        backing.delete(key);
      },
      async quit() {
        calls.push(['quit']);
      },
    };

    const store = createStore({
      redisClient: mockClient,
      keyPrefix: 'loky',
      ttlSeconds: 1800,
    });

    assert.equal(store.type, 'redis');
    const mapping = { forward: { 'EMAIL:a@b.es': '[EMAIL_1]' }, reverse: { '[EMAIL_1]': 'a@b.es' }, counters: { EMAIL: 1 } };

    await store.saveMapping('s42', mapping, undefined, 'acme');
    const loaded = await store.getMapping('s42', 'acme');
    assert.deepEqual(loaded, mapping);
    await store.deleteMapping('s42', 'acme');
    await store.close();

    assert.deepEqual(calls, [
      ['set', 'loky:acme:session:s42', JSON.stringify(mapping), 'EX', 1800],
      ['get', 'loky:acme:session:s42'],
      ['del', 'loky:acme:session:s42'],
      ['quit'],
    ]);
  });

  it('caches redacted attachment results under session-scoped keys with TTL', async () => {
    const store = createStore({ redisUrl: null, ttlSeconds: 0.08, cleanupIntervalMs: 5000 });
    const cachedValue = { parts: [{ type: 'text', text: '[DNI_1]' }] };
    await store.saveAttachmentCache('tenant-a', 'sess-1', 'hash-abc', cachedValue);
    assert.deepEqual(await store.getAttachmentCache('tenant-a', 'sess-1', 'hash-abc'), cachedValue);
    assert.equal(await store.getAttachmentCache('tenant-b', 'sess-1', 'hash-abc'), null);

    await delay(110);
    assert.equal(await store.getAttachmentCache('tenant-a', 'sess-1', 'hash-abc'), null);
    await store.close();
  });
});
