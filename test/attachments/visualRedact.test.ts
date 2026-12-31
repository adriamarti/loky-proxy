import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import sharp from 'sharp';
import { AttachmentError } from '../../src/attachments/inspect.ts';
import {
  buildIndexedOcrText,
  buildRedactionSvg,
  mapSpansToRedactionBoxes,
  redactImageBuffer,
} from '../../src/attachments/visualRedact.ts';
import { createEmptyMapping } from '../../src/engine/anonymizer.ts';

describe('visual image redaction', () => {
  it('merges same-line multi-word spans into one box and splits multi-line spans', () => {
    const words = [
      { text: 'Cliente:', bbox: { x0: 10, y0: 20, x1: 90, y1: 40 }, lineIndex: 0 },
      { text: 'María', bbox: { x0: 100, y0: 20, x1: 160, y1: 40 }, lineIndex: 0 },
      { text: 'García', bbox: { x0: 170, y0: 20, x1: 240, y1: 40 }, lineIndex: 0 },
      { text: 'López', bbox: { x0: 100, y0: 55, x1: 160, y1: 75 }, lineIndex: 1 },
    ];

    const { text, indexedWords } = buildIndexedOcrText(words);
    assert.equal(text, 'Cliente: María García\nLópez');

    const start = text.indexOf('María');
    const end = text.indexOf('López') + 'López'.length;
    const boxes = mapSpansToRedactionBoxes(
      indexedWords,
      [{ type: 'PERSON', placeholder: '[PERSON_1]', start, end }],
      400,
      200,
    );

    assert.equal(boxes.length, 2);
    assert.equal(boxes[0].label, '[PERSON_1]');
    assert.ok(boxes[0].x <= 100 && boxes[0].x + boxes[0].width >= 240);
    assert.ok(boxes[1].x <= 100 && boxes[1].x + boxes[1].width >= 160);

    const svg = buildRedactionSvg(boxes, 400, 200);
    assert.match(svg, /<rect /);
    assert.match(svg, /\[PERSON_1\]/);
  });

  it('draws opaque redaction boxes over PII pixels, leaves untouched areas white, and strips EXIF metadata', async () => {
    const whiteWithExif = await sharp({
      create: {
        width: 400,
        height: 200,
        channels: 3,
        background: { r: 255, g: 255, b: 255 },
      },
    })
      .withMetadata({
        exif: {
          IFD0: {
            Artist: 'Secret Author',
            ImageDescription: 'DNI 12345678Z',
          },
        },
      })
      .jpeg()
      .toBuffer();

    const preMeta = await sharp(whiteWithExif).metadata();
    assert.ok(preMeta.exif, 'fixture image should contain EXIF metadata');

    const mockOcr = {
      enabled: true,
      async recognize() {
        return {
          text: 'DNI 12345678Z',
          words: [
            { text: 'DNI', bbox: { x0: 20, y0: 40, x1: 70, y1: 70 }, lineIndex: 0 },
            { text: '12345678Z', bbox: { x0: 80, y0: 40, x1: 220, y1: 70 }, lineIndex: 0 },
          ],
        };
      },
    };

    const mapping = createEmptyMapping();
    const result = await redactImageBuffer(whiteWithExif, mapping, {
      ocrEngine: mockOcr,
      outputMime: 'image/png',
    });

    assert.equal(result.mime, 'image/png');
    assert.deepEqual(result.placeholders, ['[DNI_1]']);
    assert.equal(mapping.reverse['[DNI_1]'], '12345678Z');
    assert.equal(result.redactionBoxes.length, 1);

    const postMeta = await sharp(result.buffer).metadata();
    assert.equal(postMeta.exif, undefined, 'EXIF metadata must be stripped');

    // Inspect raw pixels: top-left inside redaction box must be darkened, bottom-right untouched stays white
    const { data, info } = await sharp(result.buffer).raw().toBuffer({ resolveWithObject: true });
    const pixelAt = (x: number, y: number): [number, number, number] => {
      const idx = (y * info.width + x) * info.channels;
      return [data[idx], data[idx + 1], data[idx + 2]];
    };

    const redactedCorner = pixelAt(84, 42);
    assert.ok(redactedCorner[0] < 30 && redactedCorner[1] < 30 && redactedCorner[2] < 30);

    const untouchedCorner = pixelAt(380, 180);
    assert.ok(untouchedCorner[0] > 245 && untouchedCorner[1] > 245 && untouchedCorner[2] > 245);
  });

  it('fails closed when PII is detected in OCR text without word bounding boxes', async () => {
    const img = await sharp({
      create: { width: 100, height: 100, channels: 3, background: { r: 255, g: 255, b: 255 } },
    }).png().toBuffer();

    const mockOcr = {
      enabled: true,
      async recognize() {
        return { text: 'DNI 12345678Z', words: [] };
      },
    };

    await assert.rejects(
      () => redactImageBuffer(img, createEmptyMapping(), { ocrEngine: mockOcr }),
      (err: unknown) => err instanceof AttachmentError && err.statusCode === 422 && err.code === 'attachment_redaction_incomplete',
    );
  });

  it('redacts text PII plus FACE, QR, and SIGNATURE visual boxes from docproc sidecar', async () => {
    const imgWithExif = await sharp({
      create: { width: 500, height: 300, channels: 3, background: { r: 255, g: 255, b: 255 } },
    })
      .withMetadata({ exif: { IFD0: { Artist: 'Phone Camera' } } })
      .jpeg()
      .toBuffer();

    const mockDocproc = {
      enabled: true,
      async analyzeImage() {
        return {
          width: 500,
          height: 300,
          text: 'DNI 12345678Z',
          words: [
            { text: 'DNI', bbox: { x0: 20, y0: 20, x1: 60, y1: 50 }, lineIndex: 0 },
            { text: '12345678Z', bbox: { x0: 70, y0: 20, x1: 190, y1: 50 }, lineIndex: 0 },
          ],
          visualPii: [
            { type: 'FACE', bbox: { x0: 320, y0: 20, x1: 420, y1: 120 }, confidence: 0.96 },
            { type: 'QR', bbox: { x0: 20, y0: 150, x1: 120, y1: 250 }, confidence: 1.0 },
            { type: 'SIGNATURE', bbox: { x0: 220, y0: 190, x1: 440, y1: 260 }, confidence: 0.9 },
          ],
        };
      },
    };

    const mapping = createEmptyMapping();
    const result = await redactImageBuffer(imgWithExif, mapping, {
      docprocClient: mockDocproc,
      outputMime: 'image/png',
    });

    assert.equal(result.redactionBoxes.length, 4);
    assert.deepEqual(result.placeholders.sort(), ['[DNI_1]', '[FACE_1]', '[QR_1]', '[SIGNATURE_1]']);
    assert.deepEqual(result.stats, {
      counts: { DNI: 1, FACE: 1, QR: 1, SIGNATURE: 1 },
      total: 4,
    });

    const postMeta = await sharp(result.buffer).metadata();
    assert.equal(postMeta.exif, undefined);

    const { data, info } = await sharp(result.buffer).raw().toBuffer({ resolveWithObject: true });
    const pixelAt = (x: number, y: number): [number, number, number] => {
      const idx = (y * info.width + x) * info.channels;
      return [data[idx], data[idx + 1], data[idx + 2]];
    };

    // Corners inside FACE, QR, and SIGNATURE boxes should be blackened; untouched pixel stays white
    for (const [x, y] of [[75, 22], [325, 25], [25, 155], [225, 195]]) {
      const px = pixelAt(x, y);
      assert.ok(px[0] < 30 && px[1] < 30 && px[2] < 30, `expected dark pixel at (${x},${y})`);
    }
    const clean = pixelAt(485, 285);
    assert.ok(clean[0] > 245 && clean[1] > 245 && clean[2] > 245);
  });

  it('slices horizontal bounds proportionally for fused OCR tokens like DNI:12345678ZNIE:X1234567L', () => {
    const token = 'DNI:12345678ZNIE:X1234567L';
    const { text, indexedWords } = buildIndexedOcrText([
      { text: token, bbox: { x0: 60, y0: 226, x1: 490, y1: 252 }, lineIndex: 0 },
    ]);

    const dniStart = text.indexOf('12345678Z');
    const nieStart = text.indexOf('X1234567L');
    const boxes = mapSpansToRedactionBoxes(
      indexedWords,
      [
        { type: 'DNI', placeholder: '[DNI_1]', start: dniStart, end: dniStart + '12345678Z'.length },
        { type: 'NIE', placeholder: '[NIE_1]', start: nieStart, end: nieStart + 'X1234567L'.length },
      ],
      1200,
      900,
    );

    assert.equal(boxes.length, 2);
    const [boxDni, boxNie] = boxes;
    assert.equal(boxDni.label, '[DNI_1]');
    assert.equal(boxNie.label, '[NIE_1]');
    assert.ok(boxDni.x > 60, `expected DNI box shifted right of 'DNI:', got x=${boxDni.x}`);
    assert.ok(boxDni.x + boxDni.width < boxNie.x + boxNie.width, 'expected distinct DNI and NIE boxes');
    assert.ok(boxNie.x > boxDni.x, 'expected NIE box to start right of DNI box');
  });
});
