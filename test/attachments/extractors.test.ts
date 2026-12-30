import assert from 'node:assert/strict';
import zlib from 'node:zlib';
import ExcelJS from 'exceljs';
import { describe, it } from 'node:test';
import { extractDocx, extractPlainText, extractXlsx } from '../../src/attachments/extractors/office.ts';
import { extractPdfPages } from '../../src/attachments/extractors/pdf.ts';
import { AttachmentError } from '../../src/attachments/inspect.ts';

function buildMinimalPdf({
  text = null,
  numPages = 1,
  encrypted = false,
}: {
  text?: string | null;
  numPages?: number;
  encrypted?: boolean;
} = {}): Buffer {
  const objects: string[] = [];
  const addObj = (body: string): number => {
    objects.push(body);
    return objects.length;
  };

  const catalogId = addObj(''); // placeholder 1
  const pagesId = addObj(''); // placeholder 2
  const fontId = addObj('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');
  const pageIds: number[] = [];

  for (let i = 0; i < numPages; i += 1) {
    const contentStream = text
      ? `BT /F1 12 Tf 40 720 Td (${text.replace(/[()\\]/g, '\\$&')}) Tj ET`
      : 'q 1 1 1 rg 0 0 612 792 re f Q';
    const contentId = addObj(
      `<< /Length ${Buffer.byteLength(contentStream, 'ascii')} >>\nstream\n${contentStream}\nendstream`,
    );
    const pageId = addObj(
      `<< /Type /Page /Parent ${pagesId} 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${fontId} 0 R >> >> /Contents ${contentId} 0 R >>`,
    );
    pageIds.push(pageId);
  }

  objects[catalogId - 1] = `<< /Type /Catalog /Pages ${pagesId} 0 R >>`;
  objects[pagesId - 1] = `<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(' ')}] /Count ${numPages} >>`;

  let encryptId: number | null = null;
  if (encrypted) {
    encryptId = addObj(
      '<< /Filter /Standard /V 1 /R 2 /O <0123456789ABCDEF0123456789ABCDEF0123456789ABCDEF0123456789ABCDEF> /U <0123456789ABCDEF0123456789ABCDEF0123456789ABCDEF0123456789ABCDEF> /P -4 >>',
    );
  }

  let pdf = '%PDF-1.4\n';
  const offsets = [0];
  for (let i = 0; i < objects.length; i += 1) {
    offsets.push(Buffer.byteLength(pdf, 'ascii'));
    pdf += `${i + 1} 0 obj\n${objects[i]}\nendobj\n`;
  }

  const xrefOffset = Buffer.byteLength(pdf, 'ascii');
  pdf += `xref\n0 ${objects.length + 1}\n`;
  pdf += '0000000000 65535 f \n';
  for (let i = 1; i < offsets.length; i += 1) {
    pdf += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  }

  const encryptRef = encryptId ? ` /Encrypt ${encryptId} 0 R` : '';
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root ${catalogId} 0 R${encryptRef} >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
  return Buffer.from(pdf, 'ascii');
}

function buildMinimalZip(files: Record<string, string | Buffer>): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const [name, content] of Object.entries(files)) {
    const nameBuf = Buffer.from(name, 'utf8');
    const dataBuf = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8');
    const compressed = zlib.deflateRawSync(dataBuf);
    const crc = zlib.crc32(dataBuf) >>> 0;

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(0, 6);
    localHeader.writeUInt16LE(8, 8);
    localHeader.writeUInt32LE(crc, 14);
    localHeader.writeUInt32LE(compressed.length, 18);
    localHeader.writeUInt32LE(dataBuf.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(20, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(8, 10);
    centralHeader.writeUInt32LE(crc, 16);
    centralHeader.writeUInt32LE(compressed.length, 20);
    centralHeader.writeUInt32LE(dataBuf.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt32LE(offset, 42);

    localParts.push(localHeader, nameBuf, compressed);
    centralParts.push(centralHeader, nameBuf);
    offset += localHeader.length + nameBuf.length + compressed.length;
  }

  const centralBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(Object.keys(files).length, 8);
  eocd.writeUInt16LE(Object.keys(files).length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);

  return Buffer.concat([...localParts, centralBuf, eocd]);
}

describe('document extractors', () => {
  it('extracts digital text from a PDF', async () => {
    const pdf = buildMinimalPdf({ text: 'Contrato laboral de cliente con DNI 12345678Z y email ana@test.es' });
    const result = await extractPdfPages(pdf, { maxPages: 5 });

    assert.equal(result.numPages, 1);
    assert.equal(result.pages[0].usedOcr, false);
    assert.match(result.pages[0].text, /12345678Z/);
    assert.match(result.pages[0].text, /ana@test\.es/);
  });

  it('renders scanned PDF pages to PNG and invokes OCR engine', async () => {
    const pdf = buildMinimalPdf({ text: null, numPages: 1 });
    let ocrCalledWithPng = false;

    const mockOcr = {
      enabled: true,
      async recognize(pngBuffer: Buffer) {
        ocrCalledWithPng = Buffer.isBuffer(pngBuffer)
          && pngBuffer[0] === 0x89
          && pngBuffer[1] === 0x50;
        return { text: 'Escaneado DNI 12345678Z', words: [] };
      },
    };

    const result = await extractPdfPages(pdf, { maxPages: 5, ocrEngine: mockOcr });
    assert.equal(ocrCalledWithPng, true);
    assert.equal(result.pages[0].usedOcr, true);
    assert.match(result.pages[0].text, /12345678Z/);
  });

  it('enforces maxPages and rejects encrypted PDFs fail-closed', async () => {
    const twoPagePdf = buildMinimalPdf({ text: 'Pagina con suficiente texto digital para pasar el minimo', numPages: 2 });
    await assert.rejects(
      () => extractPdfPages(twoPagePdf, { maxPages: 1 }),
      (err: unknown) => err instanceof AttachmentError && err.statusCode === 413 && err.code === 'attachment_page_limit_exceeded',
    );

    const encryptedPdf = buildMinimalPdf({ text: 'Secreto', encrypted: true });
    await assert.rejects(
      () => extractPdfPages(encryptedPdf, { maxPages: 5 }),
      (err: unknown) => err instanceof AttachmentError && err.statusCode === 422 && err.code === 'encrypted_pdf_unsupported',
    );
  });

  it('extracts text from XLSX, DOCX, and UTF-8 plain text/CSV in memory', async () => {
    const wb = new ExcelJS.Workbook();
    const sheet = wb.addWorksheet('Clientes');
    sheet.addRow(['Nombre', 'DNI', 'IBAN']);
    sheet.addRow(['Ana Perez', '12345678Z', 'ES91 2100 0418 4502 0005 1332']);
    const xlsxBuf = Buffer.from(await wb.xlsx.writeBuffer());

    const xlsxText = await extractXlsx(xlsxBuf);
    assert.match(xlsxText, /\[Hoja: Clientes\]/);
    assert.match(xlsxText, /12345678Z/);

    const docxBuf = buildMinimalZip({
      '[Content_Types].xml': '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>',
      '_rels/.rels': '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>',
      'word/document.xml': '<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>Factura de DNI 12345678Z</w:t></w:r></w:p></w:body></w:document>',
    });
    const docxText = await extractDocx(docxBuf);
    assert.match(docxText, /Factura de DNI 12345678Z/);

    const csvText = extractPlainText(Buffer.from('nombre,email\nAna,ana@ejemplo.es\n', 'utf8'));
    assert.match(csvText, /ana@ejemplo\.es/);
  });
});
