import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, describe, it } from 'node:test';
import sharp from 'sharp';
import type { ChatCompletionRequest, ChatMessageContentPart } from '../src/engine/anonymizer.ts';
import { buildServer } from '../src/server.ts';

interface RecordedRequest {
  path: string;
  auth: string | undefined;
  headers?: http.IncomingHttpHeaders;
  body?: ChatCompletionRequest;
}

interface MockUpstream {
  url: string;
  receivedRequests: RecordedRequest[];
  close: () => Promise<void>;
}

interface HealthResponse {
  status: string;
  store: string;
  blockBinaryAttachments: boolean;
  attachments?: {
    mode: string;
    engine: string;
    imageMode: string;
    pdfMode: string;
    docproc: { enabled: boolean };
    ocr: { enabled: boolean };
  };
  ner: {
    enabled: boolean;
    ready: boolean;
  };
}

interface ModelsResponse {
  data: Array<{ id: string }>;
}

interface ErrorResponse {
  error: {
    message: string;
    code?: string;
  };
}

interface JsonChatResponse {
  choices: Array<{
    message: {
      content: string;
    };
  }>;
}

function getPort(address: AddressInfo | string | null): number {
  if (!address || typeof address === 'string') {
    throw new Error('Expected server to listen on a TCP port');
  }
  return address.port;
}

function startMockUpstream(): Promise<MockUpstream> {
  const receivedRequests: RecordedRequest[] = [];

  const server = http.createServer(async (req, res) => {
    if (req.url === '/v1/models' && req.method === 'GET') {
      receivedRequests.push({ path: req.url, auth: req.headers.authorization });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ object: 'list', data: [{ id: 'mock-model', object: 'model' }] }));
      return;
    }

    if (req.url === '/v1/chat/completions' && req.method === 'POST') {
      const chunks: Buffer[] = [];
      for await (const chunk of req) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as ChatCompletionRequest;
      receivedRequests.push({
        path: req.url,
        auth: req.headers.authorization,
        headers: req.headers,
        body,
      });

      if (body.stream) {
        res.writeHead(200, {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-cache',
        });

        const firstContent = body.messages[0]?.content;
        const fragments = typeof firstContent === 'string' && firstContent.includes('[PERSON_1]')
          ? ['Cliente: [PER', 'SON_1] | DNI: [D', 'NI_1]']
          : ['DNI: [D', 'NI_', '1] | IBAN: [IB', 'AN_1]'];

        for (const fragment of fragments) {
          res.write(`data: ${JSON.stringify({
            id: 'chatcmpl-stream',
            object: 'chat.completion.chunk',
            created: 1,
            model: body.model,
            choices: [{ index: 0, delta: { content: fragment }, finish_reason: null }],
          })}\n\n`);
        }
        res.write(`data: ${JSON.stringify({
          id: 'chatcmpl-stream',
          object: 'chat.completion.chunk',
          created: 1,
          model: body.model,
          choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
        })}\n\n`);
        res.write('data: [DONE]\n\n');
        res.end();
        return;
      }

      const rawLast = body.messages[body.messages.length - 1]?.content;
      const lastUserText = Array.isArray(rawLast)
        ? rawLast.filter((p) => p?.type === 'text' && typeof p.text === 'string').map((p) => p.text).join('\n')
        : (rawLast || '');
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        id: 'chatcmpl-json',
        object: 'chat.completion',
        created: 1,
        model: body.model,
        choices: [{
          index: 0,
          message: { role: 'assistant', content: `Eco: ${lastUserText}` },
          finish_reason: 'stop',
        }],
      }));
      return;
    }

    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'Not found' } }));
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const port = getPort(server.address());
      resolve({
        url: `http://127.0.0.1:${port}/v1`,
        receivedRequests,
        close: () => new Promise<void>((r) => server.close(() => r())),
      });
    });
  });
}

function parseSSEText(raw: string): string {
  let content = '';
  for (const line of raw.split('\n')) {
    if (!line.startsWith('data:')) continue;
    const data = line.slice(5).trim();
    if (data === '[DONE]') continue;
    const parsed = JSON.parse(data) as {
      choices?: Array<{ delta?: { content?: string } }>;
    };
    content += parsed.choices?.[0]?.delta?.content || '';
  }
  return content;
}

