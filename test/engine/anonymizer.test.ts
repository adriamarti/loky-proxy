import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  anonymizeChatRequest,
  anonymizeText,
  anonymizeTextAsync,
  createEmptyMapping,
  detectKnownSessionEntities,
  findBinaryAttachments,
  mergeHybridMatches,
  reidentifyChatResponse,
  reidentifyText,
  type ChatCompletionRequest,
  type ChatMessageContentPart,
} from '../../src/engine/anonymizer.ts';

describe('anonymizer engine', () => {
  it('assigns consistent placeholders across format variants and returns PII-free stats', () => {
    const mapping = createEmptyMapping();
    const res = anonymizeText(
      'DNI 12345678Z y luego 12.345.678-z, otro DNI 00000000T y mail ANA@test.es / ana@test.es',
      mapping,
    );

    assert.equal(res.text, 'DNI [DNI_1] y luego [DNI_1], otro DNI [DNI_2] y mail [EMAIL_1] / [EMAIL_1]');
    assert.deepEqual(res.counts, { DNI: 3, EMAIL: 2 });
    assert.equal(res.total, 5);
    assert.equal(JSON.stringify(res.counts).includes('12345678'), false);
    assert.equal(reidentifyText(res.text, mapping.reverse), 'DNI 12345678Z y luego 12345678Z, otro DNI 00000000T y mail ANA@test.es / ANA@test.es');
  });

  it('gives Layer 1 deterministic matches strict priority over overlapping NER matches', () => {
    const layer1 = [{ type: 'ADDRESS', raw: 'Calle de Alcalá 45', start: 8, end: 26 }];
    const layer2 = [
      { type: 'LOC', raw: 'Alcalá', start: 17, end: 23, score: 0.99 },
      { type: 'PERSON', raw: 'María López', start: 30, end: 41, score: 0.95 },
    ];

    const merged = mergeHybridMatches(layer1, layer2);
    assert.deepEqual(
      merged.map((m) => ({ type: m.type, raw: m.raw })),
      [
        { type: 'ADDRESS', raw: 'Calle de Alcalá 45' },
        { type: 'PERSON', raw: 'María López' },
      ],
    );
  });

  it('runs hybrid anonymization and round-trip re-identification for Phase 2 tags', async () => {
    const mapping = createEmptyMapping();
    const text = 'María García de Despacho Legal SL vive en Calle Mayor 12, DNI 12345678Z, tarjeta 4539 1488 0343 6467.';
    const mockNer = {
      enabled: true,
      async detect() {
        return [
          { type: 'PERSON' as const, raw: 'María García', canonical: 'maría garcía', start: 0, end: 12, score: 0.99, source: 'ner' as const },
          { type: 'ORG' as const, raw: 'Despacho Legal SL', canonical: 'despacho legal sl', start: 16, end: 33, score: 0.99, source: 'ner' as const },
          { type: 'LOC' as const, raw: 'Mayor', canonical: 'mayor', start: 48, end: 53, score: 0.99, source: 'ner' as const }, // overlaps ADDRESS
        ];
      },
    };

    const res = await anonymizeTextAsync(text, mapping, { nerDetector: mockNer });
    assert.equal(res.text, '[PERSON_1] de [ORG_1] vive en [ADDRESS_1], DNI [DNI_1], tarjeta [CARD_1].');
    assert.deepEqual(res.counts, { PERSON: 1, ORG: 1, ADDRESS: 1, DNI: 1, CARD: 1 });
    assert.equal(reidentifyText(res.text, mapping.reverse), text);
  });

  it('deterministically re-redacts known session entities even when NER misses them on later turns', async () => {
    const mapping = createEmptyMapping();
    mapping.forward['PERSON:maría garcía lópez'] = '[PERSON_1]';
    mapping.reverse['[PERSON_1]'] = 'María García López';
    mapping.counters.PERSON = 1;

    const emptyNer = { enabled: true, async detect() { return []; } };
    const followUp = 'USER: Resume el caso de María García López y envía copia a maría garcía lópez.';

    assert.equal(detectKnownSessionEntities(followUp, mapping).length, 2);
    const res = await anonymizeTextAsync(followUp, mapping, { nerDetector: emptyNer });
    assert.equal(res.text, 'USER: Resume el caso de [PERSON_1] y envía copia a [PERSON_1].');
    assert.deepEqual(res.counts, { PERSON: 2 });
    assert.equal(mapping.counters.PERSON, 1);
  });

  it('anonymizes multimodal messages and tool call arguments without mutating input', async () => {
    const mapping = createEmptyMapping();
    const request: ChatCompletionRequest = {
      model: 'gpt-4o-mini',
      messages: [
        { role: 'user', content: 'Mi DNI es 12345678Z' },
        {
          role: 'user',
          content: [
            { type: 'text', text: 'Revisa el IBAN ES91 2100 0418 4502 0005 1332' },
            { type: 'image_url', image_url: { url: 'https://example.com/img.png' } },
          ],
        },
        {
          role: 'assistant',
          content: null,
          tool_calls: [
            {
              id: 'call_1',
              type: 'function',
              function: {
                name: 'lookup',
                arguments: '{"email":"cliente@despacho.es","dni":"12345678Z"}',
              },
            },
          ],
        },
      ],
    };

    const originalSnapshot = JSON.stringify(request);
    const { body, stats } = await anonymizeChatRequest(request, mapping);

    assert.equal(JSON.stringify(request), originalSnapshot);
    assert.equal(body.messages[0].content, 'Mi DNI es [DNI_1]');
    const multimodalContent = body.messages[1].content as ChatMessageContentPart[];
    assert.equal(multimodalContent[0].text, 'Revisa el IBAN [IBAN_1]');
    assert.equal((multimodalContent[1].image_url as { url: string }).url, 'https://example.com/img.png');
    assert.equal(
      body.messages[2].tool_calls?.[0].function?.arguments,
      '{"email":"[EMAIL_1]","dni":"[DNI_1]"}',
    );
    assert.deepEqual(stats, { counts: { DNI: 2, IBAN: 1, EMAIL: 1 }, total: 4 });
  });

  it('detects binary attachments in multimodal messages and attachments array', () => {
    assert.deepEqual(
      findBinaryAttachments({
        messages: [
          { role: 'user', content: 'Solo texto' },
          { role: 'user', content: [{ type: 'text', text: 'Parte de texto' }] },
        ],
      }),
      [],
    );

    assert.deepEqual(
      findBinaryAttachments({
        messages: [
          {
            role: 'user',
            content: [
              { type: 'text', text: 'Mira esto' },
              { type: 'image_url', image_url: { url: 'data:image/png;base64,abc' } },
              { type: 'file', file: { filename: 'dni.pdf', file_data: 'abc' } },
              { type: 'input_audio', input_audio: { data: 'abc', format: 'wav' } },
            ],
            attachments: [{ file_id: 'file-123' }],
          },
        ],
      }),
      ['image_url', 'file', 'input_audio', 'attachment'],
    );
  });

  it('re-identifies JSON chat completion responses with Phase 1 and Phase 2 placeholders', () => {
    const reverse = {
      '[PERSON_1]': 'María García',
      '[ORG_1]': 'Despacho Legal SL',
      '[DNI_1]': '12345678Z',
      '[EMAIL_1]': 'ana@ejemplo.es',
    };
    const response = {
      id: 'chatcmpl-1',
      choices: [
        {
          index: 0,
          message: {
            role: 'assistant',
            content: '[PERSON_1] ([ORG_1], [DNI_1]) contactada en [EMAIL_1].',
            reasoning_content: 'Verificando [DNI_1]',
            tool_calls: [
              { id: 'c1', type: 'function', function: { name: 'send', arguments: '{"to":"[EMAIL_1]"}' } },
            ],
          },
        },
      ],
    };

    const result = reidentifyChatResponse(response, reverse);
    assert.equal(result.choices[0].message.content, 'María García (Despacho Legal SL, 12345678Z) contactada en ana@ejemplo.es.');
    assert.equal(result.choices[0].message.reasoning_content, 'Verificando 12345678Z');
    assert.equal(result.choices[0].message.tool_calls[0].function.arguments, '{"to":"ana@ejemplo.es"}');
    assert.equal(response.choices[0].message.content, '[PERSON_1] ([ORG_1], [DNI_1]) contactada en [EMAIL_1].');
  });
});
