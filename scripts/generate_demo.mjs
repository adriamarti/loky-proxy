import 'dotenv/config';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createCanvas, loadImage } from '@napi-rs/canvas';
import sharp from 'sharp';
import { renderPdfToPngBuffers } from '../src/attachments/extractors/pdf.ts';
import { loadConfig } from '../src/config.ts';
import { buildServer } from '../src/server.ts';

const FIXTURES_DIR = path.resolve(import.meta.dirname, '..', 'test', 'e2e', 'fixtures');
const OUT_DIR = path.resolve(import.meta.dirname, '..', 'demo-output');

function escapeHtml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function highlightPlaceholders(str) {
  return escapeHtml(str).replace(
    /(\[(?:PERSON|ORG|LOC|DNI|NIE|CIF|IBAN|CARD|NSS|PHONE|EMAIL|ADDRESS|FACE|QR|SIGNATURE)_\d+\])/g,
    '<mark class="ph">$1</mark>',
  );
}

function extractTextFromContent(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((p) => p?.type === 'text' && typeof p.text === 'string')
    .map((p) => p.text)
    .join('\n\n');
}

function extractImageDataUris(content) {
  if (!Array.isArray(content)) return [];
  const out = [];
  for (const part of content) {
    const url = part?.image_url?.url || (typeof part?.image_url === 'string' ? part.image_url : null);
    if (typeof url === 'string' && url.startsWith('data:image/')) {
      out.push(url);
    }
  }
  return out;
}

function dataUriToBuffer(uri) {
  const idx = uri.indexOf(',');
  return Buffer.from(uri.slice(idx + 1), 'base64');
}

async function buildSideBySidePng(originalBuf, redactedBuf, title) {
  const [origImg, redImg] = await Promise.all([loadImage(originalBuf), loadImage(redactedBuf)]);
  const panelW = Math.min(900, Math.max(origImg.width, redImg.width));
  const scaleOrig = panelW / origImg.width;
  const scaleRed = panelW / redImg.width;
  const hOrig = Math.round(origImg.height * scaleOrig);
  const hRed = Math.round(redImg.height * scaleRed);
  const panelH = Math.max(hOrig, hRed);
  const headerH = 72;
  const pad = 24;
  const totalW = panelW * 2 + pad * 3;
  const totalH = panelH + headerH + pad * 2 + 44;

  const canvas = createCanvas(totalW, totalH);
  const ctx = canvas.getContext('2d');

  // Dark clean background for landing / slide readiness
  ctx.fillStyle = '#0b1120';
  ctx.fillRect(0, 0, totalW, totalH);

  ctx.fillStyle = '#f8fafc';
  ctx.font = 'bold 26px Sans';
  ctx.fillText(title, pad, 44);

  // Left header badge
  ctx.fillStyle = '#7f1d1d';
  ctx.fillRect(pad, headerH, panelW, 38);
  ctx.fillStyle = '#fecaca';
  ctx.font = 'bold 18px Sans';
  ctx.fillText('ORIGINAL (cliente — contiene PII)', pad + 16, headerH + 25);

  // Right header badge
  ctx.fillStyle = '#064e3b';
  ctx.fillRect(pad * 2 + panelW, headerH, panelW, 38);
  ctx.fillStyle = '#a7f3d0';
  ctx.font = 'bold 18px Sans';
  ctx.fillText('ENVIADO AL LLM (LokyProxy — anonimizado)', pad * 2 + panelW + 16, headerH + 25);

  // White backing behind images
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(pad, headerH + 44, panelW, hOrig);
  ctx.drawImage(origImg, pad, headerH + 44, panelW, hOrig);

  ctx.fillStyle = '#ffffff';
  ctx.fillRect(pad * 2 + panelW, headerH + 44, panelW, hRed);
  ctx.drawImage(redImg, pad * 2 + panelW, headerH + 44, panelW, hRed);

  return canvas.toBuffer('image/png');
}