describe('LokyProxy server end-to-end', () => {
  let upstream: MockUpstream;
  let app: ReturnType<typeof buildServer>;
  let baseUrl: string;
  const proxyToken = 'proxy-secret-token';
  const upstreamKey = 'sk-upstream-secret';

  before(async () => {
    upstream = await startMockUpstream();
    app = buildServer(
      {
        port: 0,
        host: '127.0.0.1',
        nodeEnv: 'test',
        proxyAuthToken: proxyToken,
        upstreamApiUrl: upstream.url,
        upstreamApiKey: upstreamKey,
        redisUrl: null,
        sessionTtlSeconds: 600,
        debugLogRedacted: false,
        ner: { enabled: false },
      },
      { logger: false },
    );

    await app.listen({ host: '127.0.0.1', port: 0 });
    const port = getPort(app.server.address());
    baseUrl = `http://127.0.0.1:${port}`;
  });

  after(async () => {
    await app.close();
    await upstream.close();
  });

  it('serves /health without authentication including NER status', async () => {
    const res = await fetch(`${baseUrl}/health`);
    assert.equal(res.status, 200);
    const body = (await res.json()) as HealthResponse;
    assert.equal(body.status, 'ok');
    assert.equal(body.store, 'memory');
    assert.equal(body.blockBinaryAttachments, true);
    assert.deepEqual(body.ner.enabled, false);
  });

  it('enforces bearer authentication on /v1/models and /v1/chat/completions', async () => {
    const resModelsNoAuth = await fetch(`${baseUrl}/v1/models`);
    assert.equal(resModelsNoAuth.status, 401);

    const resModelsOk = await fetch(`${baseUrl}/v1/models`, {
      headers: { authorization: `Bearer ${proxyToken}` },
    });
    assert.equal(resModelsOk.status, 200);
    const models = (await resModelsOk.json()) as ModelsResponse;
    assert.equal(models.data[0].id, 'mock-model');

    const resChatBadAuth = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        authorization: 'Bearer wrong-token',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ model: 'mock-model', messages: [] }),
    });
    assert.equal(resChatBadAuth.status, 401);
  });

  it('returns 400 on malformed request body', async () => {
    const res = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${proxyToken}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ model: 'mock-model' }),
    });
    assert.equal(res.status, 400);
  });

  it('pseudonymizes outbound JSON requests and re-identifies responses', async () => {
    const dni = '12345678Z';
    const iban = 'ES91 2100 0418 4502 0005 1332';
    const email = 'ana@ejemplo.es';

    const res = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${proxyToken}`,
        'content-type': 'application/json',
        'x-session-id': 'sess-json-1',
      },
      body: JSON.stringify({
        model: 'mock-model',
        stream: false,
        messages: [
          { role: 'user', content: `DNI ${dni}, IBAN ${iban}, email ${email}` },
        ],
      }),
    });

    assert.equal(res.status, 200);
    assert.equal(res.headers.get('x-loky-session-id'), 'sess-json-1');

    const lastUpstream = upstream.receivedRequests.at(-1);
    assert.ok(lastUpstream?.body);
    assert.equal(lastUpstream.auth, `Bearer ${upstreamKey}`);
    const sentContent = lastUpstream.body.messages[0].content;
    assert.equal(sentContent, 'DNI [DNI_1], IBAN [IBAN_1], email [EMAIL_1]');

    const json = (await res.json()) as JsonChatResponse;
    assert.equal(json.choices[0].message.content, `Eco: DNI ${dni}, IBAN ${iban}, email ${email}`);
  });

  it('re-identifies SSE streams with split placeholders and sets proxy headers', async () => {
    const dni = '12345678Z';
    const iban = 'ES91 2100 0418 4502 0005 1332';

    const res = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${proxyToken}`,
        'content-type': 'application/json',
        'x-session-id': 'sess-sse-1',
      },
      body: JSON.stringify({
        model: 'mock-model',
        stream: true,
        messages: [
          { role: 'user', content: `Datos ${dni} y ${iban}` },
        ],
      }),
    });

    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type') || '', /text\/event-stream/);
    assert.match(res.headers.get('cache-control') || '', /no-cache/);
    assert.equal(res.headers.get('x-accel-buffering'), 'no');

    const rawSSE = await res.text();
    assert.equal(parseSSEText(rawSSE), `DNI: ${dni} | IBAN: ${iban}`);
  });

  it('maintains session consistency automatically via conversation hash when X-Session-Id is absent', async () => {
    const payload1 = {
      model: 'mock-model',
      messages: [{ role: 'user', content: 'Hola, mi DNI es 12345678Z' }],
    };
    const res1 = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${proxyToken}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify(payload1),
    });
    const autoSession1 = res1.headers.get('x-loky-session-id');
    assert.ok(autoSession1);
    assert.match(autoSession1, /^auto-/);
    assert.equal(autoSession1.includes('12345678'), false);

    const payload2 = {
      model: 'mock-model',
      messages: [
        { role: 'user', content: 'Hola, mi DNI es 12345678Z' },
        { role: 'assistant', content: 'Entendido.' },
        { role: 'user', content: 'Confirma el DNI 12345678Z y añade 00000000T' },
      ],
    };
    const res2 = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${proxyToken}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify(payload2),
    });
    const autoSession2 = res2.headers.get('x-loky-session-id');
    assert.equal(autoSession2, autoSession1);

    const sentLast = upstream.receivedRequests.at(-1)?.body?.messages[2].content;
    assert.equal(sentLast, 'Confirma el DNI [DNI_1] y añade [DNI_2]');

    const json2 = (await res2.json()) as JsonChatResponse;
    assert.equal(json2.choices[0].message.content, 'Eco: Confirma el DNI 12345678Z y añade 00000000T');
  });

  it('blocks binary attachments by default and allows them only when BLOCK_BINARY_ATTACHMENTS=false', async () => {
    const beforeCount = upstream.receivedRequests.length;
    const blockedRes = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${proxyToken}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: 'mock-model',
        messages: [
          {
            role: 'user',
            content: [
              { type: 'text', text: 'Revisa este DNI 12345678Z' },
              { type: 'image_url', image_url: { url: 'data:image/png;base64,abc' } },
              { type: 'file', file: { filename: 'contrato.pdf', file_data: 'abc' } },
            ],
          },
        ],
      }),
    });

    assert.equal(blockedRes.status, 400);
    const blockedJson = (await blockedRes.json()) as ErrorResponse;
    assert.equal(blockedJson.error.code, 'binary_attachment_blocked');
    assert.match(blockedJson.error.message, /image_url/);
    assert.match(blockedJson.error.message, /file/);
    assert.equal(upstream.receivedRequests.length, beforeCount);

    const allowApp = buildServer(
      {
        port: 0,
        host: '127.0.0.1',
        nodeEnv: 'test',
        proxyAuthToken: proxyToken,
        upstreamApiUrl: upstream.url,
        upstreamApiKey: upstreamKey,
        redisUrl: null,
        sessionTtlSeconds: 600,
        debugLogRedacted: false,
        blockBinaryAttachments: false,
        ner: { enabled: false },
      },
      { logger: false },
    );

    await allowApp.listen({ host: '127.0.0.1', port: 0 });
    const allowUrl = `http://127.0.0.1:${getPort(allowApp.server.address())}`;

    try {
      const allowedRes = await fetch(`${allowUrl}/v1/chat/completions`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${proxyToken}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          model: 'mock-model',
          messages: [
            {
              role: 'user',
              content: [
                { type: 'text', text: 'Revisa este DNI 12345678Z' },
                { type: 'image_url', image_url: { url: 'data:image/png;base64,abc' } },
              ],
            },
          ],
        }),
      });
      assert.equal(allowedRes.status, 200);
      const forwarded = upstream.receivedRequests.at(-1)?.body?.messages[0].content as ChatMessageContentPart[];
      assert.equal(forwarded[0].text, 'Revisa este DNI [DNI_1]');
      assert.equal(forwarded[1].type, 'image_url');
    } finally {
      await allowApp.close();
    }
  });

  it('isolates OpenWebUI users and chats in the store and strips identity headers upstream', async () => {
    const resUserA = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${proxyToken}`,
        'content-type': 'application/json',
        'x-openwebui-user-id': 'user-a',
        'x-openwebui-chat-id': 'chat-shared',
        'x-openwebui-user-email': 'maria@despacho.es',
        'x-openwebui-user-name': 'María García',
      },
      body: JSON.stringify({
        model: 'mock-model',
        messages: [{ role: 'user', content: 'Mi DNI es 12345678Z' }],
      }),
    });

    assert.equal(resUserA.status, 200);
    assert.equal(resUserA.headers.get('x-loky-tenant-id'), 'user-a');
    assert.equal(resUserA.headers.get('x-loky-session-id'), 'chat-shared');
    const upstreamReqA = upstream.receivedRequests.at(-1);
    assert.ok(upstreamReqA?.headers);
    assert.equal(upstreamReqA.headers['x-openwebui-user-email'], undefined);
    assert.equal(upstreamReqA.headers['x-openwebui-user-name'], undefined);
    assert.equal(upstreamReqA.headers['x-openwebui-user-id'], undefined);
    assert.equal(((await resUserA.json()) as JsonChatResponse).choices[0].message.content, 'Eco: Mi DNI es 12345678Z');

    // Different user with the exact same chat ID and a different DNI must get its own isolated [DNI_1]
    const resUserB = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${proxyToken}`,
        'content-type': 'application/json',
        'x-openwebui-user-id': 'user-b',
        'x-openwebui-chat-id': 'chat-shared',
      },
      body: JSON.stringify({
        model: 'mock-model',
        messages: [{ role: 'user', content: 'Mi DNI es 00000000T' }],
      }),
    });

    assert.equal(resUserB.status, 200);
    assert.equal(resUserB.headers.get('x-loky-tenant-id'), 'user-b');
    assert.equal(upstream.receivedRequests.at(-1)?.body?.messages[0].content, 'Mi DNI es [DNI_1]');
    assert.equal(((await resUserB.json()) as JsonChatResponse).choices[0].message.content, 'Eco: Mi DNI es 00000000T');
  });

  it('derives distinct auto session IDs for different tenants with identical prompts', async () => {
    const resTenantA = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${proxyToken}`,
        'content-type': 'application/json',
        'x-tenant-id': 'tenant-a',
      },
      body: JSON.stringify({
        model: 'mock-model',
        messages: [{ role: 'user', content: 'Hola' }],
      }),
    });

    const resTenantB = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${proxyToken}`,
        'content-type': 'application/json',
        'x-tenant-id': 'tenant-b',
      },
      body: JSON.stringify({
        model: 'mock-model',
        messages: [{ role: 'user', content: 'Hola' }],
      }),
    });

    const sessA = resTenantA.headers.get('x-loky-session-id');
    const sessB = resTenantB.headers.get('x-loky-session-id');
    assert.match(sessA || '', /^auto-/);
    assert.match(sessB || '', /^auto-/);
    assert.notEqual(sessA, sessB);
  });
});

