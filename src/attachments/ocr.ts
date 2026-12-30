import fs from 'node:fs';
import type { OcrConfig } from '../config.ts';

export interface BoundingBox {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

export interface OcrWord {
  text: string;
  bbox: BoundingBox;
  lineIndex: number;
  confidence?: number | null;
}

export interface OcrResult {
  text: string;
  words: OcrWord[];
}

export interface OcrStatus {
  enabled: boolean;
  ready: boolean;
  loading: boolean;
  languages: string[];
  error: string | null;
}

export interface OcrEngine {
  enabled: boolean;
  recognize(imageBuffer: Buffer): Promise<OcrResult>;
  warmup(): Promise<void>;
  getStatus(): OcrStatus;
  close(): Promise<void>;
}

export interface OcrLogger {
  info?: (...args: unknown[]) => void;
  error?: (...args: unknown[]) => void;
}

interface TesseractWorkerLike {
  recognize(
    image: Buffer,
    options?: Record<string, unknown>,
    output?: Record<string, unknown>,
  ): Promise<{ data?: { text?: string; blocks?: unknown[] | null } }>;
  terminate?: () => Promise<unknown>;
}

export interface OcrDeps {
  createWorker?: (languages: string[], cacheDir: string | null) => Promise<TesseractWorkerLike>;
  logger?: OcrLogger;
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function extractWordsFromBlocks(data: { blocks?: unknown[] | null } | undefined): OcrWord[] {
  const words: OcrWord[] = [];
  let lineIndex = 0;

  for (const rawBlock of asArray(data?.blocks)) {
    const block = rawBlock as { paragraphs?: unknown[] };
    for (const rawParagraph of asArray(block?.paragraphs)) {
      const paragraph = rawParagraph as { lines?: unknown[] };
      for (const rawLine of asArray(paragraph?.lines)) {
        const line = rawLine as { words?: unknown[] };
        let emittedOnLine = false;
        for (const rawWord of asArray(line?.words)) {
          const word = rawWord as {
            text?: unknown;
            bbox?: Partial<BoundingBox>;
            confidence?: unknown;
          };
          const text = typeof word?.text === 'string' ? word.text.trim() : '';
          if (!text) continue;
          const bbox = word?.bbox;
          if (
            !bbox
            || !Number.isFinite(bbox.x0)
            || !Number.isFinite(bbox.y0)
            || !Number.isFinite(bbox.x1)
            || !Number.isFinite(bbox.y1)
          ) {
            continue;
          }
          words.push({
            text,
            bbox: {
              x0: bbox.x0 as number,
              y0: bbox.y0 as number,
              x1: bbox.x1 as number,
              y1: bbox.y1 as number,
            },
            lineIndex,
            confidence: typeof word.confidence === 'number' ? word.confidence : null,
          });
          emittedOnLine = true;
        }
        if (emittedOnLine) {
          lineIndex += 1;
        }
      }
    }
  }

  return words;
}

async function defaultCreateWorker(
  languages: string[],
  cacheDir: string | null,
): Promise<TesseractWorkerLike> {
  const { createWorker } = await import('tesseract.js');
  if (cacheDir) {
    fs.mkdirSync(cacheDir, { recursive: true });
  }
  const options = cacheDir ? { cachePath: cacheDir } : {};
  return createWorker(languages, 1, options) as unknown as TesseractWorkerLike;
}

export function createOcrEngine(ocrConfig: Partial<OcrConfig> = {}, deps: OcrDeps = {}): OcrEngine {
  const enabled = ocrConfig.enabled ?? true;
  const languages = Array.isArray(ocrConfig.languages) && ocrConfig.languages.length > 0
    ? ocrConfig.languages
    : ['spa', 'eng'];
  const cacheDir = ocrConfig.cacheDir || null;
  const createWorkerFn = deps.createWorker ?? defaultCreateWorker;
  const logger = deps.logger;

  if (!enabled) {
    return {
      enabled: false,
      async recognize() {
        throw new Error('OCR engine is disabled');
      },
      async warmup() {},
      getStatus() {
        return {
          enabled: false,
          ready: false,
          loading: false,
          languages: [],
          error: null,
        };
      },
      async close() {},
    };
  }

  let worker: TesseractWorkerLike | null = null;
  let loadPromise: Promise<TesseractWorkerLike> | null = null;
  let loading = false;
  let lastError: string | null = null;
  let closed = false;
  let queue: Promise<unknown> = Promise.resolve();

  async function ensureLoaded(): Promise<TesseractWorkerLike> {
    if (worker) return worker;
    if (closed) {
      throw new Error('OCR engine is closed');
    }
    if (!loadPromise) {
      loading = true;
      lastError = null;
      logger?.info?.({ languages, cacheDir }, 'Initializing local Tesseract OCR worker');

      loadPromise = createWorkerFn(languages, cacheDir)
        .then((created) => {
          worker = created;
          loading = false;
          logger?.info?.({ languages }, 'Local Tesseract OCR worker ready');
          return created;
        })
        .catch((err: unknown) => {
          loading = false;
          lastError = err instanceof Error ? err.message : String(err);
          loadPromise = null;
          logger?.error?.({ languages, err: lastError }, 'Failed to initialize Tesseract OCR worker');
          throw err;
        });
    }
    return loadPromise;
  }

  function runSerialized<T>(task: () => Promise<T>): Promise<T> {
    const result = queue.then(task, task);
    queue = result.catch(() => {});
    return result;
  }

  return {
    enabled: true,

    async warmup(): Promise<void> {
      try {
        await ensureLoaded();
      } catch {
        // Captured in lastError and exposed via getStatus()
      }
    },

    async recognize(imageBuffer: Buffer): Promise<OcrResult> {
      if (!Buffer.isBuffer(imageBuffer) || imageBuffer.length === 0) {
        return { text: '', words: [] };
      }

      return runSerialized(async () => {
        const activeWorker = await ensureLoaded();
        const result = await activeWorker.recognize(imageBuffer, {}, { blocks: true });
        const data = result?.data ?? {};
        const words = extractWordsFromBlocks(data);
        const text = typeof data.text === 'string'
          ? data.text
          : words.map((w) => w.text).join(' ');
        return { text, words };
      });
    },

    getStatus(): OcrStatus {
      return {
        enabled: true,
        ready: Boolean(worker),
        loading,
        languages,
        error: lastError,
      };
    },

    async close(): Promise<void> {
      closed = true;
      await queue;
      if (worker && typeof worker.terminate === 'function') {
        await worker.terminate();
      }
      worker = null;
      loadPromise = null;
    },
  };
}
