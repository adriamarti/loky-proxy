import assert from 'node:assert/strict';
import { Readable, type Transform } from 'node:stream';
import { describe, it } from 'node:test';
import {
  createPlaceholderReplacer,
  createSSEReidentifyStream,
} from '../../src/stream/reidentify.ts';

async function collectSSEContent(
  stream: Transform,
  rawChunks: Array<string | Buffer>,
): Promise<{ fullText: string; content: string }> {
  const input = Readable.from(rawChunks);
  const outputChunks: string[] = [];

  for await (const chunk of input.pipe(stream)) {
    outputChunks.push((chunk as Buffer | string).toString('utf8'));
  }

  const fullText = outputChunks.join('');
  const lines = fullText.split('\n');
  const contents: string[] = [];

  for (const line of lines) {
    if (!line.startsWith('data:')) continue;
    const data = line.slice(5).trim();
    if (data === '[DONE]') continue;
    const parsed = JSON.parse(data) as {
      choices?: Array<{ delta?: { content?: string } }>;
    };
    const delta = parsed.choices?.[0]?.delta;
    if (typeof delta?.content === 'string') {
      contents.push(delta.content);
    }
  }

  return { fullText, content: contents.join('') };
}

function sseDelta(content: string, finishReason: string | null = null): string {
  return `data: ${JSON.stringify({
    id: 'chatcmpl-test',
    object: 'chat.completion.chunk',
    created: 1,
    model: 'gpt-4o-mini',
    choices: [{ index: 0, delta: { content }, finish_reason: finishReason }],
  })}\n\n`;
}

describe('SSE re-identification stream', () => {
  it('replaces placeholders split across arbitrary fragment boundaries', () => {
    const replacer = createPlaceholderReplacer({ '[DNI_1]': '12345678Z', '[IBAN_1]': 'ES9121000418450200051332' });
    const pieces = ['Hola ', '[D', 'NI_', '1]', ', nota [ok] y [[', 'IBAN', '_1]', ' fin ['];
    let out = '';
    for (const p of pieces) {
      out += replacer.push(p);
    }
    out += replacer.flush();
    assert.equal(out, 'Hola 12345678Z, nota [ok] y [ES9121000418450200051332 fin [');
  });

  it('re-identifies placeholders split 1 character per SSE event', async () => {
    const reverse = { '[DNI_1]': '12345678Z' };
    const message = 'El titular es [DNI_1] y su nota es [nota].';
    const events = [...message].map((ch) => sseDelta(ch));
    events.push('data: [DONE]\n\n');

    const { content, fullText } = await collectSSEContent(createSSEReidentifyStream(reverse), events);
    assert.equal(content, 'El titular es 12345678Z y su nota es [nota].');
    assert.match(fullText, /data: \[DONE\]/);
  });

  it('handles TCP splits mid-JSON and mid-UTF-8 multibyte characters', async () => {
    const reverse = { '[EMAIL_1]': 'niño@españa.es' };
    const fullSSE = [
      sseDelta('Correo: [EM'),
      sseDelta('AIL_1] — pago 50€ mañana'),
      sseDelta('', 'stop'),
      'data: [DONE]\n\n',
    ].join('');

    const buf = Buffer.from(fullSSE, 'utf8');
    // Slice into tiny 7-byte chunks to split both JSON frames and UTF-8 bytes
    const tinyChunks: Buffer[] = [];
    for (let i = 0; i < buf.length; i += 7) {
      tinyChunks.push(buf.subarray(i, i + 7));
    }

    const { content } = await collectSSEContent(createSSEReidentifyStream(reverse), tinyChunks);
    assert.equal(content, 'Correo: niño@españa.es — pago 50€ mañana');
  });

  it('flushes incomplete placeholder prefix on finish_reason and before [DONE]', async () => {
    const reverse = { '[DNI_1]': '12345678Z' };

    const withFinish = [
      sseDelta('Inicio [DN'),
      sseDelta('', 'stop'),
      'data: [DONE]\n\n',
    ];
    const res1 = await collectSSEContent(createSSEReidentifyStream(reverse), withFinish);
    assert.equal(res1.content, 'Inicio [DN');

    const withoutFinish = [
      sseDelta('Inicio [DN'),
      'data: [DONE]\n\n',
    ];
    const res2 = await collectSSEContent(createSSEReidentifyStream(reverse), withoutFinish);
    assert.equal(res2.content, 'Inicio [DN');
    assert.ok(res2.fullText.indexOf('[DN') < res2.fullText.indexOf('data: [DONE]'));
  });

  it('passes through unchanged when reverseMap is empty', async () => {
    const events = [sseDelta('Texto [DNI_1] normal'), 'data: [DONE]\n\n'];
    const { content } = await collectSSEContent(createSSEReidentifyStream({}), events);
    assert.equal(content, 'Texto [DNI_1] normal');
  });

  it('adds missing tool_calls[].index (Gemini format) and re-identifies arguments', async () => {
    const reverse = { '[DNI_1]': '12345678Z' };
    const chunk = `data: ${JSON.stringify({
      id: 'chatcmpl-tool',
      object: 'chat.completion.chunk',
      created: 1,
      model: 'gemini-3.5-flash-lite',
      choices: [{
        index: 0,
        delta: {
          role: 'assistant',
          tool_calls: [{
            id: 'call_1',
            type: 'function',
            function: { name: 'lookup', arguments: '{"dni":"[DNI_1]"}' },
          }],
        },
      }],
    })}\n\n`;

    const input = Readable.from([chunk, 'data: [DONE]\n\n']);
    const chunks: string[] = [];
    for await (const c of input.pipe(createSSEReidentifyStream(reverse))) {
      chunks.push((c as Buffer | string).toString('utf8'));
    }

    const dataLine = chunks.join('').split('\n').find((l) => l.startsWith('data: {'));
    assert.ok(dataLine);
    const parsed = JSON.parse(dataLine.slice(5).trim()) as {
      choices: Array<{
        delta: {
          tool_calls: Array<{ index: number; function: { arguments: string } }>;
        };
      }>;
    };
    const toolCall = parsed.choices[0].delta.tool_calls[0];
    assert.equal(toolCall.index, 0);
    assert.equal(toolCall.function.arguments, '{"dni":"12345678Z"}');
  });
});
