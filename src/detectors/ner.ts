import fs from 'node:fs';
import type { NerConfig, NerDtype, NerEntityType } from '../config.ts';

export interface NerToken {
  entity?: string;
  entity_group?: string;
  word?: string;
  score?: number;
  index?: number;
  start?: number | null;
  end?: number | null;
}

export interface NerPiece {
  text: string;
  isSubword: boolean;
}

export interface NerSpan {
  type: NerEntityType;
  pieces: NerPiece[];
  score: number;
  start: number | null;
  end: number | null;
}

export interface NerMatch {
  type: NerEntityType;
  raw: string;
  canonical: string;
  start: number;
  end: number;
  score: number;
  source: 'ner';
}

export interface NerStatus {
  enabled: boolean;
  ready: boolean;
  loading: boolean;
  model: string | null;
  entities: string[];
  error: string | null;
}

export type NerPipelineRunner = ((
  text: string,
  options?: { ignore_labels?: string[] },
) => Promise<NerToken[]>) & {
  dispose?: () => Promise<void>;
};

export interface NerLogger {
  info?: (...args: unknown[]) => void;
  warn?: (...args: unknown[]) => void;
  error?: (...args: unknown[]) => void;
}

export type NerDetectorOptions = Partial<NerConfig>;

export interface NerDetectorDeps {
  loadPipeline?: (config: NerDetectorOptions & { model: string; dtype: NerDtype }) => Promise<NerPipelineRunner>;
  logger?: NerLogger;
}

export interface NerDetector {
  enabled: boolean;
  detect(text: string): Promise<NerMatch[]>;
  warmup(): Promise<void>;
  getStatus(): NerStatus;
  close(): Promise<void>;
}

interface ActiveSpan {
  type: NerEntityType;
  pieces: NerPiece[];
  scores: number[];
  start: number | null;
  end: number | null;
  lastIndex: number | undefined;
}

interface TextChunk {
  text: string;
  offset: number;
}

const LABEL_MAP: Record<string, NerEntityType> = {
  PER: 'PERSON',
  PERSON: 'PERSON',
  GIVENNAME: 'PERSON',
  SURNAME: 'PERSON',
  ORG: 'ORG',
  ORGANIZATION: 'ORG',
  LOC: 'LOC',
  LOCATION: 'LOC',
  CITY: 'LOC',
  STREET: 'ADDRESS',
  ADDRESS: 'ADDRESS',
};

const PLACEHOLDER_SPAN_REGEX = /\[[A-Z][A-Z0-9_]*_\d+\]/g;
const LETTER_REGEX = /\p{L}/u;
const TRAILING_PERSON_CONNECTOR_REGEX = /[ \t]+(?:de|del|la|las|los|el|y|e|i)$/iu;

const DEFAULT_NER_STOPLIST = [
  'dni', 'nie', 'cif', 'nif', 'iban', 'nss', 'nuss', 'bic', 'swift',
  'rgpd', 'gdpr', 'aepd', 'user', 'assistant', 'system',
  'json', 'html', 'xml', 'csv', 'pdf', 'docx', 'xlsx',
  'url', 'api', 'http', 'https',
];

