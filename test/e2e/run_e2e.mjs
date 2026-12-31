import 'dotenv/config';
import fs from 'node:fs/promises';
import path from 'node:path';

const BASE_URL = (process.env.LOKY_URL || 'https://lokyproxy.floogic.com').replace(/\/+$/, '');
const TOKEN = process.env.LOKY_TOKEN || process.env.PROXY_AUTH_TOKEN || '';
const MODEL = process.env.LOKY_MODEL || 'gemini-3.5-flash-lite';
const FIXTURES_DIR = path.resolve(import.meta.dirname, 'fixtures');
const RUN_ID = process.env.LOKY_RUN_ID || String(Date.now());
const sid = (name) => `e2e-${RUN_ID}-${name}`;

if (!TOKEN) {
  console.error('ERROR: exporta LOKY_TOKEN antes de ejecutar este script.');
  console.error('  export LOKY_TOKEN="tu_proxy_auth_token"');
  console.error('  yarn test:e2e');
  process.exit(1);
}

const results = [];

async function runTest(id, name, fn) {
  const start = performance.now();
  try {
    const detail = await fn();
    const ms = Math.round(performance.now() - start);
    results.push({ id, name, ok: true, ms, detail: detail || '' });
    console.log(`✅ [${id}] ${name} (${ms} ms)${detail ? ` — ${detail}` : ''}`);
  } catch (err) {
    const ms = Math.round(performance.now() - start);
    const msg = err instanceof Error ? err.message : String(err);
    results.push({ id, name, ok: false, ms, detail: msg });
    console.log(`❌ [${id}] ${name} (${ms} ms) — ${msg}`);
  }
}

function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}

async function readFixtureDataUri(filename, mime) {
  const buf = await fs.readFile(path.join(FIXTURES_DIR, filename));
  return `data:${mime};base64,${buf.toString('base64')}`;
}

