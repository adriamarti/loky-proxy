# LokyProxy

A lightweight **Node.js (ESM + TypeScript)** HTTP proxy compatible with the standard OpenAI `/v1/chat/completions` endpoint, built on **Fastify**. It pseudonymizes Spanish personal data in **text, images (visual redaction with labeled black boxes + EXIF stripping), PDFs (digital + scanned/hybrid OCR), DOCX, XLSX, and CSV/TXT** **locally or on a European VPS** before forwarding prompts to an external LLM API, and re-identifies responses in real time (both JSON and SSE *streaming* without splitting placeholders).

**Flexible runtime (local Node-only or API + Python sidecar):**
- **Local dev (`yarn dev`):** runs 100% inside a single Node.js process (`tesseract.js` + `pdfjs-dist` + `sharp` + ONNX NER) — no Docker or Python required.
- **Production API (`docker-compose.api.yml`):** pairs `lokyproxy` with the optional stateless **`docproc` Python sidecar** (`pypdfium2`, `RapidOCR` PP-OCRv4, `zxing-cpp`, `OpenCV`/YuNet) for superior mobile-photo OCR, isolated RAM/CPU limits, and visual redaction of **faces (`[FACE_n]`)**, **QR/barcodes (`[QR_n]`)**, and **handwritten signatures (`[SIGNATURE_n]`)**.

Designed around **GDPR** data minimization principles and **AEPD** guidance.

> [!IMPORTANT]
> **Strictly non-commercial, local, individual use only.** This source code **may not be used for commercial purposes** and **may not be offered as a service (paid or free) to third parties**. See full terms in [LICENSE](LICENSE).

```mermaid
flowchart LR
    Client["OpenAI Client\n(OpenWebUI / SDK / curl)"] -->|POST /v1/chat/completions\nBearer token| Server["Fastify Server\nsrc/server.ts"]
    Server --> Att["Attachments & OCR Layer\nsrc/attachments/*\n(Node fallback or Python docproc)"]
    Att --> L1["Layer 1 (deterministic)\nsrc/detectors/es.ts"]
    Server --> L1
    L1 --> L2["Layer 2 (local ONNX CPU)\nsrc/detectors/ner.ts"]
    L2 --> Merge["Hybrid Merge\n(Layer 1 takes priority)"]
    Merge <--> Store["Session Vault + Redacted Cache\nsrc/store/redis.ts\n(ioredis or in-memory Map)"]
    Server -->|Pseudonymized text /\nvisually redacted images| LLM["External LLM\n(OpenAI / Gemini / Mistral)"]
    LLM -->|JSON or SSE| ReId["On-the-fly Re-identification\nsrc/stream/reidentify.ts"]
    ReId -->|Re-identified response| Client
```

## Status & Roadmap

| Phase | Status | Scope |
| :--- | :--- | :--- |
| **Phase 1 (MVP)** | Completed | OpenAI-compatible Fastify proxy, basic Layer 1 detectors (DNI, NIE, CIF, IBAN, phone, email), Redis with TTL + in-memory fallback, split-safe SSE streaming, and Dockerfile. |
| **Phase 2 (Hybrid)** | Completed | Expanded Layer 1 (`CARD` Luhn, `NSS` TGSS, `ADDRESS`, `ORG` legal suffixes & firm/clinic prefixes) + Layer 2 **local CPU-only ONNX NER** (`Xenova/bert-base-multilingual-cased-ner-hrl`, `q8`, `~9–14 ms` on CPU), fail-closed `503`, `BLOCK_BINARY_ATTACHMENTS=true`, and `node:22-slim` Dockerfile. |
| **Phase 2.5 (Multimodal Attachments)** | Completed | RAM-only anonymization for **images** (visual redaction with opaque `[PLACEHOLDER]` boxes + EXIF stripping), **PDFs** (digital + scanned/hybrid OCR or `visual_images`), **DOCX** (`mammoth`), **XLSX** (`exceljs`), and **CSV/TXT/JSON/XML**, OCR-tolerant Spanish ID detection, redacted-only session caching, per-request override headers (`X-Loky-Image-Mode` / `X-Loky-Pdf-Mode`), optional stateless Python `docproc` sidecar (`RapidOCR` PP-OCRv4, `pypdfium2`, `[FACE_n]`, `[QR_n]`, `[SIGNATURE_n]`), and dedicated API compose stack (`docker-compose.api.yml`). |
| **Phase 3 (Fine-tuning)** | Next | Fine-tuning a dedicated Spanish encoder (`PlanTL-GOB-ES/roberta-base-bne` / `xlm-roberta-base`) exported to ONNX `q8`, and multi-tenant policy extensions. See [docs/PHASE_3_FINETUNING.md](docs/PHASE_3_FINETUNING.md). |