function countPlaceholders(str) {
  const counts = {};
  const matches = str.match(/\[(?:PERSON|ORG|LOC|DNI|NIE|CIF|IBAN|CARD|NSS|PHONE|EMAIL|ADDRESS|FACE|QR|SIGNATURE)_\d+\]/g) || [];
  const seen = new Set();
  for (const m of matches) {
    if (seen.has(m)) continue;
    seen.add(m);
    const type = m.slice(1, m.lastIndexOf('_'));
    counts[type] = (counts[type] || 0) + 1;
  }
  return counts;
}

function renderBadges(counts) {
  const entries = Object.entries(counts);
  if (entries.length === 0) return '<span class="badge muted">0 entidades</span>';
  return entries
    .map(([k, v]) => `<span class="badge">${escapeHtml(k)}: ${v}</span>`)
    .join(' ');
}

function buildHtmlReport(cases, meta) {
  const cards = cases.map((c) => {
    const imageBlock = c.sideBySideDataUri
      ? `
        <div class="compare-img-wrap">
          <img src="${c.sideBySideDataUri}" alt="${escapeHtml(c.title)}" />
        </div>
        ${c.metaNote ? `<p class="meta-note">${escapeHtml(c.metaNote)}</p>` : ''}
      `
      : '';

    const textGrid = `
      <div class="grid-3">
        <div class="pane pane-orig">
          <div class="pane-head">Original (cliente)</div>
          <pre>${escapeHtml(c.originalDisplay)}</pre>
        </div>
        <div class="pane pane-sent">
          <div class="pane-head">Exacto enviado al LLM</div>
          <pre>${highlightPlaceholders(c.sentDisplay)}</pre>
        </div>
        <div class="pane pane-resp">
          <div class="pane-head">Respuesta re-identificada</div>
          <pre>${escapeHtml(c.responseDisplay)}</pre>
        </div>
      </div>
    `;

    return `
      <section class="card">
        <div class="card-head">
          <div>
            <h2>${escapeHtml(c.title)}</h2>
            <p class="subtitle">${escapeHtml(c.subtitle)}</p>
          </div>
          <div class="badges">${renderBadges(c.counts)}</div>
        </div>
        ${imageBlock}
        ${textGrid}
      </section>
    `;
  }).join('\n');

  return `<!doctype html>
<html lang="es">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>LokyProxy — Prueba Visual (Original vs Enviado al LLM)</title>
  <style>
    * { box-sizing: border-box; }
    body {
      margin: 0;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      background: #0b1120;
      color: #e2e8f0;
      line-height: 1.45;
    }
    .wrap { max-width: 1320px; margin: 0 auto; padding: 32px 24px 64px; }
    header {
      display: flex; flex-wrap: wrap; justify-content: space-between; align-items: flex-end;
      gap: 16px; border-bottom: 1px solid #1e293b; padding-bottom: 20px; margin-bottom: 28px;
    }
    h1 { margin: 0 0 6px; font-size: 28px; color: #f8fafc; }
    .lead { margin: 0; color: #94a3b8; font-size: 14px; }
    .btn {
      background: #2563eb; color: #fff; border: 0; padding: 10px 16px; border-radius: 8px;
      font-weight: 600; cursor: pointer; font-size: 13px;
    }
    .btn:hover { background: #1d4ed8; }
    .card {
      background: #0f172a; border: 1px solid #1e293b; border-radius: 14px;
      padding: 20px; margin-bottom: 24px; break-inside: avoid;
    }
    .card-head {
      display: flex; flex-wrap: wrap; justify-content: space-between; align-items: flex-start;
      gap: 12px; margin-bottom: 14px;
    }
    h2 { margin: 0 0 4px; font-size: 18px; color: #f8fafc; }
    .subtitle { margin: 0; color: #94a3b8; font-size: 13px; }
    .badges { display: flex; flex-wrap: wrap; gap: 6px; }
    .badge {
      background: #064e3b; color: #a7f3d0; border: 1px solid #047857;
      padding: 3px 8px; border-radius: 999px; font-size: 11px; font-weight: 600;
    }
    .badge.muted { background: #1e293b; color: #94a3b8; border-color: #334155; }
    .compare-img-wrap {
      border: 1px solid #334155; border-radius: 10px; overflow: hidden; margin-bottom: 14px;
    }
    .compare-img-wrap img { display: block; width: 100%; height: auto; }
    .meta-note { margin: -6px 0 14px; font-size: 12px; color: #86efac; }
    .grid-3 { display: grid; grid-template-columns: repeat(3, 1fr); gap: 12px; }
    @media (max-width: 960px) { .grid-3 { grid-template-columns: 1fr; } }
    .pane { border-radius: 10px; border: 1px solid #1e293b; overflow: hidden; background: #020617; }
    .pane-head {
      padding: 7px 12px; font-size: 11px; font-weight: 700; text-transform: uppercase;
      letter-spacing: 0.04em;
    }
    .pane-orig .pane-head { background: #450a0a; color: #fecaca; }
    .pane-sent .pane-head { background: #064e3b; color: #a7f3d0; }
    .pane-resp .pane-head { background: #172554; color: #bfdbfe; }
    pre {
      margin: 0; padding: 12px; font-size: 12px; white-space: pre-wrap; word-break: break-word;
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace; color: #e2e8f0;
    }
    mark.ph {
      background: #065f46; color: #ecfdf5; border-radius: 4px; padding: 1px 4px; font-weight: 700;
    }
    footer { margin-top: 32px; color: #64748b; font-size: 12px; text-align: center; }
    @media print {
      body { background: #fff; color: #0f172a; }
      .btn { display: none; }
      .card { background: #fff; border-color: #cbd5e1; }
      .pane { background: #f8fafc; border-color: #cbd5e1; }
      pre { color: #0f172a; }
    }
  </style>
</head>
<body>
  <div class="wrap">
    <header>
      <div>
        <h1>LokyProxy — Prueba Visual de Anonimización</h1>
        <p class="lead">
          Datos 100% sintéticos procesados por el pipeline real de LokyProxy ·
          Motor adjuntos: <strong>${escapeHtml(meta.engine)}</strong> ·
          NER: <strong>${escapeHtml(meta.nerStatus)}</strong> ·
          Generado: ${escapeHtml(meta.generatedAt)}
        </p>
      </div>
      <button class="btn" onclick="window.print()">Guardar como PDF</button>
    </header>
    ${cards}
    <footer>
      Capturas obtenidas interceptando en memoria el payload exacto saliente hacia el proveedor LLM (sin enviar datos reales a terceros).
    </footer>
  </div>
</body>
</html>`;
}

