import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  AttachmentError,
  DOCX_MIME,
  XLSX_MIME,
  classifyPart,
  neutralizeFilename,
  parseDataUri,
  sniffMimeType,
} from '../../src/attachments/inspect.ts';

describe('attachment inspection', () => {
  it('parses base64 data URIs and raw base64 payloads', () => {
    const raw = Buffer.from('hello world', 'utf8');
    const uri = `data:text/plain;charset=utf-8;base64,${raw.toString('base64')}`;
    const parsed = parseDataUri(uri);
    assert.equal(parsed.declaredMime, 'text/plain');
    assert.deepEqual(parsed.buffer, raw);

    const parsedRaw = parseDataUri(raw.toString('base64'), { allowRawBase64: true });
    assert.equal(parsedRaw.declaredMime, null);
    assert.deepEqual(parsedRaw.buffer, raw);
  });

  it('blocks remote URLs and enforces size limits', () => {
    assert.throws(
      () => parseDataUri('https://example.com/dni.png'),
      (err: unknown) => err instanceof AttachmentError && err.statusCode === 400 && err.code === 'remote_attachment_blocked',
    );
    assert.throws(
      () => parseDataUri('http://169.254.169.254/latest/meta-data/'),
      (err: unknown) => err instanceof AttachmentError && err.statusCode === 400 && err.code === 'remote_attachment_blocked',
    );
    assert.throws(
      () => parseDataUri('file:///etc/passwd'),
      (err: unknown) => err instanceof AttachmentError && err.statusCode === 400 && err.code === 'remote_attachment_blocked',
    );

    const big = Buffer.alloc(2048, 0x41);
    assert.throws(
      () => parseDataUri(`data:text/plain;base64,${big.toString('base64')}`, { maxBytes: 1024 }),
      (err: unknown) => err instanceof AttachmentError && err.statusCode === 413 && err.code === 'attachment_too_large',
    );
  });

  it('sniffs real MIME types via magic bytes instead of trusting declared headers', () => {
    assert.equal(sniffMimeType(Buffer.from('%PDF-1.7\n'), 'image/png'), 'application/pdf');
    assert.equal(
      sniffMimeType(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), 'text/plain'),
      'image/png',
    );
    assert.equal(sniffMimeType(Buffer.from([0xff, 0xd8, 0xff, 0xe0]), 'application/octet-stream'), 'image/jpeg');

    const webp = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBP')]);
    assert.equal(sniffMimeType(webp), 'image/webp');

    const docxLikeZip = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.from('word/document.xml')]);
    assert.equal(sniffMimeType(docxLikeZip), DOCX_MIME);

    const xlsxLikeZip = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.from('xl/workbook.xml')]);
    assert.equal(sniffMimeType(xlsxLikeZip), XLSX_MIME);

    const genericZip = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.from('secret.exe')]);
    assert.equal(sniffMimeType(genericZip), 'application/octet-stream');

    assert.equal(sniffMimeType(Buffer.from('nombre,dni\nAna,12345678Z\n', 'utf8'), null, 'clientes.csv'), 'text/csv');
    assert.equal(sniffMimeType(Buffer.from([0x00, 0x01, 0x02]), 'text/plain', 'fake.txt'), 'application/octet-stream');
  });

  it('neutralizes PII-bearing filenames and classifies multimodal part shapes', () => {
    assert.equal(neutralizeFilename('application/pdf', 2), 'documento_2.pdf');
    assert.equal(neutralizeFilename(XLSX_MIME, 1), 'hoja_calculo_1.xlsx');
    assert.equal(neutralizeFilename('image/png', 3), 'imagen_3.png');

    const imgPart = classifyPart({
      type: 'image_url',
      image_url: { url: 'data:image/png;base64,AA==', detail: 'high' },
    });
    assert.equal(imgPart.kind, 'image');
    assert.equal(imgPart.detail, 'high');

    const inputImg = classifyPart({
      type: 'input_image',
      image_url: 'data:image/png;base64,AA==',
    });
    assert.equal(inputImg.kind, 'image');
    assert.equal(inputImg.partType, 'input_image');

    const filePart = classifyPart({
      type: 'file',
      file: { filename: 'Nomina_Maria_12345678Z.pdf', file_data: 'JVBERi0xLjQK' },
    });
    assert.equal(filePart.kind, 'file');
    assert.equal(filePart.filename, 'Nomina_Maria_12345678Z.pdf');

    const audioPart = classifyPart({
      type: 'input_audio',
      input_audio: { data: 'AA==', format: 'wav' },
    });
    assert.equal(audioPart.kind, 'audio');
  });
});
