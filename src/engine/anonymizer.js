import { detectSpanishPII } from '../detectors/es.js';

const PLACEHOLDER_REGEX = /\[[A-Z][A-Z0-9_]*_\d+\]/g;
const PLACEHOLDER_TYPE_REGEX = /^\[([A-Z0-9_]+)_\d+\]$/;

function escapeRegex(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function detectKnownSessionEntities(text, mapping) {
  if (typeof text !== 'string' || text.length === 0 || !mapping?.reverse) {
    return [];
  }

  const knownEntries = [];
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

  const placeholderSpans = [];
  PLACEHOLDER_REGEX.lastIndex = 0;
  let phMatch;
  while ((phMatch = PLACEHOLDER_REGEX.exec(text)) !== null) {
    placeholderSpans.push({ start: phMatch.index, end: phMatch.index + phMatch[0].length });
  }

  const accepted = [];
  for (const entry of knownEntries) {
    const regex = new RegExp(`(?<![\\p{L}\\d])${escapeRegex(entry.needle)}(?![\\p{L}\\d])`, 'giu');
    let match;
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

export function createEmptyMapping() {
  return {
    forward: {},
    reverse: {},
    counters: {},
  };
}

export function findBinaryAttachments(body) {
  if (!body || !Array.isArray(body.messages)) {
    return [];
  }

  const found = new Set();

  for (const msg of body.messages) {
    if (!msg || typeof msg !== 'object') continue;

    if (Array.isArray(msg.content)) {
      for (const part of msg.content) {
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

    if (Array.isArray(msg.attachments) && msg.attachments.length > 0) {
      found.add('attachment');
    }
  }

  return Array.from(found);
}

function mergeCounts(target, source) {
  for (const [type, count] of Object.entries(source)) {
    target[type] = (target[type] || 0) + count;
  }
}

export function mergeHybridMatches(layer1Matches, layer2Matches) {
  const accepted = [...layer1Matches];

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

function applyMatches(text, matches, mapping) {
  if (matches.length === 0) {
    return { text, counts: {}, total: 0, appliedMatches: [] };
  }

  const counts = {};
  const appliedMatches = [];
  let total = 0;
  let result = '';
  let cursor = 0;

  for (const match of matches) {
    const forwardKey = `${match.type}:${match.canonical}`;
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
      canonical: match.canonical,
      placeholder,
      start: match.start,
      end: match.end,
    });
  }

  result += text.slice(cursor);
  return { text: result, counts, total, appliedMatches };
}

export function anonymizeText(text, mapping) {
  if (typeof text !== 'string' || text.length === 0) {
    return { text, counts: {}, total: 0 };
  }

  const matches = detectSpanishPII(text);
  const { text: redacted, counts, total } = applyMatches(text, matches, mapping);
  return { text: redacted, counts, total };
}

export async function anonymizeTextAsync(
  text,
  mapping,
  { nerDetector, ocrMode = false, returnMatches = false } = {},
) {
  if (typeof text !== 'string' || text.length === 0) {
    return returnMatches
      ? { text, counts: {}, total: 0, appliedMatches: [] }
      : { text, counts: {}, total: 0 };
  }

  const layer1Matches = detectSpanishPII(text, { ocrMode });
  const knownMatches = detectKnownSessionEntities(text, mapping);
  const deterministicMatches = mergeHybridMatches(layer1Matches, knownMatches);

  let applied;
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
  body,
  mapping,
  { nerDetector, attachmentProcessor, attachmentOverrides = null, tenantId, sessionId } = {},
) {
  const counts = {};
  let total = 0;
  let attachmentIndex = 0;

  if (!body || !Array.isArray(body.messages)) {
    return { body, stats: { counts, total } };
  }

  const messages = [];
  for (const msg of body.messages) {
    if (!msg || typeof msg !== 'object') {
      messages.push(msg);
      continue;
    }

    if (attachmentProcessor && Array.isArray(msg.attachments) && msg.attachments.length > 0) {
      attachmentProcessor.rejectLegacyAttachments();
    }

    const nextMsg = { ...msg };

    if (typeof msg.content === 'string') {
      const res = await anonymizeTextAsync(msg.content, mapping, { nerDetector });
      nextMsg.content = res.text;
      mergeCounts(counts, res.counts);
      total += res.total;
    } else if (Array.isArray(msg.content)) {
      const nextParts = [];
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
      const nextToolCalls = [];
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

export function reidentifyText(text, reverseMap) {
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

export function reidentifyChatResponse(body, reverseMap) {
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

    const message = { ...choice.message };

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