---

## Detected Entities

| Tag | Layer | What it detects / validation | Placeholder |
| :--- | :--- | :--- | :--- |
| `IBAN` | Layer 1 | Spanish IBAN (`ES...`) with **mod-97** validation (`BigInt`) | `[IBAN_1]` |
| `CARD` | Layer 1 | Payment cards (Visa, Mastercard, Amex, Diners, Discover) + **Luhn mod 10** | `[CARD_1]` |
| `NSS` | Layer 1 | Spanish Social Security Number (valid province + **TGSS mod-97** formula) | `[NSS_1]` |
| `EMAIL` | Layer 1 | Email addresses (handles trailing sentence punctuation) | `[EMAIL_1]` |
| `DNI` | Layer 1 | Spanish DNI (8 digits + **mod-23** check letter) | `[DNI_1]` |
| `NIE` | Layer 1 | Spanish NIE (`X/Y/Z` + 7 digits + **mod-23** check letter) | `[NIE_1]` |
| `CIF` | Layer 1 | Spanish CIF (official **AEAT** algorithm across all 3 entity groups) | `[CIF_1]` |
| `ADDRESS` | Layer 1 | Spanish/Catalan street addresses (street prefix + required number + optional details/postal code) | `[ADDRESS_1]` |
| `ORG` | Layer 1 + 2 | Legal entities (`S.L.`, `S.A.`, `S.L.P.`, `C.B.`, etc.), Spanish firm/clinic prefixes (`Despacho`, `Clínica`, `Gestoría`, etc.), and organizations detected by NER | `[ORG_1]` |
| `PHONE` | Layer 1 | Spanish phone numbers (`+34`, `(+34)`, `0034`, mobiles `6/7`, landlines `8/9`) | `[PHONE_1]` |
| `PERSON` | Layer 2 (ONNX) | Full names and surnames in free text | `[PERSON_1]` |
| `LOC` | Layer 2 (ONNX) | Cities, regions, and locations in free text | `[LOC_1]` |
| `FACE` | Visual (`docproc`) | Human faces in images/scanned IDs (YuNet ONNX with Haar fallback) | `[FACE_1]` |
| `QR` | Visual (`docproc`) | QR codes and barcodes (`zxing-cpp`) | `[QR_1]` |
| `SIGNATURE` | Visual (`docproc`) | Handwritten signatures (Spanish label cues + non-text ink clusters) | `[SIGNATURE_1]` |

---

## Project Structure

