import crypto from 'node:crypto';
import path from 'node:path';
import { Readable, pipeline } from 'node:stream';
import type { ReadableStream as NodeReadableStream } from 'node:stream/web';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import Fastify, {
  type FastifyInstance,
  type FastifyReply,
  type FastifyRequest,
  type FastifyServerOptions,
} from 'fastify';
import { loadConfig, type AppConfig, type NerConfig } from './config.ts';
import { createNerDetector, type NerDetector } from './detectors/ner.ts';
import {
  anonymizeChatRequest,
  createEmptyMapping,
  findBinaryAttachments,
  reidentifyChatResponse,
  type AnonymizeStats,
  type ChatCompletionRequest,
  type ChatCompletionResponse,
  type ChatMessage,
} from './engine/anonymizer.ts';
import { createStore, type SessionStore } from './store/redis.ts';
import { createSSEReidentifyStream } from './stream/reidentify.ts';

export type ServerConfig = Omit<AppConfig, 'blockBinaryAttachments' | 'ner'> & {
  blockBinaryAttachments?: boolean;
  ner?: Partial<NerConfig>;
};

export interface ServerDeps {
  logger?: FastifyServerOptions['logger'];
  store?: SessionStore;
  nerDetector?: Pick<NerDetector, 'enabled' | 'detect' | 'getStatus' | 'close'> & {
    warmup?: () => Promise<void>;
  };
  fetchImpl?: typeof globalThis.fetch;
}

const SESSION_ID_SAFE_REGEX = /^[A-Za-z0-9._:-]{1,128}$/;

function getErrorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function verifyBearerToken(authHeader: string | string[] | undefined, expectedToken: string): boolean {
  if (typeof authHeader !== 'string') return false;
  const match = /^Bearer\s+(.+)$/i.exec(authHeader.trim());
  if (!match) return false;

  const actualBuf = Buffer.from(match[1], 'utf8');
  const expectedBuf = Buffer.from(expectedToken, 'utf8');
  if (actualBuf.length !== expectedBuf.length) return false;

  return crypto.timingSafeEqual(actualBuf, expectedBuf);
}

function sendUnauthorized(reply: FastifyReply): FastifyReply {
  return reply.code(401).send({
    error: {
      message: 'Invalid or missing proxy authorization token',
      type: 'authentication_error',
    },
  });
}

function extractSeedText(messages: ChatMessage[] | undefined): string | null {
  if (!Array.isArray(messages) || messages.length === 0) return null;

  const target = messages.find((m) => m?.role === 'user') || messages[0];
  if (!target) return null;

  if (typeof target.content === 'string') {
    return target.content;
  }
  if (Array.isArray(target.content)) {
    return target.content
      .filter((part) => part?.type === 'text' && typeof part.text === 'string')
      .map((part) => part.text)
      .join('\n');
  }

  return JSON.stringify(target);
}

function sanitizeIdentifier(raw: string | string[] | undefined, hashPrefix: string): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;
  if (SESSION_ID_SAFE_REGEX.test(trimmed)) {
    return trimmed;
  }
  const digest = crypto.createHash('sha256').update(trimmed).digest('hex').slice(0, 24);
  return `${hashPrefix}-${digest}`;
}

function resolveTenantId(request: FastifyRequest): string {
  const candidates = [
    request.headers['x-tenant-id'],
    request.headers['x-openwebui-user-id'],
    request.headers['x-user-id'],
  ];

  for (const val of candidates) {
    const sanitized = sanitizeIdentifier(val, 'usr');
    if (sanitized) return sanitized;
  }

  return 'default';
}

function resolveSessionId(
  request: FastifyRequest,
  tenantId: string,
  body: ChatCompletionRequest,
): string {
  const candidates = [
    request.headers['x-session-id'],
    request.headers['x-openwebui-chat-id'],
  ];

  for (const val of candidates) {
    const sanitized = sanitizeIdentifier(val, 'hdr');
    if (sanitized) return sanitized;
  }

  const seedText = extractSeedText(body.messages);
  if (!seedText) {
    return crypto.randomUUID();
  }

  const model = typeof body.model === 'string' ? body.model : '';
  const digest = crypto
    .createHash('sha256')
    .update(`${tenantId}\n${model}\n${seedText}`)
    .digest('hex')
    .slice(0, 24);
  return `auto-${digest}`;
}