function escapeRegex(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function normalizeCanonical(str: string): string {
  return str.trim().replace(/\s+/g, ' ').toLowerCase();
}

function normalizeLabel(rawLabel: string | undefined): { bio: string | null; type: NerEntityType | null } {
  if (typeof rawLabel !== 'string') return { bio: null, type: null };
  const trimmed = rawLabel.trim();
  if (!trimmed || trimmed.toUpperCase() === 'O') {
    return { bio: 'O', type: null };
  }

  const bioMatch = /^([BI])-(.+)$/i.exec(trimmed);
  const bio = bioMatch ? bioMatch[1].toUpperCase() : 'B';
  const base = (bioMatch ? bioMatch[2] : trimmed).toUpperCase();
  const type = LABEL_MAP[base] || null;
  return { bio, type };
}

function cleanPieceWord(word: string): NerPiece {
  if (typeof word !== 'string') return { text: '', isSubword: false };
  if (word.startsWith('##')) {
    return { text: word.slice(2), isSubword: true };
  }
  if (word.startsWith('▁')) {
    return { text: word.slice(1), isSubword: false };
  }
  return { text: word, isSubword: false };
}

function finalizeSpan(
  span: ActiveSpan | null,
  enabledSet: Set<string>,
  minScore: number,
): NerSpan | null {
  if (!span || !enabledSet.has(span.type)) return null;
  const avgScore = span.scores.reduce((acc, s) => acc + s, 0) / span.scores.length;
  if (avgScore < minScore) return null;
  return {
    type: span.type,
    pieces: span.pieces,
    score: avgScore,
    start: span.start,
    end: span.end,
  };
}

export function mergeNerTokens(
  tokens: NerToken[],
  {
    enabledEntities = ['PERSON', 'ORG', 'LOC'],
    minScore = 0.7,
  }: { enabledEntities?: Iterable<string>; minScore?: number } = {},
): NerSpan[] {
  if (!Array.isArray(tokens) || tokens.length === 0) {
    return [];
  }

  const enabledSet = enabledEntities instanceof Set
    ? enabledEntities
    : new Set(Array.from(enabledEntities, (e) => String(e).toUpperCase()));

  const spans: NerSpan[] = [];
  let current: ActiveSpan | null = null;

  const flushCurrent = (): void => {
    const finalized = finalizeSpan(current, enabledSet, minScore);
    if (finalized) spans.push(finalized);
    current = null;
  };

  for (const token of tokens) {
    if (!token || typeof token !== 'object') continue;

    const rawLabel = token.entity_group ?? token.entity;
    const { bio, type } = normalizeLabel(rawLabel);

    if (!type) {
      flushCurrent();
      continue;
    }

    const rawWord = typeof token.word === 'string' ? token.word : '';
    if (!rawWord || rawWord === '[UNK]' || rawWord === '[CLS]' || rawWord === '[SEP]') {
      flushCurrent();
      continue;
    }

    const isWordPieceSubword = rawWord.startsWith('##');
    const cleaned = cleanPieceWord(rawWord);
    if (!cleaned.text) continue;

    const score = typeof token.score === 'number' ? token.score : 1;
    const hasIndex = typeof token.index === 'number';
    const tokenIndex = token.index;
    const isAdjacent = !hasIndex || current?.lastIndex === undefined || (tokenIndex !== undefined && tokenIndex <= current.lastIndex + 1);
    const start = Number.isInteger(token.start) ? (token.start as number) : null;
    const end = Number.isInteger(token.end) ? (token.end as number) : null;

    const shouldContinue = Boolean(current) && (
      (isWordPieceSubword && isAdjacent)
      || (current !== null && current.type === type && bio === 'I' && isAdjacent)
      || (
        current !== null
        && current.type === type
        && type === 'PERSON'
        && hasIndex
        && current.lastIndex !== undefined
        && tokenIndex === current.lastIndex + 1
      )
    );

    if (shouldContinue && current) {
      current.pieces.push(cleaned);
      current.scores.push(score);
      if (current.start === null && start !== null) current.start = start;
      if (end !== null) current.end = end;
      if (hasIndex) current.lastIndex = tokenIndex;
    } else {
      flushCurrent();
      current = {
        type,
        pieces: [cleaned],
        scores: [score],
        start,
        end,
        lastIndex: hasIndex ? tokenIndex : undefined,
      };
    }
  }

  flushCurrent();
  return spans;
}

function buildPatternFromPieces(pieces: NerPiece[]): string {
  let pattern = '';
  for (let i = 0; i < pieces.length; i += 1) {
    const piece = pieces[i];
    if (!piece.text) continue;
    const escaped = escapeRegex(piece.text);
    if (i === 0) {
      pattern += escaped;
    } else if (piece.isSubword) {
      pattern += escaped;
    } else {
      pattern += `[\\s-]*${escaped}`;
    }
  }
  return pattern;
}

function findSpanOffsets(
  text: string,
  span: NerSpan,
  searchCursor: number,
): { start: number; end: number } | null {
  if (
    span.start !== null
    && span.end !== null
    && Number.isInteger(span.start)
    && Number.isInteger(span.end)
    && span.end > span.start
    && span.end <= text.length
  ) {
    return { start: span.start, end: span.end };
  }

  const pattern = buildPatternFromPieces(span.pieces || []);
  if (!pattern) return null;

  const tryMatch = (haystack: string, offset: number, flags: string): { start: number; end: number } | null => {
    const regex = new RegExp(pattern, flags);
    const match = regex.exec(haystack);
    if (!match) return null;
    return {
      start: offset + match.index,
      end: offset + match.index + match[0].length,
    };
  };

  const tail = text.slice(searchCursor);
  return (
    tryMatch(tail, searchCursor, 'u')
    || tryMatch(tail, searchCursor, 'iu')
    || tryMatch(text, 0, 'u')
    || tryMatch(text, 0, 'iu')
  );
}

function expandToWordBoundaries(text: string, start: number, end: number): { start: number; end: number } {
  let s = start;
  let e = end;
  while (s > 0 && LETTER_REGEX.test(text[s - 1])) s -= 1;
  while (e < text.length && LETTER_REGEX.test(text[e])) e += 1;

  while (s < e && /\s/.test(text[s])) s += 1;
  while (e > s && /\s/.test(text[e - 1])) e -= 1;

  return { start: s, end: e };
}

function findPlaceholderSpans(text: string): Array<{ start: number; end: number }> {
  const spans: Array<{ start: number; end: number }> = [];
  PLACEHOLDER_SPAN_REGEX.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = PLACEHOLDER_SPAN_REGEX.exec(text)) !== null) {
    spans.push({ start: match.index, end: match.index + match[0].length });
  }
  return spans;
}

