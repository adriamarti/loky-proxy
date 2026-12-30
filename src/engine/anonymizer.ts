import { detectSpanishPII, type PiiMatch } from '../detectors/es.ts';
import type { NerDetector } from '../detectors/ner.ts';

export interface SessionMapping {
  forward: Record<string, string>;
  reverse: Record<string, string>;
  counters: Record<string, number>;
}

export interface AnonymizeStats {
  counts: Record<string, number>;
  total: number;
  cached?: boolean;
}

export interface AppliedPiiMatch {
  type: string;
  raw: string;
  canonical: string;
  placeholder: string;
  start: number;
  end: number;
}

export interface AnonymizeTextResult {
  text: string;
  counts: Record<string, number>;
  total: number;
  appliedMatches?: AppliedPiiMatch[];
}

export interface AnonymizeOptions {
  nerDetector?: Pick<NerDetector, 'enabled' | 'detect'> | null;
  ocrMode?: boolean;
  returnMatches?: boolean;
}

export interface AttachmentOverrides {
  imageMode?: 'visual_redact' | 'extract_text' | 'block';
  pdfMode?: 'extract_text' | 'visual_images' | 'block';
}

export interface ProcessedAttachmentResult {
  parts: ChatMessageContentPart[];
  stats: AnonymizeStats;
}

export interface AttachmentProcessorLike {
  checkCountLimit?: (count: number) => void;
  rejectLegacyAttachments: () => never;
  processPart: (
    part: ChatMessageContentPart,
    mapping: SessionMapping,
    options: {
      nerDetector?: Pick<NerDetector, 'enabled' | 'detect'> | null;
      tenantId?: string;
      sessionId?: string;
      attachmentIndex?: number;
      overrides?: AttachmentOverrides | null;
    },
  ) => Promise<ProcessedAttachmentResult>;
}

export interface ChatAnonymizeOptions extends AnonymizeOptions {
  attachmentProcessor?: AttachmentProcessorLike | null;
  attachmentOverrides?: AttachmentOverrides | null;
  tenantId?: string;
  sessionId?: string;
}

export interface ChatMessageContentPart {
  type?: string;
  text?: string;
  image_url?: unknown;
  input_image?: unknown;
  file?: unknown;
  input_file?: unknown;
  input_audio?: unknown;
  detail?: unknown;
  [key: string]: unknown;
}

export interface ChatToolCall {
  id?: string;
  index?: number;
  type?: string;
  function?: {
    name?: string;
    arguments?: string;
    [key: string]: unknown;
  };
  [key: string]: unknown;
}

export interface ChatMessage {
  role?: string;
  content?: string | ChatMessageContentPart[] | null;
  reasoning_content?: string;
  refusal?: string;
  tool_calls?: ChatToolCall[];
  attachments?: unknown[];
  [key: string]: unknown;
}

export interface ChatCompletionRequest {
  model?: string;
  stream?: boolean;
  messages: ChatMessage[];
  [key: string]: unknown;
}

export interface ChatCompletionChoice {
  index?: number;
  message?: ChatMessage;
  finish_reason?: string | null;
  [key: string]: unknown;
}

export interface ChatCompletionResponse {
  id?: string;
  choices?: ChatCompletionChoice[];
  [key: string]: unknown;
}

export interface SpanMatch {
  type: string;
  raw: string;
  canonical?: string;
  start: number;
  end: number;
  existingPlaceholder?: string;
  score?: number;
  source?: string;
}

const PLACEHOLDER_REGEX = /\[[A-Z][A-Z0-9_]*_\d+\]/g;
const PLACEHOLDER_TYPE_REGEX = /^\[([A-Z0-9_]+)_\d+\]$/;

