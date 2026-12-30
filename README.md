# LokyProxy

A lightweight **Node.js (ESM + TypeScript)** HTTP proxy compatible with the standard OpenAI `/v1/chat/completions` endpoint, built on **Fastify**. It pseudonymizes Spanish personal data **locally or on a European VPS** before forwarding prompts to an external LLM API, and re-identifies responses in real time (both JSON and SSE *streaming* without splitting placeholders).

Designed around **GDPR** data minimization principles and **AEPD** guidance.

> [!IMPORTANT]
> **Strictly non-commercial, local, individual use only.** This source code **may not be used for commercial purposes** and **may not be offered as a service (paid or free) to third parties**. See full terms in [LICENSE](LICENSE).

```mermaid
flowchart LR
    Client["OpenAI Client\n(Jan / LibreChat / curl)"] -->|POST /v1/chat/completions\nBearer token| Server["Fastify Server\nsrc/server.ts"]
    Server --> L1["Layer 1 (deterministic)\nsrc/detectors/es.ts"]
    Server --> L2["Layer 2 (local ONNX CPU)\nsrc/detectors/ner.ts"]
    L1 --> Merge["Hybrid Merge\n(Layer 1 takes priority)"]
    L2 --> Merge
    Merge <--> Store["Session Vault (TTL)\nsrc/store/redis.ts\n(ioredis or in-memory Map)"]
    Server -->|Pseudonymized payload| LLM["External LLM\n(OpenAI / Gemini / Mistral)"]
    LLM -->|JSON or SSE| ReId["On-the-fly Re-identification\nsrc/stream/reidentify.ts"]
    ReId -->|Re-identified response| Client
```

## Status & Roadmap

| Phase | Status | Scope |
| :--- | :--- | :--- |
| **Phase 1 (MVP)** | Completed | OpenAI-compatible Fastify proxy, basic Layer 1 detectors (DNI, NIE, CIF, IBAN, phone, email), Redis with TTL + in-memory fallback, split-safe SSE streaming, and Dockerfile. |
| **Phase 2 (Hybrid)** | Completed | Expanded Layer 1 (`CARD` Luhn, `NSS` TGSS, `ADDRESS`, `ORG` legal suffixes & firm/clinic prefixes) + Layer 2 **local CPU-only ONNX NER** (`Xenova/bert-base-multilingual-cased-ner-hrl`, `q8`, `~9–14 ms` on CPU), fail-closed `503`, `BLOCK_BINARY_ATTACHMENTS=true`, and `node:22-slim` Dockerfile. |
| **Phase 3 (Fine-tuning & Documents)** | Next | Fine-tuning a dedicated Spanish encoder (`PlanTL-GOB-ES/roberta-base-bne` / `xlm-roberta-base`) exported to ONNX `q8`, **local PDF/OCR extraction (or multimodal document models)** to replace binary attachment blocking, and multi-tenant architecture. See [docs/PHASE_3_FINETUNING.md](docs/PHASE_3_FINETUNING.md). |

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

---

## Project Structure

```text
loky-proxy/
├── src/
│   ├── server.ts              # Fastify server, Bearer auth, /health, /v1/models, /v1/chat/completions
│   ├── config.ts              # Environment variable parsing & validation (including NER_*)
│   ├── detectors/
│   │   ├── es.ts              # Layer 1: DNI, NIE, CIF, IBAN, CARD, NSS, ADDRESS, ORG, PHONE, EMAIL
│   │   └── ner.ts             # Layer 2: Local ONNX NER via @huggingface/transformers
│   ├── engine/
│   │   └── anonymizer.ts      # Hybrid merge (Layer 1 + Layer 2), binary check, re-identification
│   ├── store/
│   │   └── redis.ts           # Session vault (ioredis with TTL or in-memory Map fallback)
│   └── stream/
│       └── reidentify.ts      # UTF-8-safe SSE transform stream with per-choice prefix buffer
├── test/                      # Automated suites using node:test (43 tests)
├── docs/
│   ├── ARCHITECTURE.md        # Technical deep-dive into the hybrid pipeline & SSE buffering
│   ├── DEPLOYMENT_DOKPLOY.md  # Step-by-step VPS deployment guide using Dokploy & OpenWebUI
│   └── PHASE_3_FINETUNING.md  # Technical blueprint for Spanish NER fine-tuning, ONNX export & OCR
├── SECURITY.md                # Security guarantees, threat model & GDPR checklist
├── LICENSE                    # Non-commercial, local, individual-use-only license
├── docker-compose.dokploy.yml # Ready-to-deploy multi-user stack (OpenWebUI + LokyProxy + Redis)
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
BLOCK_BINARY_ATTACHMENTS=true
DEBUG_LOG_REDACTED=true
```

