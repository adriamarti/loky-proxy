import fs from 'node:fs/promises';
import path from 'node:path';
import zlib from 'node:zlib';
import { createCanvas } from '@napi-rs/canvas';
import ExcelJS from 'exceljs';
import sharp from 'sharp';

const OUT_DIR = path.resolve(import.meta.dirname, 'fixtures');

// Valid synthetic Spanish test data (GDPR-safe, never real individuals)
export const SYNTHETIC = {
  person: 'María García López',
  person2: 'Carlos Fernández Ruiz',
  org: 'Despacho Martínez Asociados',
  company: 'Soluciones Iberia S.L.',
  dni: '12345678Z',
  nie: 'X1234567L',
  cif: 'B12345674',
  iban: 'ES91 2100 0418 4502 0005 1332',
  card: '4539 1488 0343 6467',
  nss: '28 12345678 40',
  phone: '+34 612 345 678',
  email: 'maria.garcia@ejemplo-sintetico.es',
  address: 'Calle de Alcalá 45, 3º B, 28014 Madrid',
  city: 'Barcelona',
  code39: 'LOKY-12345',
};

function buildPdfFromStreams(pages) {
  const objects = [];
  const addObj = (body) => {
    objects.push(body);
    return objects.length;
  };

  const catalogId = addObj('');
  const pagesId = addObj('');
  const fontId = addObj('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  const pageIds = [];

  for (const page of pages) {
    const contentBuf = Buffer.isBuffer(page.stream)
      ? page.stream
      : Buffer.from(page.stream, 'latin1');

    const extraObjIds = [];
    if (page.xObjects) {
      for (const xo of page.xObjects) {
        const id = addObj(xo.body);
        extraObjIds.push(`/${xo.name} ${id} 0 R`);
      }
    }

    const header = Buffer.from(`<< /Length ${contentBuf.length} >>\nstream\n`, 'ascii');
    const footer = Buffer.from('\nendstream', 'ascii');
    const contentId = addObj(Buffer.concat([header, contentBuf, footer]));

    const xObjDict = extraObjIds.length > 0 ? ` /XObject << ${extraObjIds.join(' ')} >>` : '';
    const pageId = addObj(
      `<< /Type /Page /Parent ${pagesId} 0 R /MediaBox [0 0 ${page.width ?? 595} ${page.height ?? 842}] /Resources << /Font << /F1 ${fontId} 0 R >>${xObjDict} >> /Contents ${contentId} 0 R >>`,
    );
    pageIds.push(pageId);
  }

  objects[catalogId - 1] = `<< /Type /Catalog /Pages ${pagesId} 0 R >>`;
  objects[pagesId - 1] = `<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(' ')}] /Count ${pageIds.length} >>`;

  const chunks = [Buffer.from('%PDF-1.4\n', 'ascii')];
  let byteLen = chunks[0].length;
  const offsets = [0];

  for (let i = 0; i < objects.length; i++) {
    offsets.push(byteLen);
    const prefix = Buffer.from(`${i + 1} 0 obj\n`, 'ascii');
    const body = Buffer.isBuffer(objects[i]) ? objects[i] : Buffer.from(objects[i], 'latin1');
    const suffix = Buffer.from('\nendobj\n', 'ascii');
    chunks.push(prefix, body, suffix);
    byteLen += prefix.length + body.length + suffix.length;
  }

  const xrefOffset = byteLen;
  let xref = `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i < offsets.length; i++) {
    xref += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  }
  const trailer = `trailer\n<< /Size ${objects.length + 1} /Root ${catalogId} 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
  chunks.push(Buffer.from(xref + trailer, 'ascii'));
  return Buffer.concat(chunks);
}

function buildEncryptedPdf() {
  const base = buildPdfFromStreams([{ stream: 'BT /F1 12 Tf 40 720 Td (Confidential) Tj ET' }]).toString('latin1');
  return Buffer.from(
    base.replace(
      'trailer\n<< /Size 6 /Root 1 0 R >>',
      '6 0 obj\n<< /Filter /Standard /V 1 /R 2 /O <0123456789ABCDEF> /U <0123456789ABCDEF> /P -4 >>\nendobj\ntrailer\n<< /Size 7 /Root 1 0 R /Encrypt 6 0 R >>',
    ),
    'latin1',
  );
}

function escapePdfText(s) {
  return s.replace(/[()\\]/g, '\\$&');
}

function buildMinimalZip(files) {
  const localParts = [];
  const centralParts = [];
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
    centralHeader.writeUInt16LE(0, 8);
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
  const endRecord = Buffer.alloc(22);
  endRecord.writeUInt32LE(0x06054b50, 0);
  endRecord.writeUInt16LE(Object.keys(files).length, 8);
  endRecord.writeUInt16LE(Object.keys(files).length, 10);
  endRecord.writeUInt32LE(centralBuf.length, 12);
  endRecord.writeUInt32LE(offset, 16);

  return Buffer.concat([...localParts, centralBuf, endRecord]);
}

const CODE39 = {
  '0': 'nnnwwnwnn', '1': 'wnnwnnnnw', '2': 'nnwwnnnnw', '3': 'wnwwnnnnn', '4': 'nnnwwnnnw',
  '5': 'wnnwwnnnn', '6': 'nnwwwnnnn', '7': 'nnnwnnwnw', '8': 'wnnwnnwnn', '9': 'nnwwnnwnn',
  A: 'wnnnnwnnw', B: 'nnwnnwnnw', C: 'wnwnnwnnn', D: 'nnnnwwnnw', E: 'wnnnwwnnn',
  F: 'nnwnwwnnn', G: 'nnnnnwwnw', H: 'wnnnnwwnn', I: 'nnwnnwwnn', J: 'nnnnwwwnn',
  K: 'wnnnnnnww', L: 'nnwnnnnww', M: 'wnwnnnnwn', N: 'nnnnwnnww', O: 'wnnnwnnwn',
  P: 'nnwnwnnwn', Q: 'nnnnnnwww', R: 'wnnnnnwwn', S: 'nnwnnnwwn', T: 'nnnnwnwwn',
  U: 'wwnnnnnnw', V: 'nwwnnnnnw', W: 'wwwnnnnnn', X: 'nwnnwnnnw', Y: 'wwnnwnnnn',
  Z: 'nwwnwnnnn', '-': 'nwnnnnwnw', ' ': 'nwwnnnwnn', '*': 'nwnnwnwnn',
};

function drawCode39(ctx, text, x, y, height = 70, narrow = 3, wide = 7) {
  const full = `*${text.toUpperCase()}*`;
  let cursor = x;
  ctx.fillStyle = '#000000';
  for (const ch of full) {
    const pattern = CODE39[ch];
    if (!pattern) continue;
    for (let i = 0; i < pattern.length; i++) {
      const w = pattern[i] === 'w' ? wide : narrow;
      if (i % 2 === 0) ctx.fillRect(cursor, y, w, height);
      cursor += w;
    }
    cursor += narrow;
  }
}

function drawInvoiceCanvas({ includeBarcode = false, includeSignature = false } = {}) {
  const canvas = createCanvas(1200, 900);
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, 1200, 900);

  ctx.fillStyle = '#111111';
  ctx.font = 'bold 34px Sans';
  ctx.fillText('FACTURA DE SERVICIOS PROFESIONALES', 60, 80);

  ctx.font = '24px Sans';
  const lines = [
    `Emisor: ${SYNTHETIC.company}  |  CIF: ${SYNTHETIC.cif}`,
    `Cliente: ${SYNTHETIC.person}`,
    `DNI: ${SYNTHETIC.dni}   NIE: ${SYNTHETIC.nie}`,
    `NSS: ${SYNTHETIC.nss}`,
    `Domicilio: ${SYNTHETIC.address}`,
    `Teléfono: ${SYNTHETIC.phone}`,
    `Correo: ${SYNTHETIC.email}`,
    `IBAN de abono: ${SYNTHETIC.iban}`,
    'Base imponible: 1.000,00 EUR',
    'IVA (21%): 210,00 EUR',
    'TOTAL FACTURA: 1.210,00 EUR',
  ];

  let y = 155;
  for (const line of lines) {
    ctx.fillText(line, 60, y);
    y += 46;
  }

  if (includeBarcode) {
    ctx.font = '20px Sans';
    ctx.fillText('Referencia de seguimiento:', 60, 690);
    drawCode39(ctx, SYNTHETIC.code39, 60, 710, 85, 3, 7);
  }

  if (includeSignature) {
    ctx.font = '22px Sans';
    ctx.fillText('Firma del cliente:', 700, 690);
    ctx.strokeStyle = '#1122aa';
    ctx.lineWidth = 4;
    ctx.beginPath();
    ctx.moveTo(710, 780);
    ctx.bezierCurveTo(760, 710, 800, 820, 850, 745);
    ctx.bezierCurveTo(890, 700, 930, 800, 980, 750);
    ctx.bezierCurveTo(1010, 725, 1040, 785, 1090, 760);
    ctx.stroke();
    ctx.strokeStyle = '#333333';
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(700, 805);
    ctx.lineTo(1110, 805);
    ctx.stroke();
  }

  return canvas;
}