```text
loky-proxy/
├── src/
│   ├── server.ts              # Fastify server, Bearer auth, /health, /v1/models, /v1/chat/completions
│   ├── config.ts              # Environment variable parsing & validation (NER_*, ATTACHMENT_*, OCR_*, DOCPROC_*)
│   ├── types/
│   │   └── mammoth.d.ts       # Ambient TypeScript declaration for mammoth
│   ├── attachments/
│   │   ├── inspect.ts         # Data URI parsing, magic-byte sniffing, SSRF/size guards, filename neutralization
│   │   ├── docprocClient.ts   # HTTP client for the optional stateless Python docproc sidecar
│   │   ├── ocr.ts             # Local fallback Tesseract.js worker (spa+eng) with word bounding boxes
│   │   ├── visualRedact.ts    # EXIF rotation normalization, text + FACE/QR/SIGNATURE SVG boxes, metadata strip
│   │   ├── processor.ts       # Fail-closed attachment dispatcher + redacted-only session cache
│   │   └── extractors/
│   │       ├── pdf.ts         # Local fallback PDF extractor/renderer (pdfjs-dist + @napi-rs/canvas)
│   │       └── office.ts      # DOCX (mammoth), XLSX (exceljs), and strict UTF-8 plain text/CSV/JSON/XML
│   ├── detectors/
│   │   ├── es.ts              # Layer 1: DNI, NIE, CIF, IBAN, CARD, NSS, ADDRESS, ORG, PHONE, EMAIL (+ OCR-tolerant mode)
│   │   └── ner.ts             # Layer 2: Local ONNX NER via @huggingface/transformers
│   ├── engine/
│   │   └── anonymizer.ts      # Hybrid merge (Layer 1 + Layer 2), binary check, re-identification
│   ├── store/
│   │   └── redis.ts           # Session vault (ioredis with TTL or in-memory Map fallback)
│   └── stream/
│       └── reidentify.ts      # UTF-8-safe SSE transform stream with per-choice prefix buffer
├── docproc/                   # Optional stateless Python sidecar (RapidOCR + pypdfium2 + faces/QR/signatures)
│   ├── Dockerfile
│   ├── requirements.txt
│   └── app/                   # main.py, detectors.py, pdf_utils.py
├── scripts/
│   └── generate_demo.mjs      # Real-pipeline before/after visual proof generator (HTML + side-by-side PNGs)
├── test/                      # Automated unit/integration suites (node:test)
│   └── e2e/                   # Synthetic fixture generator & 26-check live E2E suite
├── docs/
│   ├── ARCHITECTURE.md        # Technical deep-dive into the hybrid pipeline & SSE buffering
│   ├── DEPLOYMENT_DOKPLOY.md  # Step-by-step VPS deployment guide using Dokploy & OpenWebUI
│   ├── NEXT_IMPROVEMENTS.md   # Planned BYOD manual test harness & multi-provider BYOK routing
│   └── PHASE_3_FINETUNING.md  # Technical blueprint for Spanish NER fine-tuning, ONNX export & OCR
├── SECURITY.md                # Security guarantees, threat model & GDPR checklist
├── LICENSE                    # Non-commercial, local, individual-use-only license
├── docker-compose.api.yml     # Dedicated API-only stack (LokyProxy + docproc + Redis)
├── docker-compose.dokploy.yml # All-in-one stack (OpenWebUI + LokyProxy + docproc + Redis)
├── docker-compose.local.yml   # Local override exposing 127.0.0.1:8080 and 127.0.0.1:3000
├── .env.example
├── .dockerignore
├── .gitignore
├── Dockerfile                 # node:22-slim (glibc) for onnxruntime-node
├── tsconfig.json              # Strict TypeScript config (noEmit, native Node type stripping)
└── package.json
```

---

## Local Quickstart

### Prerequisites
- **Node.js** `>=22.18` (native TypeScript execution via type stripping)
- **Yarn**
- **Redis** *(optional locally: leaving `REDIS_URL` empty enables the in-memory TTL store)*

### Install & Run

```bash
git clone https://github.com/adriamarti/loky-proxy.git
cd loky-proxy
yarn install
cp .env.example .env
# Edit .env with your PROXY_AUTH_TOKEN and UPSTREAM_API_KEY
yarn dev
```

On first startup with `NER_ENABLED=true`, LokyProxy downloads the quantized (`q8`, ~180 MB) weights for `Xenova/bert-base-multilingual-cased-ner-hrl` into `NER_CACHE_DIR` (default `.cache/models`). Subsequent startups run fully offline.

### Local Testing with Google Gemini

Google AI Studio provides an official OpenAI-compatible endpoint that works out of the box:

```env
PORT=3000
NODE_ENV=development
PROXY_AUTH_TOKEN=test-local-123
UPSTREAM_API_URL=https://generativelanguage.googleapis.com/v1beta/openai
UPSTREAM_API_KEY=AIza...your_google_ai_studio_key
REDIS_URL=
SESSION_TTL_SECONDS=3600
NER_ENABLED=true
NER_MIN_SCORE=0.70
ATTACHMENTS_MODE=anonymize
DEBUG_LOG_REDACTED=true
```

> Only `PROXY_AUTH_TOKEN` and `UPSTREAM_API_KEY` are required — all attachment and OCR options already ship with ready-to-use defaults (`visual_redact` for images, `extract_text` + OCR fallback for PDFs). Generate a strong `PROXY_AUTH_TOKEN` with `openssl rand -hex 32`. Always keep `DEBUG_LOG_REDACTED=false` in production.

### Testing & Self-Validation

Anyone evaluating LokyProxy can validate the pipeline locally at **three levels**—starting offline with zero API keys and progressing to the full Docker stack:

#### Level 1 — Offline Unit & Integration Tests (no API keys, no Docker)

Runs all deterministic Layer 1 checksum validators, NER alignment, OCR/visual redaction, SSE buffering, authentication, and fail-closed security tests:

```bash
yarn typecheck
yarn test
```

#### Level 2 — Visual Before/After Proof Locally (no external LLM API key)

Runs the **real** `buildServer()` pipeline against an in-memory mock upstream so you can inspect the **exact outbound JSON payload and redacted PNGs** that would be sent to an LLM—with zero external network calls:

```bash
# Node-only fallback (Tesseract.js text redaction + PDF visual comparison)
yarn demo
open demo-output/index.html
```

To verify **full production parity** including **`[QR_1]` / barcode** and **`[SIGNATURE_1]`** redaction via the Python `docproc` sidecar:

```bash
# Terminal 1 (add --platform linux/amd64 on Apple Silicon Macs to use prebuilt wheels)
docker build --platform linux/amd64 -t loky-docproc ./docproc
docker run --platform linux/amd64 --rm -p 127.0.0.1:8000:8000 loky-docproc

# Terminal 2
DOCPROC_URL=http://127.0.0.1:8000 yarn demo
open demo-output/index.html
```

Outputs generated in `demo-output/` (gitignored):
- `index.html` — self-contained, print-ready comparison report (**Original** vs **Exact Outbound Payload** vs **Re-identified Response**) for text, PDF, image, XLSX, and DOCX.
- `compare_factura_imagen.png` — side-by-side redacted invoice PNG (with EXIF stripping).
- `compare_contrato_pdf_visual.png` — side-by-side PDF `visual_images` comparison PNG.

#### Level 3 — Live End-to-End (E2E) Suite (26 checks)

`test/e2e/` contains `generate_fixtures.mjs` (10 GDPR-safe synthetic documents: digital/scanned/encrypted PDF, PNG invoice, EXIF-tagged JPEG, PNG with Code 39 barcode + handwritten signature, DOCX, XLSX, CSV, TXT) and `run_e2e.mjs` (26 checks covering health, auth, SSRF/audio/encrypted-PDF fail-closed guards, text + SSE streaming, Redis multi-turn/multi-tenant isolation, attachments, and concurrency).

> Note: Check `[1.1]` asserts `store === "redis"` and `attachments.engine === "docproc"`, so run the full 26-check suite against the Docker Compose stack (locally or on a VPS) rather than single-process `yarn dev`.

```bash
# Against local Docker Compose (add REDIS_PASSWORD and WEBUI_SECRET_KEY if using docker:up)
docker compose -f docker-compose.api.yml up -d --build
# In another terminal (uses LOKY_TOKEN or falls back to PROXY_AUTH_TOKEN from .env):
LOKY_URL=http://127.0.0.1:3000 LOKY_MODEL=gemini-3.5-flash-lite yarn test:e2e

# Against a deployed HTTPS VPS instance
LOKY_URL=https://proxy.yourdomain.com LOKY_TOKEN=your_prod_token yarn test:e2e

# Generate only the synthetic fixture files (saved to gitignored test/e2e/fixtures/)
yarn test:e2e:fixtures
```

Environment variables for `yarn test:e2e`:

| Variable | Default | Description |
| :--- | :--- | :--- |
| `LOKY_URL` | `https://lokyproxy.floogic.com` | Target LokyProxy base URL (set to `http://127.0.0.1:3000` or your own deployed HTTPS URL) |
| `LOKY_TOKEN` | `PROXY_AUTH_TOKEN` from `.env` | Bearer token for the target instance |
| `LOKY_MODEL` | `gemini-3.5-flash-lite` | Upstream model used during live requests |
| `LOKY_RUN_ID` | current timestamp | Prefix for `X-Session-Id` so each run bypasses the Redis attachment cache and is easy to filter in logs |

### Full Local Stack with Docker Compose

- **Dedicated API-only stack (`redis` + `docproc` + `lokyproxy`):**
  ```bash
  docker compose -f docker-compose.api.yml up --build
  ```
- **All-in-one stack (`redis` + `docproc` + `lokyproxy` + `open-webui`):** add `REDIS_PASSWORD` and `WEBUI_SECRET_KEY` (generated via `openssl rand -hex 32`) to your `.env` and run:
  ```bash
  docker compose -f docker-compose.dokploy.yml -f docker-compose.local.yml up --build
  ```

- **OpenWebUI:** `http://localhost:8080` *(first registered user becomes Admin)*
- **LokyProxy health:** `http://localhost:3000/health`
- **Inspect redacted outbound logs:**
  ```bash
  docker compose -f docker-compose.dokploy.yml -f docker-compose.local.yml logs -f lokyproxy
  ```

---

## Environment Variables

Only `PROXY_AUTH_TOKEN` and `UPSTREAM_API_KEY` are required. The attachment, OCR, and limit variables below are optional server-wide defaults — you do **not** need to configure them per prompt.