> Generate a strong `PROXY_AUTH_TOKEN` with `openssl rand -hex 32`. Always keep `DEBUG_LOG_REDACTED=false` in production.

### Automated Tests & Typecheck

```bash
yarn typecheck
yarn test
```

### Full Local Stack with OpenWebUI (Docker Compose)

To run **Redis + LokyProxy + OpenWebUI** locally with Docker Desktop running, add `REDIS_PASSWORD` and `WEBUI_SECRET_KEY` (generated via `openssl rand -hex 32`) to your `.env` and start the merged compose stack:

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
| `BLOCK_BINARY_ATTACHMENTS` | No | `true` | Reject requests with binary/image parts (`image_url`, `file`, `input_audio`, `attachments`) with HTTP `400` to prevent leaks without OCR |
| `DEBUG_LOG_REDACTED` | No | `false` | When `true`, logs the already-pseudonymized outbound messages (never raw PII) |

---

## Endpoints

### `GET /health` *(unauthenticated)*
Designed for Docker, Dokploy, and Traefik health checks.

```json
{
  "status": "ok",
  "store": "redis",
  "blockBinaryAttachments": true,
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
Main OpenAI-compatible endpoint. Supports multi-user isolation via `X-Tenant-Id`, `X-OpenWebUI-User-Id`, or `X-User-Id`, and conversation isolation via `X-Session-Id` or `X-OpenWebUI-Chat-Id` (when omitted, a tenant-scoped SHA-256 hash of the initial turn is derived without storing PII in the key). Client identity headers are never forwarded to the upstream LLM.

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

---

## Additional Documentation

- **[Architecture](docs/ARCHITECTURE.md)** — Hybrid pipeline internals, precedence order, NER alignment, and split-safe SSE buffering.
- **[Dokploy Deployment](docs/DEPLOYMENT_DOKPLOY.md)** — Private Redis, persistent ONNX volume, `node:22-slim`, Traefik HTTPS, and post-deploy checks.
- **[Phase 3: Spanish NER Fine-Tuning & Documents](docs/PHASE_3_FINETUNING.md)** — Base model selection, synthetic GDPR-safe dataset, ONNX `q8` export, acceptance metrics, and local PDF/OCR vs. multimodal document handling.
- **[Security & Privacy (GDPR)](SECURITY.md)** — Implemented guarantees, known limitations, and production hardening checklist.

---

## License & Usage Restrictions

Copyright (c) 2026 **adriamarti** — [https://github.com/adriamarti/loky-proxy](https://github.com/adriamarti/loky-proxy)

This project is distributed under the **[LokyProxy Non-Commercial Personal Use License](LICENSE)**:

- **Permitted:** **personal, individual, local, non-commercial use only** (study, testing, evaluation, or private single-user self-hosting).
- **Prohibited:** any **commercial use** (including businesses, agencies, law firms, clinics, or revenue-generating activities) without prior written commercial permission from the author.
- **Prohibited:** **offering the software as a service to third parties** (SaaS, public API, shared proxy, or managed hosting), whether paid or free.