async function main() {
  await fs.mkdir(OUT_DIR, { recursive: true });

  const baseConfig = loadConfig({
    ...process.env,
    NODE_ENV: 'production',
    PROXY_AUTH_TOKEN: 'demo-local-token',
    UPSTREAM_API_URL: 'https://mock-upstream.local/v1',
    UPSTREAM_API_KEY: 'mock-key',
    REDIS_URL: '',
    NER_ENABLED: process.env.DEMO_NER_ENABLED || 'true',
    NER_WARMUP: 'false',
    NER_FAIL_OPEN: 'false',
    ATTACHMENTS_MODE: 'anonymize',
    ATTACHMENT_IMAGE_MODE: 'visual_redact',
    ATTACHMENT_PDF_MODE: 'extract_text',
  });

  let lastOutbound = null;
  const mockFetch = async (url, init) => {
    if (!String(url).startsWith('https://mock-upstream.local/')) {
      return globalThis.fetch(url, init);
    }
    const parsed = JSON.parse(init?.body || '{}');
    lastOutbound = parsed;
    const lastUser = [...(parsed.messages || [])].reverse().find((m) => m.role === 'user');
    const echo = extractTextFromContent(lastUser?.content);
    return new Response(
      JSON.stringify({
        id: 'demo-chat',
        object: 'chat.completion',
        created: Math.floor(Date.now() / 1000),
        model: parsed.model || 'demo-model',
        choices: [{ index: 0, message: { role: 'assistant', content: echo }, finish_reason: 'stop' }],
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    );
  };

  const app = buildServer(baseConfig, { logger: false, fetchImpl: mockFetch });
  await app.ready();

  const callProxy = async (sessionId, messages, headers = {}) => {
    lastOutbound = null;
    const res = await app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      headers: {
        authorization: 'Bearer demo-local-token',
        'content-type': 'application/json',
        'x-session-id': sessionId,
        ...headers,
      },
      payload: { model: 'gpt-4o-mini', stream: false, messages },
    });
    if (res.statusCode !== 200) {
      throw new Error(`Demo case ${sessionId} failed (${res.statusCode}): ${res.body.slice(0, 200)}`);
    }
    const json = res.json();
    return {
      outbound: lastOutbound,
      responseText: json.choices?.[0]?.message?.content || '',
    };
  };

  const cases = [];

  try {
    // Case 1: Free text with all Layer 1 + Layer 2 entities
    const textPrompt = [
      'Resume el expediente de María García López del Despacho Martínez Asociados.',
      'DNI: 12345678Z | NIE: X1234567L | CIF: B12345674',
      'IBAN: ES91 2100 0418 4502 0005 1332 | Tarjeta: 4539 1488 0343 6467 | NSS: 28 12345678 40',
      'Domicilio: Calle de Alcalá 45, 3º B, 28014 Madrid',
      'Contacto: +34 612 345 678 | maria.garcia@ejemplo-sintetico.es',
    ].join('\n');

    const textRes = await callProxy('demo-text', [{ role: 'user', content: textPrompt }]);
    const sentText = extractTextFromContent(textRes.outbound.messages[0].content);
    cases.push({
      title: '1. Texto libre (Capa 1 + Capa 2 ONNX NER)',
      subtitle: 'Todas las entidades españolas se pseudonimizan antes de salir y se re-identifican al volver.',
      originalDisplay: textPrompt,
      sentDisplay: sentText,
      responseDisplay: textRes.responseText,
      counts: countPlaceholders(sentText),
    });

    // Case 2: Digital PDF (extract_text)
    const pdfBuf = await fs.readFile(path.join(FIXTURES_DIR, 'contrato_digital.pdf'));
    const pdfUri = `data:application/pdf;base64,${pdfBuf.toString('base64')}`;
    const pdfRes = await callProxy('demo-pdf-digital', [{
      role: 'user',
      content: [
        { type: 'text', text: 'Resume las cláusulas de este contrato.' },
        { type: 'file', file: { filename: 'contrato_maria_real.pdf', file_data: pdfUri } },
      ],
    }]);
    const pdfSent = extractTextFromContent(pdfRes.outbound.messages[0].content);
    cases.push({
      title: '2. PDF digital (extract_text + nombre neutralizado)',
      subtitle: 'El archivo contrato_maria_real.pdf nunca sale como binario ni conserva su nombre original.',
      originalDisplay: 'Archivo: contrato_maria_real.pdf\n\nTexto: Contrato de servicios con María García López, DNI 12345678Z, Soluciones Iberia S.L., CIF B12345674, Calle de Alcalá 45, 3º B, 28014 Madrid, IBAN ES91 2100 0418 4502 0005 1332...',
      sentDisplay: pdfSent,
      responseDisplay: pdfRes.responseText,
      counts: countPlaceholders(pdfSent),
    });

    // Case 3: Image PNG with visual redaction + EXIF strip
    const imgFile = 'factura_barcode_firma.png';
    const imgBuf = await fs.readFile(path.join(FIXTURES_DIR, imgFile));
    const imgUri = `data:image/png;base64,${imgBuf.toString('base64')}`;
    const imgRes = await callProxy('demo-image-visual', [{
      role: 'user',
      content: [
        { type: 'text', text: 'Resume el importe total de esta factura.' },
        { type: 'image_url', image_url: { url: imgUri } },
      ],
    }]);
    const imgSentText = extractTextFromContent(imgRes.outbound.messages[0].content);
    const imgSentUris = extractImageDataUris(imgRes.outbound.messages[0].content);
    let sideBySideDataUri = null;
    let metaNote = '';
    if (imgSentUris[0]) {
      const redactedBuf = dataUriToBuffer(imgSentUris[0]);
      const postMeta = await sharp(redactedBuf).metadata();
      const sbsBuf = await buildSideBySidePng(
        imgBuf,
        redactedBuf,
        'LokyProxy — Redacción visual en imagen (Original vs Enviado al LLM)',
      );
      await fs.writeFile(path.join(OUT_DIR, 'compare_factura_imagen.png'), sbsBuf);
      sideBySideDataUri = `data:image/png;base64,${sbsBuf.toString('base64')}`;
      metaNote = `EXIF tras procesar: ${postMeta.exif ? 'presente' : 'ELIMINADO'} · Tamaño imagen redactada: ${(redactedBuf.length / 1024).toFixed(1)} KB`;
    }
    cases.push({
      title: '3. Imagen PNG (redacción visual + limpieza de metadatos)',
      subtitle: 'Las entidades se tapan con recuadros negros opacos y se eliminan EXIF/GPS/XMP antes de enviar al LLM.',
      originalDisplay: `Archivo: ${imgFile} (${(imgBuf.length / 1024).toFixed(1)} KB)\nPrompt: Resume el importe total de esta factura.`,
      sentDisplay: imgSentText,
      responseDisplay: imgRes.responseText,
      counts: countPlaceholders(imgSentText),
      sideBySideDataUri,
      metaNote,
    });

    // Case 4: XLSX spreadsheet
    const xlsxBuf = await fs.readFile(path.join(FIXTURES_DIR, 'clientes.xlsx'));
    const xlsxUri = `data:application/vnd.openxmlformats-officedocument.spreadsheetml.sheet;base64,${xlsxBuf.toString('base64')}`;
    const xlsxRes = await callProxy('demo-xlsx', [{
      role: 'user',
      content: [
        { type: 'text', text: 'Suma la columna Importe_EUR.' },
        { type: 'file', file: { filename: 'clientes_confidencial.xlsx', file_data: xlsxUri } },
      ],
    }]);
    const xlsxSent = extractTextFromContent(xlsxRes.outbound.messages[0].content);
    cases.push({
      title: '4. Hoja de cálculo XLSX (clientes_confidencial.xlsx)',
      subtitle: 'Se procesa en RAM con exceljs, se anonimizan las celdas con PII y se conservan los importes numéricos.',
      originalDisplay: 'Archivo: clientes_confidencial.xlsx\nFilas con María García López (12345678Z, 1210 EUR) y Carlos Fernández Ruiz (X1234567L, 450 EUR).',
      sentDisplay: xlsxSent,
      responseDisplay: xlsxRes.responseText,
      counts: countPlaceholders(xlsxSent),
    });

    // Case 5: DOCX document
    const docxBuf = await fs.readFile(path.join(FIXTURES_DIR, 'documento_cliente.docx'));
    const docxUri = `data:application/vnd.openxmlformats-officedocument.wordprocessingml.document;base64,${docxBuf.toString('base64')}`;
    const docxRes = await callProxy('demo-docx', [{
      role: 'user',
      content: [
        { type: 'text', text: 'Resume el importe del informe.' },
        { type: 'file', file: { filename: 'informe_cliente.docx', file_data: docxUri } },
      ],
    }]);
    const docxSent = extractTextFromContent(docxRes.outbound.messages[0].content);
    cases.push({
      title: '5. Documento Word DOCX (informe_cliente.docx)',
      subtitle: 'Extraído en memoria con mammoth y pseudonimizado antes de enviarse al proveedor.',
      originalDisplay: 'Archivo: informe_cliente.docx\nTitular: María García López (DNI 12345678Z), Soluciones Iberia S.L., CIF B12345674, IBAN ES91 2100 0418 4502 0005 1332, 850 EUR.',
      sentDisplay: docxSent,
      responseDisplay: docxRes.responseText,
      counts: countPlaceholders(docxSent),
    });

    // Case 6: PDF visual_images (side-by-side original page vs visually redacted page sent to LLM)
    const pdfVisualRes = await callProxy(
      'demo-pdf-visual',
      [{
        role: 'user',
        content: [
          { type: 'text', text: 'Resume el importe total y los datos clave de este contrato.' },
          { type: 'file', file: { filename: 'contrato_maria_real.pdf', file_data: pdfUri } },
        ],
      }],
      { 'x-loky-pdf-mode': 'visual_images' },
    );
    const pdfVisualSentText = extractTextFromContent(pdfVisualRes.outbound.messages[0].content);
    const pdfVisualSentUris = extractImageDataUris(pdfVisualRes.outbound.messages[0].content);
    let pdfSideBySideDataUri = null;
    let pdfMetaNote = '';
    if (pdfVisualSentUris[0]) {
      const origPages = await renderPdfToPngBuffers(pdfBuf, { maxPages: 1 });
      const origPageBuf = origPages[0];
      const redactedPageBuf = dataUriToBuffer(pdfVisualSentUris[0]);
      if (origPageBuf) {
        const sbsPdfBuf = await buildSideBySidePng(
          origPageBuf,
          redactedPageBuf,
          'LokyProxy — PDF visual_images (Original vs Enviado al LLM)',
        );
        await fs.writeFile(path.join(OUT_DIR, 'compare_contrato_pdf_visual.png'), sbsPdfBuf);
        pdfSideBySideDataUri = `data:image/png;base64,${sbsPdfBuf.toString('base64')}`;
        pdfMetaNote = `Páginas enviadas como imagen redactada: ${pdfVisualSentUris.length} · Tamaño página redactada: ${(redactedPageBuf.length / 1024).toFixed(1)} KB`;
      }
    }
    cases.push({
      title: '6. PDF vectorizado en modo visual_images (X-Loky-Pdf-Mode: visual_images)',
      subtitle: 'Alternativa al modo texto: cada página se renderiza y se tapan las entidades con recuadros negros antes de enviarla a un LLM de visión.',
      originalDisplay: 'Archivo: contrato_maria_real.pdf (modo visual_images)\nPrompt: Resume el importe total y los datos clave de este contrato.',
      sentDisplay: pdfVisualSentText,
      responseDisplay: pdfVisualRes.responseText,
      counts: countPlaceholders(pdfVisualSentText),
      sideBySideDataUri: pdfSideBySideDataUri,
      metaNote: pdfMetaNote,
    });

    const healthRes = await app.inject({ method: 'GET', url: '/health' });
    const health = healthRes.json();

    const html = buildHtmlReport(cases, {
      engine: health.attachments?.engine || 'local',
      nerStatus: health.ner?.enabled ? health.ner.model : 'disabled',
      generatedAt: new Date().toISOString().replace('T', ' ').slice(0, 19) + ' UTC',
    });

    const reportPath = path.join(OUT_DIR, 'index.html');
    await fs.writeFile(reportPath, html, 'utf8');

    console.log(`\n✅ Demo visual generada en: ${OUT_DIR}`);
    console.log(`   - Informe HTML autocontenido: ${reportPath}`);
    if (sideBySideDataUri) {
      console.log(`   - Imagen comparativa PNG:     ${path.join(OUT_DIR, 'compare_factura_imagen.png')}`);
    }
    if (pdfSideBySideDataUri) {
      console.log(`   - PDF visual comparativa PNG: ${path.join(OUT_DIR, 'compare_contrato_pdf_visual.png')}`);
    }
    console.log('\nAbre demo-output/index.html en tu navegador para ver/exportar a PDF.\n');
  } finally {
    await app.close();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
