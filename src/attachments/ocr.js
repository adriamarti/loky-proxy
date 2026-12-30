import fs from 'node:fs';

function extractWordsFromBlocks(data) {
  const words = [];
  let lineIndex = 0;

  const blocks = Array.isArray(data?.blocks) ? data.blocks : [];
  for (const block of blocks) {
    const paragraphs = Array.isArray(block?.paragraphs) ? block.paragraphs : [];
    for (const paragraph of paragraphs) {
      const lines = Array.isArray(paragraph?.lines) ? paragraph.lines : [];
      for (const line of lines) {
        const lineWords = Array.isArray(line?.words) ? line.words : [];
        let emittedOnLine = false;
        for (const word of lineWords) {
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
              x0: bbox.x0,
              y0: bbox.y0,
              x1: bbox.x1,
              y1: bbox.y1,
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

async function defaultCreateWorker(languages, cacheDir) {
  const { createWorker } = await import('tesseract.js');
  if (cacheDir) {
    fs.mkdirSync(cacheDir, { recursive: true });
  }
  const options = cacheDir ? { cachePath: cacheDir } : {};
  return createWorker(languages, 1, options);
}

export function createOcrEngine(ocrConfig = {}, deps = {}) {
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

  let worker = null;
  let loadPromise = null;
  let loading = false;
  let lastError = null;
  let closed = false;
  let queue = Promise.resolve();

  async function ensureLoaded() {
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
        .catch((err) => {
          loading = false;
          lastError = err?.message || String(err);
          loadPromise = null;
          logger?.error?.({ languages, err: lastError }, 'Failed to initialize Tesseract OCR worker');
          throw err;
        });
    }
    return loadPromise;
  }

  function runSerialized(task) {
    const result = queue.then(task, task);
    queue = result.catch(() => {});
    return result;
  }

  return {
    enabled: true,

    async warmup() {
      try {
        await ensureLoaded();
      } catch {
        // Captured in lastError and exposed via getStatus()
      }
    },

    async recognize(imageBuffer) {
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

    getStatus() {
      return {
        enabled: true,
        ready: Boolean(worker),
        loading,
        languages,
        error: lastError,
      };
    },

    async close() {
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
