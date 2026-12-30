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
import { createDocprocClient, type DocprocClient } from './attachments/docprocClient.ts';
import { AttachmentError } from './attachments/inspect.ts';
import { createOcrEngine, type OcrEngine } from './attachments/ocr.ts';
import { createAttachmentProcessor, type AttachmentProcessor } from './attachments/processor.ts';
import {
  loadConfig,
  type AppConfig,
  type AttachmentsConfig,
  type DocprocConfig,
  type ImageRedactionMode,
  type NerConfig,
  type OcrConfig,
  type PdfRedactionMode,
} from './config.ts';
import { createNerDetector, type NerDetector } from './detectors/ner.ts';
import {
  anonymizeChatRequest,
  createEmptyMapping,
  findBinaryAttachments,
  reidentifyChatResponse,
  type AnonymizeStats,
  type AttachmentOverrides,
  type ChatCompletionRequest,
  type ChatCompletionResponse,
  type ChatMessage,
} from './engine/anonymizer.ts';
import { createStore, type SessionStore } from './store/redis.ts';
import { createSSEReidentifyStream } from './stream/reidentify.ts';

export type ServerConfig = Omit<
  AppConfig,
  'blockBinaryAttachments' | 'maxBodyBytes' | 'attachments' | 'docproc' | 'ocr' | 'ner'
> & {
  blockBinaryAttachments?: boolean;
  maxBodyBytes?: number;
  attachments?: Partial<AttachmentsConfig>;
  docproc?: Partial<DocprocConfig>;
  ocr?: Partial<OcrConfig>;
  ner?: Partial<NerConfig>;
};

export interface ServerDeps {
  logger?: FastifyServerOptions['logger'];
  store?: SessionStore;
  nerDetector?: Pick<NerDetector, 'enabled' | 'detect' | 'getStatus' | 'close'> & {
    warmup?: () => Promise<void>;
  };
  ocrEngine?: OcrEngine;
  docprocClient?: DocprocClient;
  attachmentProcessor?: AttachmentProcessor;
  fetchImpl?: typeof globalThis.fetch;
}

const SESSION_ID_SAFE_REGEX = /^[A-Za-z0-9._:-]{1,128}$/;
const ALLOWED_IMAGE_MODE_OVERRIDES = new Set<string>(['visual_redact', 'extract_text', 'block']);
const ALLOWED_PDF_MODE_OVERRIDES = new Set<string>(['extract_text', 'visual_images', 'block']);

function getErrorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function readHeaderValue(raw: string | string[] | undefined): string | null {
  const value = Array.isArray(raw) ? raw[0] : raw;
  if (typeof value !== 'string') return null;
  const trimmed = value.trim().toLowerCase();
  return trimmed.length > 0 ? trimmed : null;
}