| Variable | Required | Default | Description |
| :--- | :--- | :--- | :--- |
| `PORT` | No | `3000` | HTTP listening port |
| `HOST` | No | `0.0.0.0` | Network interface to bind |
| `NODE_ENV` | No | `production` | Runtime environment (`production` / `development`) |
| `PROXY_AUTH_TOKEN` | **Yes** | — | Bearer token required from clients calling LokyProxy |
| `UPSTREAM_API_URL` | No | `https://api.openai.com/v1` | Base URL of the upstream OpenAI-compatible LLM provider |
| `UPSTREAM_API_KEY` | **Yes** | — | API key for the upstream provider |
| `REDIS_URL` | No | — | Redis URL (`redis://...`). If omitted, falls back to an in-memory TTL `Map` |
| `SESSION_TTL_SECONDS` | No | `3600` | Automatic expiration time for session mappings in seconds |
| `NER_ENABLED` | No | `true` | Enable/disable Layer 2 local ONNX NER |
| `NER_MODEL` | No | `Xenova/bert-base-multilingual-cased-ner-hrl` | Hugging Face ONNX repository compatible with Transformers.js |
| `NER_DTYPE` | No | `q8` | ONNX weight precision (`q8`, `fp32`, `fp16`, `q4`, `auto`) |
| `NER_MIN_SCORE` | No | `0.70` | Minimum confidence threshold `[0, 1]` |
| `NER_ENTITIES` | No | `PERSON,ORG,LOC` | Enabled NER entity types (`PERSON`, `ORG`, `LOC`, `ADDRESS`) |
| `NER_CACHE_DIR` | No | `.cache/models` | Local/persistent directory for ONNX model weights |
| `NER_ALLOWLIST` | No | — | Comma-separated terms that must never be redacted |
| `NER_WARMUP` | No | `true` | Preload the NER model in the background on server start |
| `NER_FAIL_OPEN` | No | `false` | `false` = return `503` if NER fails (GDPR-safe); `true` = fall back to Layer 1 only |
| `MAX_BODY_MB` | No | `25` | Maximum HTTP JSON request body size in MB (for base64 attachments) |
| `ATTACHMENTS_MODE` | No | `anonymize` | `anonymize` (local redaction/extraction), `block` (`400`), or `passthrough` |
| `ATTACHMENT_IMAGE_MODE` | No | `visual_redact` | `visual_redact` (draw opaque placeholder boxes & strip EXIF), `extract_text` (OCR transcript), or `block` |
| `ATTACHMENT_PDF_MODE` | No | `extract_text` | `extract_text` (digital + OCR fallback for scanned/hybrid pages), `visual_images` (redacted page images), or `block` |
| `ATTACHMENT_MAX_MB` | No | `10` | Maximum decoded attachment size in MB |
| `ATTACHMENT_MAX_PAGES` | No | `30` | Maximum PDF pages allowed per file |
| `ATTACHMENT_MAX_COUNT` | No | `10` | Maximum attachments allowed per request |
| `ATTACHMENT_IMAGE_APPEND_PLACEHOLDER_NOTE` | No | `true` | Append a short companion note listing placeholders drawn on a redacted image |
| `ATTACHMENT_ALLOW_REMOTE_URLS` | No | `false` | Remote `http(s)://` URLs are rejected (`400`) to prevent SSRF and unredacted leaks |
| `OCR_ENABLED` | No | `true` *(or `false` if `DOCPROC_URL` is set)* | Enable local Tesseract.js OCR fallback inside Node.js |
| `OCR_LANGUAGES` | No | `spa,eng` | Comma-separated Tesseract language codes |
| `OCR_CACHE_DIR` | No | `.cache/ocr` | Persistent cache directory for OCR `.traineddata` files |
| `OCR_WARMUP` | No | `false` | Preload the local OCR worker in the background on server start |
| `DOCPROC_URL` | No | — | Optional internal URL of the Python `docproc` sidecar (e.g. `http://docproc:8000`) |
| `DOCPROC_AUTH_TOKEN` | No | — | Optional shared Bearer token between `lokyproxy` and `docproc` |
| `DOCPROC_TIMEOUT_MS` | No | `60000` | Timeout in ms for requests to `docproc` |
| `DOCPROC_DETECT_FACES` | No | `true` | Redact detected faces (`[FACE_n]`) when `docproc` is active |
| `DOCPROC_DETECT_QR` | No | `true` | Redact detected QR codes and barcodes (`[QR_n]`) when `docproc` is active |
| `DOCPROC_DETECT_SIGNATURES` | No | `true` | Redact detected handwritten signatures (`[SIGNATURE_n]`) when `docproc` is active |
| `DOCPROC_MAX_CONCURRENCY` | No | `2` | Max concurrent OCR/PDF jobs inside `docproc` |
| `BLOCK_BINARY_ATTACHMENTS` | No | — | Legacy alias (only applied when `ATTACHMENTS_MODE` is unset): `true` → `block`, `false` → `passthrough` |
| `DEBUG_LOG_REDACTED` | No | `false` | When `true`, logs the already-pseudonymized outbound messages (never raw PII) |

---

## How to Use LokyProxy

### 1. Automatic Behavior by Content Type (Zero Config)

With default settings (`ATTACHMENTS_MODE=anonymize`), LokyProxy automatically picks the right privacy pipeline based on what arrives in each message — running locally in Node.js during `yarn dev`, or delegating heavy PDF/vision jobs to the stateless Python **`docproc`** sidecar when `DOCPROC_URL` is set (which also masks **faces `[FACE_n]`**, **QR/barcodes `[QR_n]`**, and **handwritten signatures `[SIGNATURE_n]`**):

| What you send | Default behavior | Optional override header |
| :--- | :--- | :--- |
| Plain text (`content: "..."`) | Pseudonymized via Layer 1 (regex + checksums) + Layer 2 (ONNX NER) | — |
| Image (`image_url` / `input_image`, base64) | Local OCR → opaque `#000000` boxes labeled `[PLACEHOLDER]` drawn over PII → EXIF/GPS/XMP stripped → **redacted image forwarded** to vision LLM (+ short placeholder note) | `X-Loky-Image-Mode: extract_text \| block` |
| PDF (`file` / `input_file`, base64) | Digital text extraction per page + automatic OCR on scanned/hybrid pages → anonymized text forwarded (original filename neutralized) | `X-Loky-Pdf-Mode: visual_images \| block` |
| DOCX / XLSX / CSV / TXT / JSON / XML | Extracted in RAM → anonymized text forwarded (original filename neutralized) | — |
| `input_audio`, remote `https://` URLs, encrypted PDFs, unknown binaries | Rejected *fail-closed* (`400` / `422`) to prevent unredacted leaks | — |

