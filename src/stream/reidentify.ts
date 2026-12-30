import { Transform, type TransformCallback } from 'node:stream';
import { StringDecoder } from 'node:string_decoder';

export interface PlaceholderReplacer {
  push(fragment: string | null | undefined): string;
  flush(): string;
}

interface SseToolCallDelta {
  index?: number | null;
  function?: {
    arguments?: string;
    [key: string]: unknown;
  };
  [key: string]: unknown;
}

interface SseDelta {
  content?: string;
  reasoning_content?: string;
  tool_calls?: SseToolCallDelta[];
  [key: string]: unknown;
}

interface SseChoice {
  index?: number;
  delta?: SseDelta;
  finish_reason?: string | null;
  [key: string]: unknown;
}

interface SsePayload {
  id?: string;
  object?: string;
  created?: number;
  model?: string;
  choices?: SseChoice[];
  [key: string]: unknown;
}

interface SseTemplate {
  id?: string;
  object?: string;
  created?: number;
  model?: string;
}

export function createPlaceholderReplacer(
  reverseMap: Record<string, string> | null | undefined,
): PlaceholderReplacer {
  const keys = Object.keys(reverseMap || {});
  if (keys.length === 0 || !reverseMap) {
    return {
      push: (fragment) => fragment ?? '',
      flush: () => '',
    };
  }

  const maxKeyLen = Math.max(...keys.map((k) => k.length));
  let pending = '';

  return {
    push(fragment: string | null | undefined): string {
      if (!fragment) return '';

      const input = pending + fragment;
      pending = '';

      let out = '';
      let idx = 0;

      while (idx < input.length) {
        const pos = input.indexOf('[', idx);
        if (pos === -1) {
          out += input.slice(idx);
          break;
        }

        out += input.slice(idx, pos);

        const closePos = input.indexOf(']', pos + 1);
        if (closePos !== -1 && closePos - pos + 1 <= maxKeyLen) {
          const candidate = input.slice(pos, closePos + 1);
          if (Object.hasOwn(reverseMap, candidate)) {
            out += reverseMap[candidate];
            idx = closePos + 1;
            continue;
          }
        }

        const tail = input.slice(pos);
        if (tail.length < maxKeyLen && keys.some((k) => k.startsWith(tail))) {
          pending = tail;
          break;
        }

        out += '[';
        idx = pos + 1;
      }

      return out;
    },

    flush(): string {
      const rest = pending;
      pending = '';
      return rest;
    },
  };
}

export function createTextReidentifyStream(reverseMap: Record<string, string>): Transform {
  const decoder = new StringDecoder('utf8');
  const replacer = createPlaceholderReplacer(reverseMap);

  return new Transform({
    transform(chunk: Buffer | string, _encoding: BufferEncoding, callback: TransformCallback) {
      const text = Buffer.isBuffer(chunk) ? decoder.write(chunk) : String(chunk);
      const output = replacer.push(text);
      if (output) {
        this.push(output);
      }
      callback();
    },

    flush(callback: TransformCallback) {
      const tail = decoder.end();
      const output = replacer.push(tail) + replacer.flush();
      if (output) {
        this.push(output);
      }
      callback();
    },
  });
}

function getOrCreateReplacer<K>(
  map: Map<K, PlaceholderReplacer>,
  key: K,
  reverseMap: Record<string, string>,
): PlaceholderReplacer {
  let replacer = map.get(key);
  if (!replacer) {
    replacer = createPlaceholderReplacer(reverseMap);
    map.set(key, replacer);
  }
  return replacer;
}

