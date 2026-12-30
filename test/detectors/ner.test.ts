import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  alignEntitiesToText,
  chunkTextForNer,
  createNerDetector,
  mergeNerTokens,
  type NerPipelineRunner,
  type NerSpan,
} from '../../src/detectors/ner.ts';

describe('NER token merging and alignment', () => {
  it('merges BIO tags, WordPiece ## subwords and consecutive B-PER tokens', () => {
    const tokens = [
      { entity: 'B-PER', word: 'Mar', score: 0.99, index: 1, start: null, end: null },
      { entity: 'B-PER', word: '##ía', score: 0.98, index: 2, start: null, end: null },
      { entity: 'B-PER', word: 'García', score: 0.97, index: 3, start: null, end: null },
      { entity: 'B-ORG', word: 'Acme', score: 0.95, index: 6, start: null, end: null },
      { entity: 'I-ORG', word: 'Legal', score: 0.94, index: 7, start: null, end: null },
      { entity: 'B-LOC', word: 'Madrid', score: 0.65, index: 10, start: null, end: null }, // below minScore
    ];

    const spans = mergeNerTokens(tokens, {
      enabledEntities: ['PERSON', 'ORG', 'LOC'],
      minScore: 0.8,
    });

    assert.equal(spans.length, 2);
    assert.equal(spans[0].type, 'PERSON');
    assert.equal(spans[0].pieces.map((p) => p.text).join(' '), 'Mar ía García');
    assert.equal(spans[1].type, 'ORG');
    assert.equal(spans[1].pieces.map((p) => p.text).join(' '), 'Acme Legal');
  });

  it('respects enabledEntities filter and pre-aggregated entity_group format', () => {
    const tokens = [
      { entity_group: 'PER', word: 'Carlos', score: 0.96, start: 0, end: 6 },
      { entity_group: 'ORG', word: 'Iberdrola', score: 0.95, start: 10, end: 19 },
    ];

    const spans = mergeNerTokens(tokens, {
      enabledEntities: ['PERSON'],
      minScore: 0.8,
    });

    assert.equal(spans.length, 1);
    assert.equal(spans[0].type, 'PERSON');
  });

  it('aligns entities without offsets, expands to word boundaries, respects allowlist and skips placeholders', () => {
    const text = 'Paciente [DNI_1]: María García trabaja en Iberdrola en España.';
    const spans: NerSpan[] = [
      {
        type: 'PERSON',
        pieces: [
          { text: 'Mar', isSubword: false },
          { text: 'ía', isSubword: true },
          { text: 'Garc', isSubword: false },
        ],
        score: 0.99,
        start: null,
        end: null,
      },
      { type: 'ORG', pieces: [{ text: 'Iberdrola', isSubword: false }], score: 0.96, start: null, end: null },
      { type: 'LOC', pieces: [{ text: 'España', isSubword: false }], score: 0.95, start: null, end: null },
      { type: 'ORG', pieces: [{ text: 'DNI', isSubword: false }], score: 0.99, start: 10, end: 13 },
    ];

    const aligned = alignEntitiesToText(text, spans, { allowlist: ['españa'] });

    assert.deepEqual(
      aligned.map((m) => ({ type: m.type, raw: m.raw })),
      [
        { type: 'PERSON', raw: 'María García' },
        { type: 'ORG', raw: 'Iberdrola' },
      ],
    );
  });

  it('chunks long texts with overlap without losing progress', () => {
    const longText = `${'Hola mundo. '.repeat(120)}Final con María López.`;
    const chunks = chunkTextForNer(longText, 500, 80);

    assert.ok(chunks.length >= 3);
    assert.equal(chunks[0].offset, 0);
    for (let i = 1; i < chunks.length; i += 1) {
      assert.ok(chunks[i].offset > chunks[i - 1].offset);
    }
    const last = chunks.at(-1);
    assert.ok(last);
    assert.equal(last.offset + last.text.length, longText.length);
  });

  it('manages lifecycle and deduplicates overlapped chunk entities via createNerDetector', async () => {
    let disposed = false;
    let loadCalls = 0;

    const detector = createNerDetector(
      {
        enabled: true,
        model: 'mock/ner',
        dtype: 'q8',
        minScore: 0.8,
        entities: ['PERSON', 'ORG', 'LOC'],
        allowlist: [],
      },
      {
        async loadPipeline() {
          loadCalls += 1;
          const runner: NerPipelineRunner = Object.assign(
            async (text: string) => {
              if (text.includes('Ana Ruiz')) {
                return [
                  { entity: 'B-PER', word: 'Ana', score: 0.95, index: 1, start: null, end: null },
                  { entity: 'I-PER', word: 'Ruiz', score: 0.96, index: 2, start: null, end: null },
                ];
              }
              return [];
            },
            {
              dispose: async () => {
                disposed = true;
              },
            },
          );
          return runner;
        },
      },
    );

    assert.equal(detector.getStatus().ready, false);
    await detector.warmup();
    assert.equal(detector.getStatus().ready, true);
    assert.equal(loadCalls, 1);

    const matches = await detector.detect('Contacta con Ana Ruiz por favor.');
    assert.equal(matches.length, 1);
    assert.equal(matches[0].type, 'PERSON');
    assert.equal(matches[0].raw, 'Ana Ruiz');

    await detector.close();
    assert.equal(disposed, true);
  });

  it('returns no-op detector when disabled', async () => {
    const detector = createNerDetector({ enabled: false });
    assert.equal(detector.enabled, false);
    assert.deepEqual(await detector.detect('María García'), []);
    assert.equal(detector.getStatus().enabled, false);
  });

  it('blocks built-in PII label acronyms like DNI/IBAN/USER and strips trailing PERSON connectors', () => {
    const text = 'María García López del despacho pregunta por su DNI, IBAN y rol USER.';
    const spans: NerSpan[] = [
      {
        type: 'PERSON',
        pieces: [
          { text: 'María', isSubword: false },
          { text: 'García', isSubword: false },
          { text: 'López', isSubword: false },
          { text: 'del', isSubword: false },
        ],
        score: 0.99,
        start: null,
        end: null,
      },
      { type: 'ORG', pieces: [{ text: 'DNI', isSubword: false }], score: 0.95, start: null, end: null },
      { type: 'ORG', pieces: [{ text: 'IBAN', isSubword: false }], score: 0.95, start: null, end: null },
      { type: 'LOC', pieces: [{ text: 'USER', isSubword: false }], score: 0.95, start: null, end: null },
    ];

    const aligned = alignEntitiesToText(text, spans);
    assert.deepEqual(
      aligned.map((m) => ({ type: m.type, raw: m.raw })),
      [{ type: 'PERSON', raw: 'María García López' }],
    );
  });
});