function resolveAttachmentOverrides(
  request: FastifyRequest,
  attachmentsConfig: Partial<AttachmentsConfig>,
): AttachmentOverrides | null {
  const imageMode = readHeaderValue(request.headers['x-loky-image-mode']);
  const pdfMode = readHeaderValue(request.headers['x-loky-pdf-mode']);

  if (!imageMode && !pdfMode) {
    return null;
  }

  const overrides: AttachmentOverrides = {};

  if (imageMode) {
    if (!ALLOWED_IMAGE_MODE_OVERRIDES.has(imageMode)) {
      throw new AttachmentError(
        400,
        'invalid_header_override',
        'Invalid X-Loky-Image-Mode header: allowed values are visual_redact, extract_text, block',
      );
    }
    if (attachmentsConfig.imageMode === 'block' && imageMode !== 'block') {
      throw new AttachmentError(
        400,
        'invalid_header_override',
        'X-Loky-Image-Mode cannot override server policy ATTACHMENT_IMAGE_MODE=block',
      );
    }
    overrides.imageMode = imageMode as ImageRedactionMode;
  }

  if (pdfMode) {
    if (!ALLOWED_PDF_MODE_OVERRIDES.has(pdfMode)) {
      throw new AttachmentError(
        400,
        'invalid_header_override',
        'Invalid X-Loky-Pdf-Mode header: allowed values are extract_text, visual_images, block',
      );
    }
    if (attachmentsConfig.pdfMode === 'block' && pdfMode !== 'block') {
      throw new AttachmentError(
        400,
        'invalid_header_override',
        'X-Loky-Pdf-Mode cannot override server policy ATTACHMENT_PDF_MODE=block',
      );
    }
    overrides.pdfMode = pdfMode as PdfRedactionMode;
  }

  return overrides;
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
    const pieces: string[] = [];
    for (const part of target.content) {
      if (part?.type === 'text' && typeof part.text === 'string') {
        pieces.push(part.text);
      } else if (part && typeof part === 'object') {
        const digest = crypto
          .createHash('sha256')
          .update(JSON.stringify(part))
          .digest('hex')
          .slice(0, 16);
        pieces.push(`att:${digest}`);
      }
    }
    return pieces.join('\n');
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
  const maxBodyBytes = config.maxBodyBytes ?? 25 * 1024 * 1024;
  const app = Fastify({
    bodyLimit: maxBodyBytes,
    logger: deps.logger ?? {
      level: config.nodeEnv === 'production' ? 'info' : 'debug',
    },
  });

  app.setErrorHandler((err: Error & { code?: string; statusCode?: number }, request, reply) => {
    if (err?.code === 'FST_ERR_CTP_BODY_TOO_LARGE') {
      return reply.code(413).send({
        error: {
          message: `Request body exceeds maximum allowed limit of ${Math.round(maxBodyBytes / (1024 * 1024))} MB`,
          type: 'invalid_request_error',
          code: 'payload_too_large',
        },
      });
    }
    request.log.error({ err: err.message, code: err.code }, 'Unhandled Fastify error');
    const statusCode = Number.isInteger(err?.statusCode) && (err.statusCode as number) >= 400
      ? (err.statusCode as number)
      : 500;
    return reply.code(statusCode).send({
      error: {
        message: statusCode >= 500 ? 'Internal server error' : err.message,
        type: statusCode >= 500 ? 'server_error' : 'invalid_request_error',
      },
    });
  });

  const nerConfig: Partial<NerConfig> = config.ner ?? { enabled: false };
  const attachmentsConfig: Partial<AttachmentsConfig> = config.attachments ?? {
    mode: config.blockBinaryAttachments === false ? 'passthrough' : 'block',
  };
  const blockBinaryAttachments = attachmentsConfig.mode === 'block';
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

  const docprocClient = deps.docprocClient ?? createDocprocClient(config.docproc, {
    fetchImpl,
    logger: app.log,
  });

  const ownsOcr = !deps.ocrEngine;
  const ocrConfig: Partial<OcrConfig> = config.ocr ?? {
    enabled: attachmentsConfig.mode === 'anonymize' && !docprocClient.enabled,
    warmup: false,
  };
  const ocrEngine = deps.ocrEngine ?? createOcrEngine(ocrConfig, {
    logger: app.log,
  });

  const attachmentProcessor = deps.attachmentProcessor ?? createAttachmentProcessor(attachmentsConfig, {
    ocrEngine,
    docprocClient,
    store,
    logger: app.log,
  });

  if (ownsNer && nerDetector.enabled && nerConfig.warmup !== false) {
    void nerDetector.warmup?.();
  }
  if (ownsOcr && ocrEngine.enabled && ocrConfig.warmup === true) {
    void ocrEngine.warmup?.();
  }

  app.addHook('onClose', async () => {
    if (ownsOcr) {
      await ocrEngine.close();
    }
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
    attachments: attachmentProcessor.getStatus(),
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
    const activeAttachmentProcessor = attachmentsConfig.mode === 'anonymize' ? attachmentProcessor : null;

    let attachmentOverrides: AttachmentOverrides | null = null;
    if (activeAttachmentProcessor) {
      try {
        attachmentOverrides = resolveAttachmentOverrides(request, attachmentsConfig);
      } catch (err) {
        if (err instanceof AttachmentError) {
          request.log.warn(
            { tenantId, sessionId, code: err.code, statusCode: err.statusCode },
            'Invalid attachment override header',
          );
          return reply.code(err.statusCode).send({
            error: {
              message: err.message,
              type: 'invalid_request_error',
              code: err.code,
            },
          });
        }
        throw err;
      }
    }

    let redactedBody: ChatCompletionRequest;
    let stats: AnonymizeStats;
    try {
      ({ body: redactedBody, stats } = await anonymizeChatRequest(body, mapping, {
        nerDetector,
        attachmentProcessor: activeAttachmentProcessor,
        attachmentOverrides,
        tenantId,
        sessionId,
      }));
    } catch (err) {
      if (err instanceof AttachmentError) {
        request.log.warn(
          { tenantId, sessionId, code: err.code, statusCode: err.statusCode },
          'Attachment processing rejected request',
        );
        return reply.code(err.statusCode).send({
          error: {
            message: err.message,
            type: err.statusCode >= 500 ? 'privacy_engine_error' : 'invalid_request_error',
            code: err.code,
          },
        });
      }
      if (nerConfig.failOpen) {
        request.log.warn(
          { tenantId, sessionId, err: getErrorMessage(err) },
          'NER detector failed; falling back to Layer 1 regex due to NER_FAIL_OPEN=true',
        );
        try {
          ({ body: redactedBody, stats } = await anonymizeChatRequest(body, mapping, {
            nerDetector: null,
            attachmentProcessor: activeAttachmentProcessor,
            attachmentOverrides,
            tenantId,
            sessionId,
          }));
        } catch (fallbackErr) {
          if (fallbackErr instanceof AttachmentError) {
            request.log.warn(
              { tenantId, sessionId, code: fallbackErr.code, statusCode: fallbackErr.statusCode },
              'Attachment processing rejected request',
            );
            return reply.code(fallbackErr.statusCode).send({
              error: {
                message: fallbackErr.message,
                type: fallbackErr.statusCode >= 500 ? 'privacy_engine_error' : 'invalid_request_error',
                code: fallbackErr.code,
              },
            });
          }
          throw fallbackErr;
        }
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