export function alignEntitiesToText(
  text: string,
  spans: NerSpan[],
  { allowlist = [] }: { allowlist?: string[] } = {},
): NerMatch[] {
  if (typeof text !== 'string' || text.length === 0 || !Array.isArray(spans) || spans.length === 0) {
    return [];
  }

  const placeholderSpans = findPlaceholderSpans(text);
  const allowlistSet = new Set([
    ...DEFAULT_NER_STOPLIST,
    ...allowlist.map(normalizeCanonical),
  ]);
  const aligned: NerMatch[] = [];
  let searchCursor = 0;

  for (const span of spans) {
    const found = findSpanOffsets(text, span, searchCursor);
    if (!found) continue;

    let { start, end } = expandToWordBoundaries(text, found.start, found.end);
    let raw = text.slice(start, end);

    if (span.type === 'PERSON') {
      const stripped = raw.replace(TRAILING_PERSON_CONNECTOR_REGEX, '');
      if (stripped.length !== raw.length) {
        end = start + stripped.length;
        raw = stripped;
      }
    }

    if (raw.length < 2 || !LETTER_REGEX.test(raw)) continue;

    const overlapsPlaceholder = placeholderSpans.some(
      (p) => start < p.end && end > p.start,
    );
    if (overlapsPlaceholder) continue;

    const canonical = normalizeCanonical(raw);
    if (allowlistSet.has(canonical)) continue;

    const overlapsExisting = aligned.some(
      (e) => start < e.end && end > e.start,
    );
    if (overlapsExisting) continue;

    aligned.push({
      type: span.type,
      raw,
      canonical,
      start,
      end,
      score: span.score,
      source: 'ner',
    });

    if (end > searchCursor) {
      searchCursor = end;
    }
  }

  aligned.sort((a, b) => a.start - b.start);
  return aligned;
}

export function chunkTextForNer(text: string, maxChars = 1200, overlapChars = 150): TextChunk[] {
  if (typeof text !== 'string' || text.length === 0) {
    return [];
  }
  if (text.length <= maxChars) {
    return [{ text, offset: 0 }];
  }

  const chunks: TextChunk[] = [];
  let start = 0;

  while (start < text.length) {
    let end = Math.min(start + maxChars, text.length);

    if (end < text.length) {
      const slice = text.slice(start, end);
      const minBreak = Math.floor(maxChars * 0.5);
      const candidates = [
        slice.lastIndexOf('\n\n'),
        slice.lastIndexOf('. '),
        slice.lastIndexOf('\n'),
        slice.lastIndexOf(' '),
      ];
      const best = candidates.find((pos) => pos >= minBreak);
      if (best !== undefined) {
        end = start + best + (slice[best] === '.' ? 1 : 0);
      }
    }

    chunks.push({ text: text.slice(start, end), offset: start });
    if (end >= text.length) break;

    const nextStart = Math.max(start + 1, end - overlapChars);
    start = nextStart;
  }

  return chunks;
}