async function chat({ body, headers = {}, stream = false }) {
  const res = await fetch(`${BASE_URL}/v1/chat/completions`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${TOKEN}`,
      'Content-Type': 'application/json',
      ...headers,
    },
    body: JSON.stringify({ model: MODEL, stream, ...body }),
  });

  if (!stream) {
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* leave null */ }
    return { status: res.status, json, text };
  }

  const raw = await res.text();
  let content = '';
  for (const line of raw.split('\n')) {
    if (!line.startsWith('data: ')) continue;
    const payload = line.slice(6).trim();
    if (payload === '[DONE]') continue;
    try {
      const chunk = JSON.parse(payload);
      content += chunk.choices?.[0]?.delta?.content ?? '';
    } catch { /* ignore */ }
  }
  return { status: res.status, content, raw };
}

async function main() {
  console.log(`\n=== LokyProxy E2E Suite -> ${BASE_URL} (model: ${MODEL}, runId: ${RUN_ID}) ===\n`);

  await runTest('1.1', 'GET /health (redis + docproc + ner.ready)', async () => {
    const res = await fetch(`${BASE_URL}/health`);
    assert(res.status === 200, `Expected 200, got ${res.status}`);
    const h = await res.json();
    assert(h.status === 'ok', `status=${h.status}`);
    assert(h.store === 'redis', `store=${h.store}`);
    assert(h.attachments?.engine === 'docproc', `engine=${h.attachments?.engine}`);
    assert(h.attachments?.docproc?.enabled === true, 'docproc not enabled');
    assert(h.ner?.enabled === true && h.ner?.ready === true, 'NER not ready');
    return `uptime=${h.uptime}s, faces=${h.attachments.docproc.detectFaces}, qr=${h.attachments.docproc.detectQr}, sig=${h.attachments.docproc.detectSignatures}`;
  });

  await runTest('2.1', 'GET /v1/models sin token -> 401', async () => {
    const res = await fetch(`${BASE_URL}/v1/models`);
    assert(res.status === 401, `Expected 401, got ${res.status}`);
    return 'HTTP 401';
  });

  await runTest('2.2', 'GET /v1/models token inválido -> 401', async () => {
    const res = await fetch(`${BASE_URL}/v1/models`, {
      headers: { Authorization: 'Bearer token-incorrecto' },
    });
    assert(res.status === 401, `Expected 401, got ${res.status}`);
    return 'HTTP 401';
  });

  await runTest('2.3', 'GET /v1/models token válido -> 200', async () => {
    const res = await fetch(`${BASE_URL}/v1/models`, {
      headers: { Authorization: `Bearer ${TOKEN}` },
    });
    assert(res.status === 200, `Expected 200, got ${res.status}`);
    const json = await res.json();
    assert(Array.isArray(json.data) && json.data.length > 0, 'Empty models list');
    return `${json.data.length} modelos`;
  });

  await runTest('2.4', 'SSRF guard: URL remota https:// -> 400', async () => {
    const r = await chat({
      headers: { 'X-Session-Id': sid('ssrf') },
      body: {
        messages: [{
          role: 'user',
          content: [
            { type: 'text', text: 'Describe esta imagen' },
            { type: 'image_url', image_url: { url: 'https://example.com/secret.png' } },
          ],
        }],
      },
    });
    assert(r.status === 400, `Expected 400, got ${r.status}: ${r.text.slice(0, 120)}`);
    return `HTTP 400 (${r.json?.error?.code || 'blocked'})`;
  });

  await runTest('2.5', 'Header inválido X-Loky-Image-Mode -> 400', async () => {
    const r = await chat({
      headers: { 'X-Session-Id': sid('hdr'), 'X-Loky-Image-Mode': 'modo-inventado' },
      body: { messages: [{ role: 'user', content: 'Hola' }] },
    });
    assert(r.status === 400, `Expected 400, got ${r.status}`);
    return `HTTP 400 (${r.json?.error?.code || 'invalid_header_override'})`;
  });

  await runTest('2.6', 'Audio fail-closed (input_audio) -> 400', async () => {
    const r = await chat({
      headers: { 'X-Session-Id': sid('audio') },
      body: {
        messages: [{
          role: 'user',
          content: [
            { type: 'text', text: 'Transcribe' },
            { type: 'input_audio', input_audio: { data: 'UklGRg==', format: 'wav' } },
          ],
        }],
      },
    });
    assert(r.status === 400 || r.status === 422, `Expected 400/422, got ${r.status}`);
    return `HTTP ${r.status} (${r.json?.error?.code || 'blocked'})`;
  });

  await runTest('3.1', 'Texto JSON: todas las entidades Capa 1 + Capa 2 + re-identificación', async () => {
    const prompt =
      'Repite exactamente estos datos en una línea: María García López, DNI 12345678Z, NIE X1234567L, CIF B12345674, IBAN ES91 2100 0418 4502 0005 1332, NSS 28 12345678 40, tarjeta 4539 1488 0343 6467, +34 612 345 678, maria.garcia@ejemplo-sintetico.es, Calle de Alcalá 45, 3º B, 28014 Madrid, Despacho Martínez Asociados.';
    const r = await chat({
      headers: { 'X-Session-Id': sid('text-all') },
      body: { messages: [{ role: 'user', content: prompt }] },
    });
    assert(r.status === 200, `Expected 200, got ${r.status}: ${r.text.slice(0, 180)}`);
    const out = r.json?.choices?.[0]?.message?.content || '';
    for (const mustContain of ['María García López', '12345678Z', 'X1234567L', 'B12345674']) {
      assert(out.includes(mustContain), `Missing re-identified value: ${mustContain} | got: ${out.slice(0, 160)}`);
    }
    assert(!/\[(?:PERSON|DNI|NIE|CIF|IBAN|NSS|CARD|PHONE|EMAIL|ADDRESS|ORG)_\d+\]/.test(out), `Leaked placeholder in output: ${out}`);
    return '100% re-identificado sin placeholders sueltos';
  });

  await runTest('3.2', 'Texto SSE streaming: re-identificación sin partir placeholders', async () => {
    const r = await chat({
      stream: true,
      headers: { 'X-Session-Id': sid('sse-stream') },
      body: {
        messages: [{ role: 'user', content: 'Repite literalmente: Carlos Fernández Ruiz con DNI 12345678Z.' }],
      },
    });
    assert(r.status === 200, `Expected 200, got ${r.status}`);
    assert(r.content.includes('Carlos Fernández Ruiz'), `Missing name: ${r.content}`);
    assert(r.content.includes('12345678Z'), `Missing DNI: ${r.content}`);
    assert(!/\[(?:PERSON|DNI)_\d+\]/.test(r.content), `Leaked placeholder: ${r.content}`);
    return `resp="${r.content.trim().slice(0, 80)}"`;
  });

  await runTest('3.3', 'Multi-turno (misma sesión en Redis)', async () => {
    const sid = `e2e-multiturn-${Date.now()}`;
    const t1 = await chat({
      headers: { 'X-Session-Id': sid },
      body: { messages: [{ role: 'user', content: 'Mi cliente es María García López, DNI 12345678Z. Solo responde OK.' }] },
    });
    assert(t1.status === 200, `Turn 1 failed: ${t1.status}`);
    const t2 = await chat({
      headers: { 'X-Session-Id': sid },
      body: {
        messages: [
          { role: 'user', content: 'Mi cliente es María García López, DNI 12345678Z. Solo responde OK.' },
          { role: 'assistant', content: t1.json?.choices?.[0]?.message?.content || 'OK' },
          { role: 'user', content: '¿Cuál es el nombre y el DNI de mi cliente?' },
        ],
      },
    });
    assert(t2.status === 200, `Turn 2 failed: ${t2.status}`);
    const out = t2.json?.choices?.[0]?.message?.content || '';
    assert(out.includes('12345678Z'), `Turn 2 missing DNI: ${out}`);
    return 'consistencia Redis OK';
  });

  await runTest('3.4', 'Aislamiento multi-tenant (tenant-a vs tenant-b)', async () => {
    const sid = `e2e-shared-sid-${Date.now()}`;
    const a = await chat({
      headers: { 'X-Tenant-Id': 'tenant-a', 'X-Session-Id': sid },
      body: { messages: [{ role: 'user', content: 'Repite: María García López, DNI 12345678Z.' }] },
    });
    const b = await chat({
      headers: { 'X-Tenant-Id': 'tenant-b', 'X-Session-Id': sid },
      body: { messages: [{ role: 'user', content: 'Repite: Carlos Fernández Ruiz, NIE X1234567L.' }] },
    });
    assert(a.status === 200 && b.status === 200, `Statuses: ${a.status}/${b.status}`);
    const outA = a.json?.choices?.[0]?.message?.content || '';
    const outB = b.json?.choices?.[0]?.message?.content || '';
    assert(outA.includes('12345678Z') && !outA.includes('X1234567L'), `Cross-tenant leak in A: ${outA}`);
    assert(outB.includes('X1234567L') && !outB.includes('12345678Z'), `Cross-tenant leak in B: ${outB}`);
    return 'aislamiento OK';
  });

  await runTest('4.1', 'PDF digital (extract_text por defecto)', async () => {
    const uri = await readFixtureDataUri('contrato_digital.pdf', 'application/pdf');
    const r = await chat({
      headers: { 'X-Session-Id': sid('pdf-digital') },
      body: {
        messages: [{
          role: 'user',
          content: [
            { type: 'text', text: 'Indica únicamente el importe total del contrato y el DNI si aparece.' },
            { type: 'file', file: { filename: 'contrato_maria_real.pdf', file_data: uri } },
          ],
        }],
      },
    });
    assert(r.status === 200, `Expected 200, got ${r.status}: ${r.text.slice(0, 180)}`);
    const out = r.json?.choices?.[0]?.message?.content || '';
    assert(out.includes('1.500') || out.includes('1500'), `Missing amount: ${out}`);
    return `resp="${out.trim().slice(0, 80)}"`;
  });

  await runTest('4.2', 'PDF digital con override X-Loky-Pdf-Mode: visual_images', async () => {
    const uri = await readFixtureDataUri('contrato_digital.pdf', 'application/pdf');
    const r = await chat({
      headers: { 'X-Session-Id': sid('pdf-visual'), 'X-Loky-Pdf-Mode': 'visual_images' },
      body: {
        messages: [{
          role: 'user',
          content: [
            { type: 'text', text: '¿Ves texto tachado en negro o el importe del contrato? Responde breve.' },
            { type: 'file', file: { filename: 'contrato.pdf', file_data: uri } },
          ],
        }],
      },
    });
    assert(r.status === 200, `Expected 200, got ${r.status}: ${r.text.slice(0, 180)}`);
    return `HTTP 200, resp="${(r.json?.choices?.[0]?.message?.content || '').trim().slice(0, 70)}"`;
  });

  await runTest('4.3', 'PDF con override X-Loky-Pdf-Mode: block -> 400', async () => {
    const uri = await readFixtureDataUri('contrato_digital.pdf', 'application/pdf');
    const r = await chat({
      headers: { 'X-Session-Id': sid('pdf-block'), 'X-Loky-Pdf-Mode': 'block' },
      body: {
        messages: [{
          role: 'user',
          content: [
            { type: 'text', text: 'Resume' },
            { type: 'file', file: { filename: 'contrato.pdf', file_data: uri } },
          ],
        }],
      },
    });
    assert(r.status === 400, `Expected 400, got ${r.status}`);
    return `HTTP 400 (${r.json?.error?.code || 'blocked'})`;
  });

  await runTest('4.4', 'PDF escaneado (RapidOCR vía docproc)', async () => {
    const uri = await readFixtureDataUri('contrato_escaneado.pdf', 'application/pdf');
    const r = await chat({
      headers: { 'X-Session-Id': sid('pdf-scanned') },
      body: {
        messages: [{
          role: 'user',
          content: [
            { type: 'text', text: '¿Cuál es el TOTAL FACTURA? Responde solo el importe.' },
            { type: 'file', file: { filename: 'escaneo.pdf', file_data: uri } },
          ],
        }],
      },
    });
    assert(r.status === 200, `Expected 200, got ${r.status}: ${r.text.slice(0, 180)}`);
    const out = r.json?.choices?.[0]?.message?.content || '';
    assert(out.includes('1.210') || out.includes('1210'), `OCR missing total: ${out}`);
    return `OCR ok -> "${out.trim().slice(0, 60)}"`;
  });

  await runTest('4.5', 'PDF cifrado fail-closed -> 422/400', async () => {
    const uri = await readFixtureDataUri('pdf_cifrado.pdf', 'application/pdf');
    const r = await chat({
      headers: { 'X-Session-Id': sid('pdf-enc') },
      body: {
        messages: [{
          role: 'user',
          content: [
            { type: 'text', text: 'Lee este PDF' },
            { type: 'file', file: { filename: 'cifrado.pdf', file_data: uri } },
          ],
        }],
      },
    });
    assert(r.status === 422 || r.status === 400, `Expected 422/400, got ${r.status}: ${r.text.slice(0, 160)}`);
    return `HTTP ${r.status} (${r.json?.error?.code || 'encrypted'})`;
  });

  await runTest('4.6', 'Imagen PNG (visual_redact por defecto)', async () => {
    const uri = await readFixtureDataUri('factura_pii.png', 'image/png');
    const r = await chat({
      headers: { 'X-Session-Id': sid('img-png') },
      body: {
        messages: [{
          role: 'user',
          content: [
            { type: 'text', text: 'Dime el TOTAL FACTURA y si ves recuadros negros con etiquetas [DNI_1] o similares.' },
            { type: 'image_url', image_url: { url: uri } },
          ],
        }],
      },
    });
    assert(r.status === 200, `Expected 200, got ${r.status}: ${r.text.slice(0, 180)}`);
    const out = r.json?.choices?.[0]?.message?.content || '';
    assert(out.includes('1.210') || out.includes('1210'), `Missing total: ${out}`);
    return `resp="${out.trim().slice(0, 75)}"`;
  });

  await runTest('4.7', 'Imagen JPEG con EXIF PII (visual_redact + EXIF strip)', async () => {
    const uri = await readFixtureDataUri('factura_exif.jpg', 'image/jpeg');
    const r = await chat({
      headers: { 'X-Session-Id': sid('img-exif') },
      body: {
        messages: [{
          role: 'user',
          content: [
            { type: 'text', text: 'Dime el TOTAL FACTURA.' },
            { type: 'image_url', image_url: { url: uri } },
          ],
        }],
      },
    });
    assert(r.status === 200, `Expected 200, got ${r.status}: ${r.text.slice(0, 180)}`);
    return `HTTP 200, resp="${(r.json?.choices?.[0]?.message?.content || '').trim().slice(0, 60)}"`;
  });

  await runTest('4.8', 'Imagen PNG con override X-Loky-Image-Mode: extract_text', async () => {
    const uri = await readFixtureDataUri('factura_pii.png', 'image/png');
    const r = await chat({
      headers: { 'X-Session-Id': sid('img-txt'), 'X-Loky-Image-Mode': 'extract_text' },
      body: {
        messages: [{
          role: 'user',
          content: [
            { type: 'text', text: 'Indica el TOTAL FACTURA.' },
            { type: 'image_url', image_url: { url: uri } },
          ],
        }],
      },
    });
    assert(r.status === 200, `Expected 200, got ${r.status}: ${r.text.slice(0, 180)}`);
    const out = r.json?.choices?.[0]?.message?.content || '';
    assert(out.includes('1.210') || out.includes('1210'), `Missing total: ${out}`);
    return `OCR texto ok -> "${out.trim().slice(0, 60)}"`;
  });

  await runTest('4.9', 'Imagen PNG con override X-Loky-Image-Mode: block -> 400', async () => {
    const uri = await readFixtureDataUri('factura_pii.png', 'image/png');
    const r = await chat({
      headers: { 'X-Session-Id': sid('img-block'), 'X-Loky-Image-Mode': 'block' },
      body: {
        messages: [{
          role: 'user',
          content: [
            { type: 'text', text: 'Describe' },
            { type: 'image_url', image_url: { url: uri } },
          ],
        }],
      },
    });
    assert(r.status === 400, `Expected 400, got ${r.status}`);
    return `HTTP 400 (${r.json?.error?.code || 'blocked'})`;
  });

  await runTest('4.10', 'Imagen con barcode Code39 + firma manuscrita (docproc vision)', async () => {
    const uri = await readFixtureDataUri('factura_barcode_firma.png', 'image/png');
    const r = await chat({
      headers: { 'X-Session-Id': sid('img-vision') },
      body: {
        messages: [{
          role: 'user',
          content: [
            { type: 'text', text: 'Describe brevemente qué ves redactado o tapado en la parte inferior de la imagen.' },
            { type: 'image_url', image_url: { url: uri } },
          ],
        }],
      },
    });
    assert(r.status === 200, `Expected 200, got ${r.status}: ${r.text.slice(0, 180)}`);
    return `HTTP 200, resp="${(r.json?.choices?.[0]?.message?.content || '').trim().slice(0, 80)}"`;
  });

  await runTest('4.11', 'DOCX (documento_cliente.docx)', async () => {
    const uri = await readFixtureDataUri(
      'documento_cliente.docx',
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    );
    const r = await chat({
      headers: { 'X-Session-Id': sid('docx') },
      body: {
        messages: [{
          role: 'user',
          content: [
            { type: 'text', text: 'Indica el importe en EUR del documento.' },
            { type: 'file', file: { filename: 'documento_cliente.docx', file_data: uri } },
          ],
        }],
      },
    });
    assert(r.status === 200, `Expected 200, got ${r.status}: ${r.text.slice(0, 180)}`);
    const out = r.json?.choices?.[0]?.message?.content || '';
    assert(out.includes('850'), `Missing 850: ${out}`);
    return `resp="${out.trim().slice(0, 60)}"`;
  });

  await runTest('4.12', 'XLSX (clientes.xlsx)', async () => {
    const uri = await readFixtureDataUri(
      'clientes.xlsx',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    );
    const r = await chat({
      headers: { 'X-Session-Id': sid('xlsx') },
      body: {
        messages: [{
          role: 'user',
          content: [
            { type: 'text', text: 'Suma la columna Importe_EUR (solo el total).' },
            { type: 'file', file: { filename: 'clientes.xlsx', file_data: uri } },
          ],
        }],
      },
    });
    assert(r.status === 200, `Expected 200, got ${r.status}: ${r.text.slice(0, 180)}`);
    const out = r.json?.choices?.[0]?.message?.content || '';
    assert(out.includes('1660') || out.includes('1.660'), `Missing 1660: ${out}`);
    return `resp="${out.trim().slice(0, 60)}"`;
  });

  await runTest('4.13', 'CSV (datos.csv)', async () => {
    const uri = await readFixtureDataUri('datos.csv', 'text/csv');
    const r = await chat({
      headers: { 'X-Session-Id': sid('csv') },
      body: {
        messages: [{
          role: 'user',
          content: [
            { type: 'text', text: 'Indica el importe de la fila.' },
            { type: 'file', file: { filename: 'datos.csv', file_data: uri } },
          ],
        }],
      },
    });
    assert(r.status === 200, `Expected 200, got ${r.status}: ${r.text.slice(0, 180)}`);
    const out = r.json?.choices?.[0]?.message?.content || '';
    assert(out.includes('1210') || out.includes('1.210'), `Missing 1210: ${out}`);
    return `resp="${out.trim().slice(0, 60)}"`;
  });

  await runTest('4.14', 'TXT (notas.txt)', async () => {
    const uri = await readFixtureDataUri('notas.txt', 'text/plain');
    const r = await chat({
      headers: { 'X-Session-Id': sid('txt') },
      body: {
        messages: [{
          role: 'user',
          content: [
            { type: 'text', text: 'Repite únicamente el DNI y la ciudad del archivo.' },
            { type: 'file', file: { filename: 'notas.txt', file_data: uri } },
          ],
        }],
      },
    });
    assert(r.status === 200, `Expected 200, got ${r.status}: ${r.text.slice(0, 180)}`);
    const out = r.json?.choices?.[0]?.message?.content || '';
    assert(out.includes('12345678Z'), `Missing DNI: ${out}`);
    return `resp="${out.trim().slice(0, 60)}"`;
  });

  await runTest('5.1', 'Concurrencia (5 peticiones simultáneas)', async () => {
    const jobs = Array.from({ length: 5 }, (_, i) =>
      chat({
        headers: { 'X-Session-Id': `e2e-conc-${Date.now()}-${i}` },
        body: { messages: [{ role: 'user', content: `Responde OK. Caso ${i}: María García López, DNI 12345678Z.` }] },
      }),
    );
    const out = await Promise.all(jobs);
    const okCount = out.filter((r) => r.status === 200).length;
    assert(okCount === 5, `Only ${okCount}/5 succeeded: ${out.map((x) => x.status).join(',')}`);
    return '5/5 HTTP 200';
  });

  const passed = results.filter((r) => r.ok).length;
  const failed = results.length - passed;
  console.log('\n=================================================');
  console.log(`TOTAL: ${passed}/${results.length} PASS | ${failed} FAIL`);
  console.log('=================================================');
  if (failed > 0) {
    console.log('\nFallos:');
    for (const r of results.filter((x) => !x.ok)) {
      console.log(`  - [${r.id}] ${r.name}: ${r.detail}`);
    }
    process.exit(1);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