async function main() {
  await fs.mkdir(OUT_DIR, { recursive: true });

  const pdfLines = [
    'CONTRATO DE PRESTACION DE SERVICIOS (DATOS SINTETICOS)',
    `Cliente: ${SYNTHETIC.person}`,
    `DNI: ${SYNTHETIC.dni}`,
    `NIE relacionado: ${SYNTHETIC.nie}`,
    `Empresa: ${SYNTHETIC.company} con CIF ${SYNTHETIC.cif}`,
    `Despacho: ${SYNTHETIC.org}`,
    `Domicilio: ${SYNTHETIC.address}`,
    `Teléfono: ${SYNTHETIC.phone}`,
    `Email: ${SYNTHETIC.email}`,
    `IBAN: ${SYNTHETIC.iban}`,
    `NSS: ${SYNTHETIC.nss}`,
    'Importe total acordado: 1.500,00 EUR mas IVA.',
  ];
  const pdfStream =
    'BT /F1 12 Tf 45 780 Td 20 TL ' +
    pdfLines.map((l, i) => `${i === 0 ? '' : 'T* '}(${escapePdfText(l)}) Tj`).join(' ') +
    ' ET';
  await fs.writeFile(path.join(OUT_DIR, 'contrato_digital.pdf'), buildPdfFromStreams([{ stream: pdfStream }]));

  await fs.writeFile(path.join(OUT_DIR, 'pdf_cifrado.pdf'), buildEncryptedPdf());

  const invoicePng = drawInvoiceCanvas({ includeBarcode: false, includeSignature: false }).toBuffer('image/png');
  await fs.writeFile(path.join(OUT_DIR, 'factura_pii.png'), invoicePng);

  const invoiceExifJpg = await sharp(invoicePng)
    .withMetadata({
      exif: {
        IFD0: {
          Artist: SYNTHETIC.person,
          ImageDescription: `DNI ${SYNTHETIC.dni} IBAN ${SYNTHETIC.iban}`,
        },
      },
    })
    .jpeg({ quality: 92 })
    .toBuffer();
  await fs.writeFile(path.join(OUT_DIR, 'factura_exif.jpg'), invoiceExifJpg);

  const invoiceVisionPng = drawInvoiceCanvas({ includeBarcode: true, includeSignature: true }).toBuffer('image/png');
  await fs.writeFile(path.join(OUT_DIR, 'factura_barcode_firma.png'), invoiceVisionPng);

  const scannedJpg = await sharp(invoicePng).jpeg({ quality: 90 }).toBuffer();
  const imgXObj = Buffer.concat([
    Buffer.from(
      `<< /Type /XObject /Subtype /Image /Width 1200 /Height 900 /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${scannedJpg.length} >>\nstream\n`,
      'ascii',
    ),
    scannedJpg,
    Buffer.from('\nendstream', 'ascii'),
  ]);
  const scannedPdf = buildPdfFromStreams([
    {
      width: 595,
      height: 842,
      stream: 'q 550 0 0 412 22 380 cm /Im0 Do Q',
      xObjects: [{ name: 'Im0', body: imgXObj }],
    },
  ]);
  await fs.writeFile(path.join(OUT_DIR, 'contrato_escaneado.pdf'), scannedPdf);

  const docxXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>
    <w:p><w:r><w:t>INFORME DE CLIENTE (SINTETICO)</w:t></w:r></w:p>
    <w:p><w:r><w:t>Titular: ${SYNTHETIC.person} con DNI ${SYNTHETIC.dni}.</w:t></w:r></w:p>
    <w:p><w:r><w:t>Empresa: ${SYNTHETIC.company} (CIF ${SYNTHETIC.cif}).</w:t></w:r></w:p>
    <w:p><w:r><w:t>Contacto: ${SYNTHETIC.phone} - ${SYNTHETIC.email}.</w:t></w:r></w:p>
    <w:p><w:r><w:t>Cuenta IBAN: ${SYNTHETIC.iban}. Importe: 850 EUR.</w:t></w:r></w:p>
  </w:body>
</w:document>`;
  const docxBuf = buildMinimalZip({
    '[Content_Types].xml':
      '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>',
    '_rels/.rels':
      '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>',
    'word/document.xml': docxXml,
  });
  await fs.writeFile(path.join(OUT_DIR, 'documento_cliente.docx'), docxBuf);

  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('Clientes');
  ws.addRow(['Nombre', 'DNI', 'Telefono', 'Email', 'IBAN', 'Importe_EUR']);
  ws.addRow([SYNTHETIC.person, SYNTHETIC.dni, SYNTHETIC.phone, SYNTHETIC.email, SYNTHETIC.iban, 1210]);
  ws.addRow([SYNTHETIC.person2, SYNTHETIC.nie, '+34 699 888 777', 'carlos@ejemplo.es', SYNTHETIC.iban, 450]);
  const xlsxBuf = await wb.xlsx.writeBuffer();
  await fs.writeFile(path.join(OUT_DIR, 'clientes.xlsx'), Buffer.from(xlsxBuf));

  const csv = [
    'nombre,dni,empresa,cif,telefono,email,importe',
    `"${SYNTHETIC.person}",${SYNTHETIC.dni},"${SYNTHETIC.company}",${SYNTHETIC.cif},"${SYNTHETIC.phone}",${SYNTHETIC.email},1210`,
  ].join('\n');
  await fs.writeFile(path.join(OUT_DIR, 'datos.csv'), csv, 'utf8');

  const txt = [
    'Resumen sintetico de expediente:',
    `Cliente: ${SYNTHETIC.person}`,
    `DNI: ${SYNTHETIC.dni} | NIE: ${SYNTHETIC.nie} | CIF: ${SYNTHETIC.cif}`,
    `IBAN: ${SYNTHETIC.iban} | Tarjeta: ${SYNTHETIC.card} | NSS: ${SYNTHETIC.nss}`,
    `Direccion: ${SYNTHETIC.address}`,
    `Contacto: ${SYNTHETIC.phone} | ${SYNTHETIC.email}`,
    `Despacho: ${SYNTHETIC.org} | Ciudad: ${SYNTHETIC.city}`,
  ].join('\n');
  await fs.writeFile(path.join(OUT_DIR, 'notas.txt'), txt, 'utf8');

  console.log(`Fixtures created in: ${OUT_DIR}`);
  const files = await fs.readdir(OUT_DIR);
  for (const f of files.sort()) {
    const st = await fs.stat(path.join(OUT_DIR, f));
    console.log(`  - ${f} (${(st.size / 1024).toFixed(1)} KB)`);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