function deduplicateMatches(matches: NerMatch[]): NerMatch[] {
  const sorted = [...matches].sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    return (b.end - b.start) - (a.end - a.start);
  });

  const accepted: NerMatch[] = [];
  for (const candidate of sorted) {
    const overlaps = accepted.some(
      (existing) => candidate.start < existing.end && candidate.end > existing.start,
    );
    if (!overlaps) {
      accepted.push(candidate);
    }
  }

  accepted.sort((a, b) => a.start - b.start);
  return accepted;
}

async function defaultLoadPipeline(
  nerConfig: NerDetectorOptions & { model: string; dtype: NerDtype },
): Promise<NerPipelineRunner> {
  const { env, pipeline } = await import('@huggingface/transformers');
  if (nerConfig.cacheDir) {
    fs.mkdirSync(nerConfig.cacheDir, { recursive: true });
    env.cacheDir = nerConfig.cacheDir;
  }

  const options = nerConfig.dtype && nerConfig.dtype !== 'auto'
    ? { dtype: nerConfig.dtype }
    : {};
  const loaded = await pipeline('token-classification', nerConfig.model, options);
  return loaded as unknown as NerPipelineRunner;
}

export function createNerDetector(
  nerConfig: NerDetectorOptions = {},
  deps: NerDetectorDeps = {},
): NerDetector {
  const enabled = Boolean(nerConfig.enabled);
  const model = nerConfig.model || 'Xenova/bert-base-multilingual-cased-ner-hrl';
  const dtype: NerDtype = nerConfig.dtype || 'q8';
  const minScore = nerConfig.minScore ?? 0.7;
  const entities: NerEntityType[] = nerConfig.entities || ['PERSON', 'ORG', 'LOC'];
  const allowlist = nerConfig.allowlist || [];
  const loadPipelineFn = deps.loadPipeline ?? defaultLoadPipeline;
  const logger = deps.logger;

  if (!enabled) {
    return {
      enabled: false,
      async detect() {
        return [];
      },
      async warmup() {},
      getStatus() {
        return {
          enabled: false,
          ready: false,
          loading: false,
          model: null,
          entities: [],
          error: null,
        };
      },
      async close() {},
    };
  }

  let classifier: NerPipelineRunner | null = null;
  let loadPromise: Promise<NerPipelineRunner> | null = null;
  let loading = false;
  let lastError: string | null = null;
  let closed = false;

  async function ensureLoaded(): Promise<NerPipelineRunner> {
    if (classifier) return classifier;
    if (closed) {
      throw new Error('NER detector is closed');
    }
    if (!loadPromise) {
      loading = true;
      lastError = null;
      logger?.info?.({ model, dtype, cacheDir: nerConfig.cacheDir }, 'Loading ONNX NER model');

      loadPromise = loadPipelineFn({ ...nerConfig, model, dtype })
        .then((loaded) => {
          classifier = loaded;
          loading = false;
          logger?.info?.({ model, dtype, entities }, 'ONNX NER model ready');
          return loaded;
        })
        .catch((err: unknown) => {
          loading = false;
          lastError = err instanceof Error ? err.message : String(err);
          loadPromise = null;
          logger?.error?.({ model, err: lastError }, 'Failed to load ONNX NER model');
          throw err;
        });
    }
    return loadPromise;
  }

  return {
    enabled: true,

    async warmup() {
      try {
        await ensureLoaded();
      } catch {
        // Error is captured in lastError and reported via getStatus()
      }
    },

    async detect(text: string): Promise<NerMatch[]> {
      if (typeof text !== 'string' || text.length < 2) {
        return [];
      }

      const runner = await ensureLoaded();
      const chunks = chunkTextForNer(text);
      const allMatches: NerMatch[] = [];

      for (const chunk of chunks) {
        const tokens = await runner(chunk.text, { ignore_labels: ['O'] });
        const merged = mergeNerTokens(tokens, { enabledEntities: entities, minScore });
        const aligned = alignEntitiesToText(chunk.text, merged, { allowlist });

        for (const entity of aligned) {
          allMatches.push({
            ...entity,
            start: entity.start + chunk.offset,
            end: entity.end + chunk.offset,
          });
        }
      }

      return deduplicateMatches(allMatches);
    },

    getStatus(): NerStatus {
      return {
        enabled: true,
        ready: Boolean(classifier),
        loading,
        model,
        entities,
        error: lastError,
      };
    },

    async close() {
      closed = true;
      if (classifier && typeof classifier.dispose === 'function') {
        await classifier.dispose();
      }
      classifier = null;
    },
  };
}