describe('LokyProxy hybrid NER integration', () => {
  let upstream: MockUpstream;

  before(async () => {
    upstream = await startMockUpstream();
  });

  after(async () => {
    await upstream.close();
  });

  it('redacts PERSON/ORG/ADDRESS/CARD/NSS and re-identifies SSE stream', async () => {
    const mockNer = {
      enabled: true,
      async detect(text: string) {
        const out = [];
        const pIdx = text.indexOf('María García');
        if (pIdx !== -1) {
          out.push({
            type: 'PERSON' as const,
            raw: 'María García',
            canonical: 'maría garcía',
            start: pIdx,
            end: pIdx + 12,
            score: 0.99,
            source: 'ner' as const,
          });
        }
        return out;
      },
      getStatus() {
        return { enabled: true, ready: true, loading: false, model: 'mock', entities: ['PERSON'], error: null };
      },
      async close() {},
    };

    const app = buildServer(
      {
        port: 0,
        host: '127.0.0.1',
        nodeEnv: 'test',
        proxyAuthToken: 'secret',
        upstreamApiUrl: upstream.url,
        upstreamApiKey: 'sk-test',
        redisUrl: null,
        sessionTtlSeconds: 600,
        debugLogRedacted: false,
        ner: { enabled: true, failOpen: false, warmup: false },
      },
      { logger: false, nerDetector: mockNer },
    );

    await app.listen({ host: '127.0.0.1', port: 0 });
    const url = `http://127.0.0.1:${getPort(app.server.address())}`;

    try {
      const health = (await (await fetch(`${url}/health`)).json()) as HealthResponse;
      assert.equal(health.ner.ready, true);

      const res = await fetch(`${url}/v1/chat/completions`, {
        method: 'POST',
        headers: {
          authorization: 'Bearer secret',
          'content-type': 'application/json',
          'x-session-id': 'ner-sse-1',
        },
        body: JSON.stringify({
          model: 'mock-model',
          stream: true,
          messages: [{ role: 'user', content: 'María García tiene DNI 12345678Z' }],
        }),
      });

      assert.equal(res.status, 200);
      assert.equal(upstream.receivedRequests.at(-1)?.body?.messages[0].content, '[PERSON_1] tiene DNI [DNI_1]');
      assert.equal(parseSSEText(await res.text()), 'Cliente: María García | DNI: 12345678Z');
    } finally {
      await app.close();
    }
  });

  it('returns 503 when NER fails and failOpen is false, and falls back when failOpen is true', async () => {
    const failingNer = {
      enabled: true,
      async detect() {
        throw new Error('ONNX runtime unavailable');
      },
      getStatus() {
        return { enabled: true, ready: false, loading: false, model: 'mock', entities: ['PERSON'], error: 'ONNX runtime unavailable' };
      },
      async close() {},
    };

    const failClosedApp = buildServer(
      {
        port: 0,
        host: '127.0.0.1',
        nodeEnv: 'test',
        proxyAuthToken: 'secret',
        upstreamApiUrl: upstream.url,
        upstreamApiKey: 'sk-test',
        redisUrl: null,
        sessionTtlSeconds: 600,
        debugLogRedacted: false,
        ner: { enabled: true, failOpen: false, warmup: false },
      },
      { logger: false, nerDetector: failingNer },
    );

    const failOpenApp = buildServer(
      {
        port: 0,
        host: '127.0.0.1',
        nodeEnv: 'test',
        proxyAuthToken: 'secret',
        upstreamApiUrl: upstream.url,
        upstreamApiKey: 'sk-test',
        redisUrl: null,
        sessionTtlSeconds: 600,
        debugLogRedacted: false,
        ner: { enabled: true, failOpen: true, warmup: false },
      },
      { logger: false, nerDetector: failingNer },
    );

    await failClosedApp.listen({ host: '127.0.0.1', port: 0 });
    await failOpenApp.listen({ host: '127.0.0.1', port: 0 });

    try {
      const closedUrl = `http://127.0.0.1:${getPort(failClosedApp.server.address())}`;
      const resClosed = await fetch(`${closedUrl}/v1/chat/completions`, {
        method: 'POST',
        headers: { authorization: 'Bearer secret', 'content-type': 'application/json' },
        body: JSON.stringify({
          model: 'mock-model',
          messages: [{ role: 'user', content: 'María García tiene DNI 12345678Z' }],
        }),
      });
      assert.equal(resClosed.status, 503);

      const openUrl = `http://127.0.0.1:${getPort(failOpenApp.server.address())}`;
      const resOpen = await fetch(`${openUrl}/v1/chat/completions`, {
        method: 'POST',
        headers: { authorization: 'Bearer secret', 'content-type': 'application/json' },
        body: JSON.stringify({
          model: 'mock-model',
          messages: [{ role: 'user', content: 'María García tiene DNI 12345678Z' }],
        }),
      });
      assert.equal(resOpen.status, 200);
      assert.equal(upstream.receivedRequests.at(-1)?.body?.messages[0].content, 'María García tiene DNI [DNI_1]');
    } finally {
      await failClosedApp.close();
      await failOpenApp.close();
    }
  });
});