> **Using OpenWebUI:** For PDF/DOCX/XLSX uploads, OpenWebUI usually extracts text in its own backend before calling LokyProxy, so LokyProxy receives plain text and pseudonymizes it. Uploaded **images** are sent as base64 `image_url` parts and automatically go through LokyProxy's visual redaction.

### 2. Drop-in OpenAI SDK Example

Point any OpenAI-compatible SDK to LokyProxy using `PROXY_AUTH_TOKEN` as the API key:

```js
import OpenAI from 'openai';

const client = new OpenAI({
  baseURL: 'http://localhost:3000/v1',
  apiKey: process.env.PROXY_AUTH_TOKEN,
});

const stream = await client.chat.completions.create({
  model: 'gemini-3.5-flash-lite',
  stream: true,
  messages: [{ role: 'user', content: 'Resume el caso de María García, DNI 12345678Z.' }],
}, {
  headers: { 'X-Session-Id': 'case-001' },
});
```

### 3. Per-Request Override Headers

Override the server's default image or PDF handling on individual requests without redeploying:

- `X-Loky-Image-Mode`: `visual_redact` | `extract_text` | `block`
- `X-Loky-Pdf-Mode`: `extract_text` | `visual_images` | `block`

Invalid values return `400 invalid_header_override`. Override headers **cannot weaken** a server-level `block` policy (`ATTACHMENTS_MODE=block`, `ATTACHMENT_IMAGE_MODE=block`, or `ATTACHMENT_PDF_MODE=block`) and are **never forwarded** to the upstream LLM.

---

## Endpoints

### `GET /health` *(unauthenticated)*
Designed for Docker, Dokploy, and Traefik health checks.

```json
{
  "status": "ok",
  "store": "redis",
  "blockBinaryAttachments": false,
  "attachments": {
    "mode": "anonymize",
    "engine": "local",
    "imageMode": "visual_redact",
    "pdfMode": "extract_text",
    "maxFileSizeBytes": 10485760,
    "maxPages": 30,
    "allowRemoteUrls": false,
    "docproc": {
      "enabled": false
    },
    "ocr": {
      "enabled": true,
      "ready": false,
      "loading": false,
      "languages": ["spa", "eng"],
      "error": null
    }
  },
  "ner": {
    "enabled": true,
    "ready": true,
    "loading": false,
    "model": "Xenova/bert-base-multilingual-cased-ner-hrl",
    "entities": ["PERSON", "ORG", "LOC"],
    "error": null
  },
  "uptime": 42
}
```

### `GET /v1/models` *(authenticated)*
Passthrough to `${UPSTREAM_API_URL}/models` for desktop/web clients (Jan, LibreChat, OpenWebUI) that fetch available models.