function escapeRegex(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function detectKnownSessionEntities(text: string, mapping: SessionMapping | null | undefined): PiiMatch[] {
  if (typeof text !== 'string' || text.length === 0 || !mapping?.reverse) {
    return [];
  }

  const knownEntries: Array<{
    placeholder: string;
    type: string;
    needle: string;
    canonical: string;
  }> = [];

  for (const [placeholder, raw] of Object.entries(mapping.reverse)) {
    if (typeof raw !== 'string') continue;
    const needle = raw.trim();
    if (needle.length < 3) continue;
    const typeMatch = PLACEHOLDER_TYPE_REGEX.exec(placeholder);
    if (!typeMatch) continue;
    knownEntries.push({
      placeholder,
      type: typeMatch[1],
      needle,
      canonical: needle.replace(/\s+/g, ' ').toLowerCase(),
    });
  }

  if (knownEntries.length === 0) {
    return [];
  }

  knownEntries.sort((a, b) => b.needle.length - a.needle.length);

  const placeholderSpans: Array<{ start: number; end: number }> = [];
  PLACEHOLDER_REGEX.lastIndex = 0;
  let phMatch: RegExpExecArray | null;
  while ((phMatch = PLACEHOLDER_REGEX.exec(text)) !== null) {
    placeholderSpans.push({ start: phMatch.index, end: phMatch.index + phMatch[0].length });
  }

  const accepted: PiiMatch[] = [];
  for (const entry of knownEntries) {
    const regex = new RegExp(`(?<![\\p{L}\\d])${escapeRegex(entry.needle)}(?![\\p{L}\\d])`, 'giu');
    let match: RegExpExecArray | null;
    while ((match = regex.exec(text)) !== null) {
      const start = match.index;
      const end = start + match[0].length;
      const overlapsPh = placeholderSpans.some((p) => start < p.end && end > p.start);
      if (overlapsPh) continue;
      const overlapsAccepted = accepted.some((a) => start < a.end && end > a.start);
      if (overlapsAccepted) continue;

      accepted.push({
        type: entry.type,
        raw: match[0],
        canonical: entry.canonical,
        existingPlaceholder: entry.placeholder,
        start,
        end,
      });
    }
  }

  accepted.sort((a, b) => a.start - b.start);
  return accepted;
}

export function createEmptyMapping(): SessionMapping {
  return {
    forward: {},
    reverse: {},
    counters: {},
  };
}

export function findBinaryAttachments(body: { messages?: unknown } | null | undefined): string[] {
  if (!body || !Array.isArray(body.messages)) {
    return [];
  }

  const found = new Set<string>();

  for (const msg of body.messages) {
    if (!msg || typeof msg !== 'object') continue;
    const typedMsg = msg as ChatMessage;

    if (Array.isArray(typedMsg.content)) {
      for (const part of typedMsg.content) {
        if (!part || typeof part !== 'object') continue;
        const isBinary = part.type !== 'text'
          || part.image_url !== undefined
          || part.input_image !== undefined
          || part.file !== undefined
          || part.input_file !== undefined
          || part.input_audio !== undefined;
        if (isBinary) {
          found.add(String(part.type || 'binary_part'));
        }
      }
    }

    if (Array.isArray(typedMsg.attachments) && typedMsg.attachments.length > 0) {
      found.add('attachment');
    }
  }

  return Array.from(found);
}

function mergeCounts(target: Record<string, number>, source: Record<string, number>): void {
  for (const [type, count] of Object.entries(source)) {
    target[type] = (target[type] || 0) + count;
  }
}

export function mergeHybridMatches<T extends SpanMatch, U extends SpanMatch>(
  layer1Matches: readonly T[],
  layer2Matches: readonly U[],
): Array<T | U> {
  const accepted: Array<T | U> = [...layer1Matches];

  for (const candidate of layer2Matches) {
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

function applyMatches(
  text: string,
  matches: readonly SpanMatch[],
  mapping: SessionMapping,
): Required<AnonymizeTextResult> {
  if (matches.length === 0) {
    return { text, counts: {}, total: 0, appliedMatches: [] };
  }

  const counts: Record<string, number> = {};
  const appliedMatches: AppliedPiiMatch[] = [];
  let total = 0;
  let result = '';
  let cursor = 0;

  for (const match of matches) {
    const canonical = match.canonical ?? match.raw.trim().replace(/\s+/g, ' ').toLowerCase();
    const forwardKey = `${match.type}:${canonical}`;
    let placeholder = match.existingPlaceholder || mapping.forward[forwardKey];

    if (!placeholder) {
      const nextIndex = (mapping.counters[match.type] || 0) + 1;
      mapping.counters[match.type] = nextIndex;
      placeholder = `[${match.type}_${nextIndex}]`;
      mapping.forward[forwardKey] = placeholder;
      mapping.reverse[placeholder] = match.raw;
    }

    result += text.slice(cursor, match.start) + placeholder;
    cursor = match.end;

    counts[match.type] = (counts[match.type] || 0) + 1;
    total += 1;
    appliedMatches.push({
      type: match.type,
      raw: match.raw,
      canonical,
      placeholder,
      start: match.start,
      end: match.end,
    });
  }

  result += text.slice(cursor);
  return { text: result, counts, total, appliedMatches };
}

export function anonymizeText(text: string, mapping: SessionMapping): AnonymizeTextResult {
  if (typeof text !== 'string' || text.length === 0) {
    return { text, counts: {}, total: 0 };
  }

  const matches = detectSpanishPII(text);
  const { text: redacted, counts, total } = applyMatches(text, matches, mapping);
  return { text: redacted, counts, total };
}

export async function anonymizeTextAsync(
  text: string,
  mapping: SessionMapping,
  { nerDetector, ocrMode = false, returnMatches = false }: AnonymizeOptions = {},
): Promise<AnonymizeTextResult> {
  if (typeof text !== 'string' || text.length === 0) {
    return returnMatches
      ? { text, counts: {}, total: 0, appliedMatches: [] }
      : { text, counts: {}, total: 0 };
  }

  const layer1Matches = detectSpanishPII(text, { ocrMode });
  const knownMatches = detectKnownSessionEntities(text, mapping);
  const deterministicMatches = mergeHybridMatches(layer1Matches, knownMatches);

  let applied: Required<AnonymizeTextResult>;
  if (!nerDetector?.enabled) {
    applied = applyMatches(text, deterministicMatches, mapping);
  } else {
    const layer2Matches = await nerDetector.detect(text);
    const merged = mergeHybridMatches(deterministicMatches, layer2Matches);
    applied = applyMatches(text, merged, mapping);
  }

  if (returnMatches) {
    return applied;
  }
  return { text: applied.text, counts: applied.counts, total: applied.total };
}

export async function anonymizeChatRequest(
  body: ChatCompletionRequest,
  mapping: SessionMapping,
  {
    nerDetector,
    attachmentProcessor,
    attachmentOverrides = null,
    tenantId,
    sessionId,
  }: ChatAnonymizeOptions = {},
): Promise<{ body: ChatCompletionRequest; stats: AnonymizeStats }> {
  const counts: Record<string, number> = {};
  let total = 0;
  let attachmentIndex = 0;

  if (!body || !Array.isArray(body.messages)) {
    return { body, stats: { counts, total } };
  }

  const messages: ChatMessage[] = [];
  for (const msg of body.messages) {
    if (!msg || typeof msg !== 'object') {
      messages.push(msg);
      continue;
    }

    if (attachmentProcessor && Array.isArray(msg.attachments) && msg.attachments.length > 0) {
      attachmentProcessor.rejectLegacyAttachments();
    }

    const nextMsg: ChatMessage = { ...msg };

    if (typeof msg.content === 'string') {
      const res = await anonymizeTextAsync(msg.content, mapping, { nerDetector });
      nextMsg.content = res.text;
      mergeCounts(counts, res.counts);
      total += res.total;
    } else if (Array.isArray(msg.content)) {
      const nextParts: ChatMessageContentPart[] = [];
      for (const part of msg.content) {
        if (part && part.type === 'text' && typeof part.text === 'string') {
          const res = await anonymizeTextAsync(part.text, mapping, { nerDetector });
          mergeCounts(counts, res.counts);
          total += res.total;
          nextParts.push({ ...part, text: res.text });
        } else if (part && typeof part === 'object' && attachmentProcessor) {
          attachmentIndex += 1;
          attachmentProcessor.checkCountLimit?.(attachmentIndex);
          const processed = await attachmentProcessor.processPart(part, mapping, {
            nerDetector,
            tenantId,
            sessionId,
            attachmentIndex,
            overrides: attachmentOverrides,
          });
          if (processed?.stats?.counts) {
            mergeCounts(counts, processed.stats.counts);
          }
          total += processed?.stats?.total || 0;
          if (Array.isArray(processed?.parts)) {
            nextParts.push(...processed.parts);
          }
        } else {
          nextParts.push(part);
        }
      }
      nextMsg.content = nextParts;
    }

    if (Array.isArray(msg.tool_calls)) {
      const nextToolCalls: ChatToolCall[] = [];
      for (const tc of msg.tool_calls) {
        if (tc?.function && typeof tc.function.arguments === 'string') {
          const res = await anonymizeTextAsync(tc.function.arguments, mapping, { nerDetector });
          mergeCounts(counts, res.counts);
          total += res.total;
          nextToolCalls.push({
            ...tc,
            function: {
              ...tc.function,
              arguments: res.text,
            },
          });
        } else {
          nextToolCalls.push(tc);
        }
      }
      nextMsg.tool_calls = nextToolCalls;
    }

    messages.push(nextMsg);
  }

  return {
    body: { ...body, messages },
    stats: { counts, total },
  };
}

export function reidentifyText(text: string, reverseMap: Record<string, string> | null | undefined): string {
  if (typeof text !== 'string' || !reverseMap) {
    return text;
  }

  if (Object.keys(reverseMap).length === 0) {
    return text;
  }

  PLACEHOLDER_REGEX.lastIndex = 0;
  return text.replace(PLACEHOLDER_REGEX, (match) => (
    Object.hasOwn(reverseMap, match) ? reverseMap[match] : match
  ));
}

export function reidentifyChatResponse<T extends ChatCompletionResponse>(
  body: T,
  reverseMap: Record<string, string> | null | undefined,
): T {
  if (!body || !Array.isArray(body.choices) || !reverseMap) {
    return body;
  }

  if (Object.keys(reverseMap).length === 0) {
    return body;
  }

  const choices = body.choices.map((choice) => {
    if (!choice?.message || typeof choice.message !== 'object') {
      return choice;
    }

    const message: ChatMessage = { ...choice.message };

    if (typeof message.content === 'string') {
      message.content = reidentifyText(message.content, reverseMap);
    }
    if (typeof message.reasoning_content === 'string') {
      message.reasoning_content = reidentifyText(message.reasoning_content, reverseMap);
    }
    if (typeof message.refusal === 'string') {
      message.refusal = reidentifyText(message.refusal, reverseMap);
    }
    if (Array.isArray(message.tool_calls)) {
      message.tool_calls = message.tool_calls.map((tc) => {
        if (tc?.function && typeof tc.function.arguments === 'string') {
          return {
            ...tc,
            function: {
              ...tc.function,
              arguments: reidentifyText(tc.function.arguments, reverseMap),
            },
          };
        }
        return tc;
      });
    }

    return { ...choice, message };
  });

  return { ...body, choices };
}