function buildMinimalPdfBuffer(text: string): Buffer {
  const content = `BT /F1 12 Tf 40 720 Td (${text.replace(/[()\\]/g, '\\$&')}) Tj ET`;
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [4 0 R] /Count 1 >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents 5 0 R >>',
    `<< /Length ${Buffer.byteLength(content, 'ascii')} >>\nstream\n${content}\nendstream`,
  ];
  let pdf = '%PDF-1.4\n';
  const offsets = [0];
  for (let i = 0; i < objects.length; i += 1) {
    offsets.push(Buffer.byteLength(pdf, 'ascii'));
    pdf += `${i + 1} 0 obj\n${objects[i]}\nendobj\n`;
  }
  const xref = Buffer.byteLength(pdf, 'ascii');
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i < offsets.length; i += 1) {
    pdf += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  }
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(pdf, 'ascii');
}

describe('LokyProxy multimodal attachments integration', () => {
  let upstream: MockUpstream;
  let pngBase64: string;
  let pngDataUri: string;

  before(async () => {
    upstream = await startMockUpstream();
    const pngBuf = await sharp({
      create: { width: 320, height: 140, channels: 3, background: { r: 255, g: 255, b: 255 } },
    }).png().toBuffer();
    pngBase64 = pngBuf.toString('base64');
    pngDataUri = `data:image/png;base64,${pngBase64}`;
  });

  after(async () => {
    await upstream.close();
  });

  it('visually redacts images, appends placeholder note, caches multi-turn OCR, and re-identifies responses', async () => {
    let ocrCalls = 0;
    const mockOcr = {
      enabled: true,
      async recognize() {
        ocrCalls += 1;
        return {
          text: 'DNI 12345678Z',
          words: [
            { text: 'DNI', bbox: { x0: 20, y0: 40, x1: 70, y1: 70 }, lineIndex: 0 },
            { text: '12345678Z', bbox: { x0: 80, y0: 40, x1: 210, y1: 70 }, lineIndex: 0 },
          ],
        };
      },
      async warmup() {},
      getStatus() {
        return { enabled: true, ready: true, loading: false, languages: ['spa', 'eng'], error: null };
      },
      async close() {},
    };

    const app = buildServer(
      {
        port: 0,
        host: '127.0.0.1',
        nodeEnv: 'test',
        proxyAuthToken: 'secret',
        upstreamApiUrl: upstream.url,
        upstreamApiKey: 'sk-test',
        redisUrl: null,
        sessionTtlSeconds: 600,
        debugLogRedacted: false,
        attachments: {
          mode: 'anonymize',
          imageMode: 'visual_redact',
          pdfMode: 'extract_text',
          maxFileSizeBytes: 5 * 1024 * 1024,
          maxPages: 10,
          maxAttachmentsPerRequest: 5,
          allowRemoteUrls: false,
          appendPlaceholderNote: true,
        },
        ocr: { enabled: true, languages: ['spa', 'eng'], warmup: false },
        ner: { enabled: false },
      },
      { logger: false, ocrEngine: mockOcr },
    );

    await app.listen({ host: '127.0.0.1', port: 0 });
    const url = `http://127.0.0.1:${getPort(app.server.address())}`;

    try {
      const health = (await (await fetch(`${url}/health`)).json()) as HealthResponse;
      assert.equal(health.blockBinaryAttachments, false);
      assert.equal(health.attachments?.mode, 'anonymize');
      assert.equal(health.attachments?.imageMode, 'visual_redact');

      // Turn 1: attachment-only message gets deterministic auto session ID
      const res1 = await fetch(`${url}/v1/chat/completions`, {
        method: 'POST',
        headers: {
          authorization: 'Bearer secret',
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          model: 'mock-model',
          messages: [{
            role: 'user',
            content: [{ type: 'image_url', image_url: { url: pngDataUri } }],
          }],
        }),
      });

      assert.equal(res1.status, 200);
      const sess1 = res1.headers.get('x-loky-session-id');
      assert.match(sess1 || '', /^auto-/);
      assert.equal(ocrCalls, 1);

      const sentParts = upstream.receivedRequests.at(-1)?.body?.messages[0].content as ChatMessageContentPart[];
      assert.equal(sentParts[0].type, 'image_url');
      const sentImgUrl = (sentParts[0].image_url as { url: string }).url;
      assert.match(sentImgUrl, /^data:image\/png;base64,/);
      assert.notEqual(sentImgUrl, pngDataUri, 'image must be visually modified');
      assert.equal(sentParts[1].type, 'text');
      assert.match(String(sentParts[1].text), /\[DNI_1\]/);

      const json1 = (await res1.json()) as JsonChatResponse;
      assert.match(json1.choices[0].message.content, /12345678Z/);

      // Turn 2: same image in same session must hit redacted attachment cache (OCR not called again)
      const res2 = await fetch(`${url}/v1/chat/completions`, {
        method: 'POST',
        headers: {
          authorization: 'Bearer secret',
          'content-type': 'application/json',
          'x-session-id': sess1 as string,
        },
        body: JSON.stringify({
          model: 'mock-model',
          messages: [{
            role: 'user',
            content: [{ type: 'image_url', image_url: { url: pngDataUri } }],
          }],
        }),
      });

      assert.equal(res2.status, 200);
      assert.equal(ocrCalls, 1, 'second turn should reuse cached redacted image');

      // PDF extraction + filename neutralization + re-identification
      const pdfBuf = buildMinimalPdfBuffer('Contrato privado de cliente con DNI 12345678Z y email ana@despacho.es');
      const pdfRes = await fetch(`${url}/v1/chat/completions`, {
        method: 'POST',
        headers: {
          authorization: 'Bearer secret',
          'content-type': 'application/json',
          'x-session-id': 'pdf-sess-1',
        },
        body: JSON.stringify({
          model: 'mock-model',
          messages: [{
            role: 'user',
            content: [{
              type: 'file',
              file: {
                filename: 'Nomina_Maria_Garcia_12345678Z.pdf',
                file_data: `data:application/pdf;base64,${pdfBuf.toString('base64')}`,
              },
            }],
          }],
        }),
      });

      assert.equal(pdfRes.status, 200);
      const sentPdfParts = upstream.receivedRequests.at(-1)?.body?.messages[0].content as ChatMessageContentPart[];
      const sentPdfText = String(sentPdfParts[0].text);
      assert.equal(sentPdfText.includes('Nomina_Maria_Garcia'), false);
      assert.equal(sentPdfText.includes('12345678Z'), false);
      assert.equal(sentPdfText.includes('ana@despacho.es'), false);
      assert.match(sentPdfText, /documento_1\.pdf/);
      assert.match(sentPdfText, /\[DNI_1\]/);
      assert.match(sentPdfText, /\[EMAIL_1\]/);

      const pdfJson = (await pdfRes.json()) as JsonChatResponse;
      assert.match(pdfJson.choices[0].message.content, /12345678Z/);
      assert.match(pdfJson.choices[0].message.content, /ana@despacho\.es/);
    } finally {
      await app.close();
    }
  });

  it('rejects remote URLs, input_audio, oversized files, and OCR failures fail-closed', async () => {
    const failingOcr = {
      enabled: true,
      async recognize() {
        throw new Error('Tesseract worker crashed');
      },
      async warmup() {},
      getStatus() {
        return { enabled: true, ready: false, loading: false, languages: ['spa'], error: 'crashed' };
      },
      async close() {},
    };

    const app = buildServer(
      {
        port: 0,
        host: '127.0.0.1',
        nodeEnv: 'test',
        proxyAuthToken: 'secret',
        upstreamApiUrl: upstream.url,
        upstreamApiKey: 'sk-test',
        redisUrl: null,
        sessionTtlSeconds: 600,
        debugLogRedacted: false,
        attachments: {
          mode: 'anonymize',
          imageMode: 'visual_redact',
          pdfMode: 'extract_text',
          maxFileSizeBytes: 512,
          maxPages: 10,
          maxAttachmentsPerRequest: 5,
          allowRemoteUrls: false,
        },
        ocr: { enabled: true, languages: ['spa'], warmup: false },
        ner: { enabled: false },
      },
      { logger: false, ocrEngine: failingOcr },
    );

    await app.listen({ host: '127.0.0.1', port: 0 });
    const url = `http://127.0.0.1:${getPort(app.server.address())}`;
    const post = (content: ChatMessageContentPart[]): Promise<Response> => fetch(`${url}/v1/chat/completions`, {
      method: 'POST',
      headers: { authorization: 'Bearer secret', 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'mock-model', messages: [{ role: 'user', content }] }),
    });

    try {
      const remoteRes = await post([{ type: 'image_url', image_url: { url: 'https://example.com/dni.png' } }]);
      assert.equal(remoteRes.status, 400);
      assert.equal(((await remoteRes.json()) as ErrorResponse).error.code, 'remote_attachment_blocked');

      const audioRes = await post([{ type: 'input_audio', input_audio: { data: 'AA==', format: 'wav' } }]);
      assert.equal(audioRes.status, 400);
      assert.equal(((await audioRes.json()) as ErrorResponse).error.code, 'unsupported_attachment_type');

      const bigB64 = Buffer.alloc(1024, 0x41).toString('base64');
      const bigRes = await post([{ type: 'file', file: { filename: 'big.txt', file_data: `data:text/plain;base64,${bigB64}` } }]);
      assert.equal(bigRes.status, 413);
      assert.equal(((await bigRes.json()) as ErrorResponse).error.code, 'attachment_too_large');

      const tinyPng = await sharp({
        create: { width: 10, height: 10, channels: 3, background: { r: 255, g: 255, b: 255 } },
      }).png().toBuffer();
      const ocrFailRes = await post([{ type: 'image_url', image_url: { url: `data:image/png;base64,${tinyPng.toString('base64')}` } }]);
      assert.equal(ocrFailRes.status, 503);
      assert.equal(((await ocrFailRes.json()) as ErrorResponse).error.code, 'attachment_processing_unavailable');
    } finally {
      await app.close();
    }
  });

  it('supports X-Loky-Image-Mode and X-Loky-Pdf-Mode per-request overrides with isolated cache keys and header stripping', async () => {
    let ocrCalls = 0;
    const mockOcr = {
      enabled: true,
      async recognize() {
        ocrCalls += 1;
        return {
          text: 'DNI 12345678Z',
          words: [
            { text: 'DNI', bbox: { x0: 20, y0: 40, x1: 70, y1: 70 }, lineIndex: 0 },
            { text: '12345678Z', bbox: { x0: 80, y0: 40, x1: 210, y1: 70 }, lineIndex: 0 },
          ],
        };
      },
      async warmup() {},
      getStatus() {
        return { enabled: true, ready: true, loading: false, languages: ['spa', 'eng'], error: null };
      },
      async close() {},
    };

    const app = buildServer(
      {
        port: 0,
        host: '127.0.0.1',
        nodeEnv: 'test',
        proxyAuthToken: 'secret',
        upstreamApiUrl: upstream.url,
        upstreamApiKey: 'sk-test',
        redisUrl: null,
        sessionTtlSeconds: 600,
        debugLogRedacted: false,
        attachments: {
          mode: 'anonymize',
          imageMode: 'visual_redact',
          pdfMode: 'extract_text',
          maxFileSizeBytes: 5 * 1024 * 1024,
          maxPages: 10,
          maxAttachmentsPerRequest: 5,
          allowRemoteUrls: false,
          appendPlaceholderNote: true,
        },
        ocr: { enabled: true, languages: ['spa', 'eng'], warmup: false },
        ner: { enabled: false },
      },
      { logger: false, ocrEngine: mockOcr },
    );

    await app.listen({ host: '127.0.0.1', port: 0 });
    const url = `http://127.0.0.1:${getPort(app.server.address())}`;
    const postWithHeaders = (
      content: ChatMessageContentPart[],
      extraHeaders: Record<string, string> = {},
    ): Promise<Response> => fetch(`${url}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        authorization: 'Bearer secret',
        'content-type': 'application/json',
        'x-session-id': 'override-sess-1',
        ...extraHeaders,
      },
      body: JSON.stringify({ model: 'mock-model', messages: [{ role: 'user', content }] }),
    });

    try {
      const resVisual = await postWithHeaders([{ type: 'image_url', image_url: { url: pngDataUri } }]);
      assert.equal(resVisual.status, 200);
      assert.equal(ocrCalls, 1);
      const visualParts = upstream.receivedRequests.at(-1)?.body?.messages[0].content as ChatMessageContentPart[];
      assert.equal(visualParts[0].type, 'image_url');

      const resText = await postWithHeaders(
        [{ type: 'image_url', image_url: { url: pngDataUri } }],
        { 'x-loky-image-mode': 'extract_text' },
      );
      assert.equal(resText.status, 200);
      assert.equal(ocrCalls, 2);
      const upstreamTextReq = upstream.receivedRequests.at(-1);
      assert.equal(upstreamTextReq?.headers?.['x-loky-image-mode'], undefined);
      const textParts = upstreamTextReq?.body?.messages[0].content as ChatMessageContentPart[];
      assert.equal(textParts[0].type, 'text');
      assert.match(String(textParts[0].text), /\[DNI_1\]/);

      const resTextCached = await postWithHeaders(
        [{ type: 'image_url', image_url: { url: pngDataUri } }],
        { 'x-loky-image-mode': 'extract_text' },
      );
      assert.equal(resTextCached.status, 200);
      assert.equal(ocrCalls, 2);

      const pdfBuf = buildMinimalPdfBuffer('Contrato DNI 12345678Z');
      const resPdfVisual = await postWithHeaders(
        [{
          type: 'file',
          file: {
            filename: 'secreto.pdf',
            file_data: `data:application/pdf;base64,${pdfBuf.toString('base64')}`,
          },
        }],
        { 'x-loky-pdf-mode': 'visual_images' },
      );
      assert.equal(resPdfVisual.status, 200);
      const upstreamPdfReq = upstream.receivedRequests.at(-1);
      assert.equal(upstreamPdfReq?.headers?.['x-loky-pdf-mode'], undefined);
      const pdfVisualParts = upstreamPdfReq?.body?.messages[0].content as ChatMessageContentPart[];
      assert.equal(pdfVisualParts[0].type, 'image_url');
      assert.match((pdfVisualParts[0].image_url as { url: string }).url, /^data:image\/png;base64,/);
      assert.equal(pdfVisualParts[1].type, 'text');
      assert.match(String(pdfVisualParts[1].text), /\[DNI_1\]/);

      const resImgBlock = await postWithHeaders(
        [{ type: 'image_url', image_url: { url: pngDataUri } }],
        { 'x-loky-image-mode': 'block' },
      );
      assert.equal(resImgBlock.status, 400);
      assert.equal(((await resImgBlock.json()) as ErrorResponse).error.code, 'binary_attachment_blocked');

      const resPdfBlock = await postWithHeaders(
        [{
          type: 'file',
          file: {
            filename: 'secreto.pdf',
            file_data: `data:application/pdf;base64,${pdfBuf.toString('base64')}`,
          },
        }],
        { 'x-loky-pdf-mode': 'block' },
      );
      assert.equal(resPdfBlock.status, 400);
      assert.equal(((await resPdfBlock.json()) as ErrorResponse).error.code, 'binary_attachment_blocked');

      const resBadImg = await postWithHeaders(
        [{ type: 'image_url', image_url: { url: pngDataUri } }],
        { 'x-loky-image-mode': 'passthrough' },
      );
      assert.equal(resBadImg.status, 400);
      assert.equal(((await resBadImg.json()) as ErrorResponse).error.code, 'invalid_header_override');

      const resBadPdf = await postWithHeaders(
        [{ type: 'text', text: 'hola' }],
        { 'x-loky-pdf-mode': 'raw' },
      );
      assert.equal(resBadPdf.status, 400);
      assert.equal(((await resBadPdf.json()) as ErrorResponse).error.code, 'invalid_header_override');
    } finally {
      await app.close();
    }
  });

  it('prevents override headers from weakening server-enforced imageMode=block or pdfMode=block policies', async () => {
    const app = buildServer(
      {
        port: 0,
        host: '127.0.0.1',
        nodeEnv: 'test',
        proxyAuthToken: 'secret',
        upstreamApiUrl: upstream.url,
        upstreamApiKey: 'sk-test',
        redisUrl: null,
        sessionTtlSeconds: 600,
        debugLogRedacted: false,
        attachments: {
          mode: 'anonymize',
          imageMode: 'block',
          pdfMode: 'block',
          maxFileSizeBytes: 5 * 1024 * 1024,
          maxPages: 10,
          maxAttachmentsPerRequest: 5,
          allowRemoteUrls: false,
        },
        ocr: { enabled: false, warmup: false },
        ner: { enabled: false },
      },
      { logger: false },
    );

    await app.listen({ host: '127.0.0.1', port: 0 });
    const url = `http://127.0.0.1:${getPort(app.server.address())}`;

    try {
      const resImg = await fetch(`${url}/v1/chat/completions`, {
        method: 'POST',
        headers: {
          authorization: 'Bearer secret',
          'content-type': 'application/json',
          'x-loky-image-mode': 'visual_redact',
        },
        body: JSON.stringify({
          model: 'mock-model',
          messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: pngDataUri } }] }],
        }),
      });
      assert.equal(resImg.status, 400);
      assert.equal(((await resImg.json()) as ErrorResponse).error.code, 'invalid_header_override');

      const resPdf = await fetch(`${url}/v1/chat/completions`, {
        method: 'POST',
        headers: {
          authorization: 'Bearer secret',
          'content-type': 'application/json',
          'x-loky-pdf-mode': 'extract_text',
        },
        body: JSON.stringify({
          model: 'mock-model',
          messages: [{ role: 'user', content: [{ type: 'text', text: 'hola' }] }],
        }),
      });
      assert.equal(resPdf.status, 400);
      assert.equal(((await resPdf.json()) as ErrorResponse).error.code, 'invalid_header_override');
    } finally {
      await app.close();
    }
  });

  it('delegates image/PDF processing to docproc sidecar, redacts FACE/QR/SIGNATURE, and fails closed when unreachable', async () => {
    const docprocServer = http.createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
      if (req.url === '/v1/analyze-image') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          width: 320,
          height: 140,
          text: 'DNI 12345678Z',
          words: [
            { text: 'DNI', bbox: { x0: 10, y0: 10, x1: 50, y1: 30 }, lineIndex: 0 },
            { text: '12345678Z', bbox: { x0: 60, y0: 10, x1: 160, y1: 30 }, lineIndex: 0 },
          ],
          visualPii: [
            { type: 'FACE', bbox: { x0: 200, y0: 10, x1: 260, y1: 70 }, confidence: 0.95 },
            { type: 'QR', bbox: { x0: 10, y0: 60, x1: 70, y1: 120 }, confidence: 1.0 },
            { type: 'SIGNATURE', bbox: { x0: 120, y0: 80, x1: 280, y1: 125 }, confidence: 0.9 },
          ],
        }));
        return;
      }
      if (req.url === '/v1/extract-pdf') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          numPages: 1,
          pages: [{ pageNumber: 1, text: 'Contrato firmado con DNI 12345678Z y email ana@despacho.es', usedOcr: true }],
        }));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolve) => docprocServer.listen(0, '127.0.0.1', () => resolve()));
    const docprocPort = getPort(docprocServer.address());

    const app = buildServer(
      {
        port: 0,
        host: '127.0.0.1',
        nodeEnv: 'test',
        proxyAuthToken: 'secret',
        upstreamApiUrl: upstream.url,
        upstreamApiKey: 'sk-test',
        redisUrl: null,
        sessionTtlSeconds: 600,
        debugLogRedacted: false,
        attachments: {
          mode: 'anonymize',
          imageMode: 'visual_redact',
          pdfMode: 'extract_text',
          maxFileSizeBytes: 5 * 1024 * 1024,
          maxPages: 10,
          maxAttachmentsPerRequest: 5,
          allowRemoteUrls: false,
          appendPlaceholderNote: true,
        },
        docproc: {
          url: `http://127.0.0.1:${docprocPort}`,
          timeoutMs: 5000,
          detectFaces: true,
          detectQr: true,
          detectSignatures: true,
        },
        ner: { enabled: false },
      },
      { logger: false },
    );

    await app.listen({ host: '127.0.0.1', port: 0 });
    const url = `http://127.0.0.1:${getPort(app.server.address())}`;

    try {
      const health = (await (await fetch(`${url}/health`)).json()) as HealthResponse;
      assert.equal(health.attachments?.engine, 'docproc');
      assert.equal(health.attachments?.docproc.enabled, true);
      assert.equal(health.attachments?.ocr.enabled, false);

      const imgRes = await fetch(`${url}/v1/chat/completions`, {
        method: 'POST',
        headers: {
          authorization: 'Bearer secret',
          'content-type': 'application/json',
          'x-session-id': 'docproc-sess-1',
        },
        body: JSON.stringify({
          model: 'mock-model',
          messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: pngDataUri } }] }],
        }),
      });
      assert.equal(imgRes.status, 200);
      const sentImgParts = upstream.receivedRequests.at(-1)?.body?.messages[0].content as ChatMessageContentPart[];
      assert.equal(sentImgParts[0].type, 'image_url');
      assert.match(String(sentImgParts[1].text), /\[DNI_1\]/);
      assert.match(String(sentImgParts[1].text), /\[FACE_1\]/);
      assert.match(String(sentImgParts[1].text), /\[QR_1\]/);
      assert.match(String(sentImgParts[1].text), /\[SIGNATURE_1\]/);

      const pdfBuf = buildMinimalPdfBuffer('Dummy');
      const pdfRes = await fetch(`${url}/v1/chat/completions`, {
        method: 'POST',
        headers: {
          authorization: 'Bearer secret',
          'content-type': 'application/json',
          'x-session-id': 'docproc-sess-2',
        },
        body: JSON.stringify({
          model: 'mock-model',
          messages: [{
            role: 'user',
            content: [{
              type: 'file',
              file: {
                filename: 'contrato_firmado.pdf',
                file_data: `data:application/pdf;base64,${pdfBuf.toString('base64')}`,
              },
            }],
          }],
        }),
      });
      assert.equal(pdfRes.status, 200);
      const sentPdfParts = upstream.receivedRequests.at(-1)?.body?.messages[0].content as ChatMessageContentPart[];
      const sentPdfText = String(sentPdfParts[0].text);
      assert.match(sentPdfText, /\[DNI_1\]/);
      assert.match(sentPdfText, /\[EMAIL_1\]/);
      const pdfJson = (await pdfRes.json()) as JsonChatResponse;
      assert.match(pdfJson.choices[0].message.content, /12345678Z/);
      assert.match(pdfJson.choices[0].message.content, /ana@despacho\.es/);
    } finally {
      await app.close();
      await new Promise<void>((resolve) => docprocServer.close(() => resolve()));
    }

    // Unreachable docproc must fail closed with HTTP 503
    const deadApp = buildServer(
      {
        port: 0,
        host: '127.0.0.1',
        nodeEnv: 'test',
        proxyAuthToken: 'secret',
        upstreamApiUrl: upstream.url,
        upstreamApiKey: 'sk-test',
        redisUrl: null,
        sessionTtlSeconds: 600,
        debugLogRedacted: false,
        attachments: {
          mode: 'anonymize',
          imageMode: 'visual_redact',
          pdfMode: 'extract_text',
          maxFileSizeBytes: 5 * 1024 * 1024,
          maxPages: 10,
          maxAttachmentsPerRequest: 5,
          allowRemoteUrls: false,
        },
        docproc: {
          url: `http://127.0.0.1:${docprocPort}`,
          timeoutMs: 1000,
        },
        ner: { enabled: false },
      },
      { logger: false },
    );

    await deadApp.listen({ host: '127.0.0.1', port: 0 });
    try {
      const deadUrl = `http://127.0.0.1:${getPort(deadApp.server.address())}`;
      const res503 = await fetch(`${deadUrl}/v1/chat/completions`, {
        method: 'POST',
        headers: {
          authorization: 'Bearer secret',
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          model: 'mock-model',
          messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: pngDataUri } }] }],
        }),
      });
      assert.equal(res503.status, 503);
      assert.equal(((await res503.json()) as ErrorResponse).error.code, 'attachment_processing_unavailable');
    } finally {
      await deadApp.close();
    }
  });
});
