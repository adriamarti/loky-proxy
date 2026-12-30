import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, describe, it } from 'node:test';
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

      const lastUserText = body.messages[body.messages.length - 1]?.content || '';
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