export function buildServer(config: ServerConfig, deps: ServerDeps = {}): FastifyInstance {
  const app = Fastify({
    logger: deps.logger ?? {
      level: config.nodeEnv === 'production' ? 'info' : 'debug',
    },
  });

  const nerConfig: Partial<NerConfig> = config.ner ?? { enabled: false };
  const blockBinaryAttachments = config.blockBinaryAttachments ?? true;
  const ownsStore = !deps.store;
  const store = deps.store ?? createStore({
    redisUrl: config.redisUrl,
    ttlSeconds: config.sessionTtlSeconds,
    logger: app.log,
  });

  const ownsNer = !deps.nerDetector;
  const nerDetector = deps.nerDetector ?? createNerDetector(nerConfig, {
    logger: app.log,
  });

  const fetchImpl = deps.fetchImpl ?? globalThis.fetch;

  if (ownsNer && nerDetector.enabled && nerConfig.warmup !== false) {
    void nerDetector.warmup?.();
  }

  app.addHook('onClose', async () => {
    if (ownsNer) {
      await nerDetector.close();
    }
    if (ownsStore) {
      await store.close();
    }
  });

  app.get('/health', async () => ({
    status: 'ok',
    store: store.type,
    blockBinaryAttachments,
    ner: nerDetector.getStatus(),
    uptime: Math.floor(process.uptime()),
  }));

  app.get('/v1/models', async (request, reply) => {
    if (!verifyBearerToken(request.headers.authorization, config.proxyAuthToken)) {
      return sendUnauthorized(reply);
    }

    let upstreamRes: Response;
    try {
      upstreamRes = await fetchImpl(`${config.upstreamApiUrl}/models`, {
        method: 'GET',
        headers: {
          authorization: `Bearer ${config.upstreamApiKey}`,
        },
      });
    } catch (err) {
      request.log.error({ err: getErrorMessage(err) }, 'Upstream /models request failed');
      return reply.code(502).send({
        error: {
          message: 'Upstream provider unreachable',
          type: 'upstream_error',
        },
      });
    }

    const contentType = upstreamRes.headers.get('content-type') || 'application/json';
    const bodyText = await upstreamRes.text();
    return reply.code(upstreamRes.status).header('content-type', contentType).send(bodyText);
  });

  app.post('/v1/chat/completions', async (request, reply) => {
    if (!verifyBearerToken(request.headers.authorization, config.proxyAuthToken)) {
      return sendUnauthorized(reply);
    }

    const rawBody = request.body;
    if (
      !rawBody
      || typeof rawBody !== 'object'
      || !Array.isArray((rawBody as Partial<ChatCompletionRequest>).messages)
    ) {
      return reply.code(400).send({
        error: {
          message: 'Request body must be a JSON object with a "messages" array',
          type: 'invalid_request_error',
        },
      });
    }

    const body = rawBody as ChatCompletionRequest;

    if (blockBinaryAttachments) {
      const blockedTypes = findBinaryAttachments(body);
      if (blockedTypes.length > 0) {
        request.log.warn({ blockedTypes }, 'Blocked request containing binary attachments');
        return reply.code(400).send({
          error: {
            message: `Binary attachments (${blockedTypes.join(', ')}) are blocked to prevent unredacted PII leaks. Extract text locally before sending, or set BLOCK_BINARY_ATTACHMENTS=false to override.`,
            type: 'invalid_request_error',
            code: 'binary_attachment_blocked',
          },
        });
      }
    }

    const tenantId = resolveTenantId(request);
    const sessionId = resolveSessionId(request, tenantId, body);
    const mapping = (await store.getMapping(sessionId, tenantId)) || createEmptyMapping();

    let redactedBody: ChatCompletionRequest;
    let stats: AnonymizeStats;
    try {
      ({ body: redactedBody, stats } = await anonymizeChatRequest(body, mapping, { nerDetector }));
    } catch (err) {
      if (nerConfig.failOpen) {
        request.log.warn(
          { tenantId, sessionId, err: getErrorMessage(err) },
          'NER detector failed; falling back to Layer 1 regex due to NER_FAIL_OPEN=true',
        );
        ({ body: redactedBody, stats } = await anonymizeChatRequest(body, mapping, {
          nerDetector: null,
        }));
      } else {
        request.log.error({ tenantId, sessionId, err: getErrorMessage(err) }, 'NER privacy engine failed');
        return reply.code(503).send({
          error: {
            message: 'NER privacy model unavailable',
            type: 'privacy_engine_error',
          },
        });
      }
    }

    if (stats.total > 0 || Object.keys(mapping.reverse).length > 0) {
      await store.saveMapping(sessionId, mapping, undefined, tenantId);
    }

    request.log.info(
      {
        tenantId,
        sessionId,
        redacted: stats.counts,
        totalRedacted: stats.total,
        stream: Boolean(redactedBody.stream),
        nerEnabled: nerDetector.enabled,
      },
      'Pseudonymized chat request',
    );

    if (config.debugLogRedacted) {
      request.log.info(
        { tenantId, sessionId, redactedMessages: redactedBody.messages },
        'DEBUG_LOG_REDACTED outbound messages',
      );
    }

    const abortController = new AbortController();
    const onClose = (): void => {
      if (!reply.raw.writableEnded) {
        abortController.abort();
      }
    };
    reply.raw.on('close', onClose);

    let upstreamRes: Response;
    try {
      upstreamRes = await fetchImpl(`${config.upstreamApiUrl}/chat/completions`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${config.upstreamApiKey}`,
        },
        body: JSON.stringify(redactedBody),
        signal: abortController.signal,
      });
    } catch (err) {
      reply.raw.off('close', onClose);
      if (abortController.signal.aborted) {
        return reply;
      }
      request.log.error({ err: getErrorMessage(err) }, 'Upstream /chat/completions request failed');
      return reply.code(502).send({
        error: {
          message: 'Upstream provider unreachable',
          type: 'upstream_error',
        },
      });
    }

    if (!upstreamRes.ok) {
      reply.raw.off('close', onClose);
      const contentType = upstreamRes.headers.get('content-type') || 'application/json';
      const errorText = await upstreamRes.text();
      return reply
        .code(upstreamRes.status)
        .header('content-type', contentType)
        .header('x-loky-tenant-id', tenantId)
        .header('x-loky-session-id', sessionId)
        .send(errorText);
    }

    const upstreamContentType = upstreamRes.headers.get('content-type') || '';
    if (
      redactedBody.stream === true
      && upstreamContentType.toLowerCase().includes('text/event-stream')
      && upstreamRes.body
    ) {
      const reidStream = createSSEReidentifyStream(mapping.reverse);
      const sourceStream = Readable.fromWeb(upstreamRes.body as unknown as NodeReadableStream);

      pipeline(sourceStream, reidStream, (err) => {
        reply.raw.off('close', onClose);
        if (err && !abortController.signal.aborted) {
          request.log.warn({ err: err.message, tenantId, sessionId }, 'SSE stream error');
        }
      });

      return reply
        .code(upstreamRes.status)
        .header('Content-Type', 'text/event-stream; charset=utf-8')
        .header('Cache-Control', 'no-cache, no-transform')
        .header('Connection', 'keep-alive')
        .header('X-Accel-Buffering', 'no')
        .header('X-Loky-Tenant-Id', tenantId)
        .header('X-Loky-Session-Id', sessionId)
        .send(reidStream);
    }

    let responseJson: ChatCompletionResponse;
    try {
      responseJson = (await upstreamRes.json()) as ChatCompletionResponse;
    } catch (err) {
      reply.raw.off('close', onClose);
      request.log.error({ err: getErrorMessage(err) }, 'Invalid JSON response from upstream');
      return reply.code(502).send({
        error: {
          message: 'Invalid JSON response from upstream provider',
          type: 'upstream_error',
        },
      });
    }

    reply.raw.off('close', onClose);
    const reidentified = reidentifyChatResponse(responseJson, mapping.reverse);

    return reply
      .code(upstreamRes.status)
      .header('X-Loky-Tenant-Id', tenantId)
      .header('X-Loky-Session-Id', sessionId)
      .send(reidentified);
  });

  return app;
}

const isMain = Boolean(process.argv[1]) && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) {
  dotenv.config();
  const config = loadConfig();
  const app = buildServer(config);

  const shutdown = async (signal: string): Promise<void> => {
    app.log.info({ signal }, 'Shutting down LokyProxy');
    try {
      await app.close();
      process.exit(0);
    } catch (err) {
      app.log.error({ err: getErrorMessage(err) }, 'Error during shutdown');
      process.exit(1);
    }
  };

  process.on('SIGINT', () => {
    void shutdown('SIGINT');
  });
  process.on('SIGTERM', () => {
    void shutdown('SIGTERM');
  });

  try {
    await app.listen({ host: config.host, port: config.port });
  } catch (err) {
    app.log.error({ err: getErrorMessage(err) }, 'Failed to start LokyProxy');
    process.exit(1);
  }
}