### `POST /v1/chat/completions` *(authenticated)*
Main OpenAI-compatible endpoint. Supports multi-user isolation via `X-Tenant-Id`, `X-OpenWebUI-User-Id`, or `X-User-Id`, and conversation isolation via `X-Session-Id` or `X-OpenWebUI-Chat-Id` (when omitted, a tenant-scoped SHA-256 hash of the initial turn is derived without storing PII in the key). Optional per-request attachment mode overrides are supported via `X-Loky-Image-Mode` and `X-Loky-Pdf-Mode` (see [Per-Request Override Headers](#3-per-request-override-headers)). Client identity and override headers are never forwarded to the upstream LLM.

#### Example A — Text with SSE Streaming
```bash
curl -N http://localhost:3000/v1/chat/completions \
  -H "Authorization: Bearer test-local-123" \
  -H "Content-Type: application/json" \
  -H "X-Session-Id: case-001" \
  -d '{
    "model": "gemini-3.5-flash-lite",
    "stream": true,
    "messages": [
      {
        "role": "user",
        "content": "Resume el caso de María García López del Despacho Martínez Asociados en Calle de Alcalá 45, 3º B, 28014 Madrid. DNI 12345678Z, IBAN ES91 2100 0418 4502 0005 1332, NSS 28 12345678 40 y tarjeta 4539 1488 0343 6467."
      }
    ]
  }'
```

#### Example B — Image (Visual Redaction by Default)
```bash
IMG_B64=$(base64 -i factura.png | tr -d '\n')

curl http://localhost:3000/v1/chat/completions \
  -H "Authorization: Bearer test-local-123" \
  -H "Content-Type: application/json" \
  -H "X-Session-Id: case-img-001" \
  -d "{
    \"model\": \"gpt-4o-mini\",
    \"messages\": [{
      \"role\": \"user\",
      \"content\": [
        { \"type\": \"text\", \"text\": \"Resume los importes de esta factura.\" },
        { \"type\": \"image_url\", \"image_url\": { \"url\": \"data:image/png;base64,${IMG_B64}\" } }
      ]
    }]
  }"
```
*(Add `-H "X-Loky-Image-Mode: extract_text"` to send only the anonymized OCR transcript instead of the redacted image.)*

#### Example C — PDF (Anonymized Text by Default, or Redacted Page Images)
```bash
PDF_B64=$(base64 -i contrato.pdf | tr -d '\n')

# Default: extracts digital text + OCR fallback for scanned/hybrid pages
curl http://localhost:3000/v1/chat/completions \
  -H "Authorization: Bearer test-local-123" \
  -H "Content-Type: application/json" \
  -H "X-Session-Id: case-pdf-001" \
  -d "{
    \"model\": \"gpt-4o-mini\",
    \"messages\": [{
      \"role\": \"user\",
      \"content\": [
        { \"type\": \"text\", \"text\": \"Resume las cláusulas principales.\" },
        { \"type\": \"file\", \"file\": { \"filename\": \"contrato.pdf\", \"file_data\": \"data:application/pdf;base64,${PDF_B64}\" } }
      ]
    }]
  }"

# Optional: add -H "X-Loky-Pdf-Mode: visual_images" to render and visually redact every page as an image
```

---

## Additional Documentation

- **[Architecture](docs/ARCHITECTURE.md)** — Hybrid pipeline internals, precedence order, NER alignment, and split-safe SSE buffering.
- **[Dokploy Deployment](docs/DEPLOYMENT_DOKPLOY.md)** — Private Redis, persistent ONNX volume, `node:22-slim`, Traefik HTTPS, and post-deploy checks.
- **[Next Improvements](docs/NEXT_IMPROVEMENTS.md)** — Roadmap for Bring-Your-Own-Document local evaluation and multi-provider routing (OpenAI, Gemini, Claude) with per-request BYOK tokens.
- **[Phase 3: Spanish NER Fine-Tuning & Documents](docs/PHASE_3_FINETUNING.md)** — Base model selection, synthetic GDPR-safe dataset, ONNX `q8` export, acceptance metrics, and local PDF/OCR vs. multimodal document handling.
- **[Security & Privacy (GDPR)](SECURITY.md)** — Implemented guarantees, known limitations, and production hardening checklist.

---

## License & Usage Restrictions

Copyright (c) 2026 **adriamarti** — [https://github.com/adriamarti/loky-proxy](https://github.com/adriamarti/loky-proxy)

This project is distributed under the **[LokyProxy Non-Commercial Personal Use License](LICENSE)**:

- **Permitted:** **personal, individual, local, non-commercial use only** (study, testing, evaluation, or private single-user self-hosting).
- **Prohibited:** any **commercial use** (including businesses, agencies, law firms, clinics, or revenue-generating activities) without prior written commercial permission from the author.
- **Prohibited:** **offering the software as a service to third parties** (SaaS, public API, shared proxy, or managed hosting), whether paid or free.