export function createSSEReidentifyStream(reverseMap: Record<string, string>): Transform {
  const decoder = new StringDecoder('utf8');
  const contentReplacers = new Map<number, PlaceholderReplacer>();
  const reasoningReplacers = new Map<number, PlaceholderReplacer>();
  const toolArgReplacers = new Map<string, PlaceholderReplacer>();

  let lineBuffer = '';
  let lastTemplate: SseTemplate | null = null;

  function flushRemainingEvents(): string {
    const flushedChoices = new Map<number, SseDelta>();

    for (const [idx, replacer] of contentReplacers.entries()) {
      const rest = replacer.flush();
      if (rest) {
        const delta = flushedChoices.get(idx) ?? {};
        delta.content = (delta.content ?? '') + rest;
        flushedChoices.set(idx, delta);
      }
    }

    for (const [idx, replacer] of reasoningReplacers.entries()) {
      const rest = replacer.flush();
      if (rest) {
        const delta = flushedChoices.get(idx) ?? {};
        delta.reasoning_content = (delta.reasoning_content ?? '') + rest;
        flushedChoices.set(idx, delta);
      }
    }

    for (const [key, replacer] of toolArgReplacers.entries()) {
      const rest = replacer.flush();
      if (rest) {
        const [choiceIdxStr, toolIdxStr] = key.split(':');
        const choiceIdx = Number(choiceIdxStr);
        const toolIdx = Number(toolIdxStr);
        const delta = flushedChoices.get(choiceIdx) ?? {};
        delta.tool_calls = delta.tool_calls ?? [];
        delta.tool_calls.push({ index: toolIdx, function: { arguments: rest } });
        flushedChoices.set(choiceIdx, delta);
      }
    }

    if (flushedChoices.size === 0) {
      return '';
    }

    const choices: SseChoice[] = Array.from(flushedChoices.entries()).map(([index, delta]) => ({
      index,
      delta,
      finish_reason: null,
    }));

    const payload: SsePayload = {
      ...(lastTemplate || { object: 'chat.completion.chunk' }),
      choices,
    };

    return `data: ${JSON.stringify(payload)}\n\n`;
  }

  function processLine(rawLine: string, push: (out: string) => void): void {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    const trimmed = line.trim();

    if (trimmed === 'data: [DONE]' || trimmed === 'data:[DONE]') {
      const flushed = flushRemainingEvents();
      if (flushed) {
        push(flushed);
      }
      push('data: [DONE]\n');
      return;
    }

    if (!line.startsWith('data:')) {
      push(`${line}\n`);
      return;
    }

    const jsonText = line.slice(5).trim();
    if (!jsonText) {
      push(`${line}\n`);
      return;
    }

    let payload: SsePayload;
    try {
      payload = JSON.parse(jsonText) as SsePayload;
    } catch {
      push(`${line}\n`);
      return;
    }

    lastTemplate = {
      ...(payload.id !== undefined ? { id: payload.id } : {}),
      ...(payload.object !== undefined ? { object: payload.object } : {}),
      ...(payload.created !== undefined ? { created: payload.created } : {}),
      ...(payload.model !== undefined ? { model: payload.model } : {}),
    };

    if (Array.isArray(payload.choices)) {
      for (const choice of payload.choices) {
        if (!choice || typeof choice !== 'object') continue;
        const idx = choice.index ?? 0;
        const delta = choice.delta;

        if (delta && typeof delta === 'object') {
          if (typeof delta.content === 'string') {
            delta.content = getOrCreateReplacer(contentReplacers, idx, reverseMap).push(delta.content);
          }
          if (typeof delta.reasoning_content === 'string') {
            delta.reasoning_content = getOrCreateReplacer(reasoningReplacers, idx, reverseMap).push(
              delta.reasoning_content,
            );
          }
          if (Array.isArray(delta.tool_calls)) {
            for (let tcPos = 0; tcPos < delta.tool_calls.length; tcPos += 1) {
              const tc = delta.tool_calls[tcPos];
              if (!tc || typeof tc !== 'object') continue;
              // Gemini's OpenAI-compatible stream omits tool_calls[].index, causing clients like OpenWebUI to drop them
              if (tc.index === undefined || tc.index === null) {
                tc.index = tcPos;
              }
              if (tc.function && typeof tc.function.arguments === 'string') {
                const key = `${idx}:${tc.index}`;
                tc.function.arguments = getOrCreateReplacer(toolArgReplacers, key, reverseMap).push(
                  tc.function.arguments,
                );
              }
            }
          }
        }

        if (choice.finish_reason !== null && choice.finish_reason !== undefined) {
          const contentRest = contentReplacers.get(idx)?.flush() || '';
          if (contentRest) {
            choice.delta = choice.delta ?? {};
            choice.delta.content = (choice.delta.content ?? '') + contentRest;
          }

          const reasoningRest = reasoningReplacers.get(idx)?.flush() || '';
          if (reasoningRest) {
            choice.delta = choice.delta ?? {};
            choice.delta.reasoning_content = (choice.delta.reasoning_content ?? '') + reasoningRest;
          }

          const prefix = `${idx}:`;
          for (const [key, replacer] of toolArgReplacers.entries()) {
            if (!key.startsWith(prefix)) continue;
            const argRest = replacer.flush();
            if (!argRest) continue;
            const toolIdx = Number(key.slice(prefix.length));
            choice.delta = choice.delta ?? {};
            choice.delta.tool_calls = choice.delta.tool_calls ?? [];
            const existing = choice.delta.tool_calls.find((tc) => (tc.index ?? 0) === toolIdx);
            if (existing) {
              existing.function = existing.function ?? {};
              existing.function.arguments = (existing.function.arguments ?? '') + argRest;
            } else {
              choice.delta.tool_calls.push({ index: toolIdx, function: { arguments: argRest } });
            }
          }
        }
      }
    }

    push(`data: ${JSON.stringify(payload)}\n`);
  }

  return new Transform({
    transform(chunk: Buffer | string, _encoding: BufferEncoding, callback: TransformCallback) {
      const text = Buffer.isBuffer(chunk) ? decoder.write(chunk) : String(chunk);
      lineBuffer += text;

      let newlineIdx: number;
      while ((newlineIdx = lineBuffer.indexOf('\n')) !== -1) {
        const line = lineBuffer.slice(0, newlineIdx);
        lineBuffer = lineBuffer.slice(newlineIdx + 1);
        processLine(line, (out) => this.push(out));
      }

      callback();
    },

    flush(callback: TransformCallback) {
      lineBuffer += decoder.end();
      if (lineBuffer.length > 0) {
        processLine(lineBuffer, (out) => this.push(out));
        lineBuffer = '';
      }

      const flushed = flushRemainingEvents();
      if (flushed) {
        this.push(flushed);
      }

      callback();
    },
  });
}
