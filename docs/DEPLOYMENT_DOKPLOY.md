# Deploying on Dokploy (European VPS)

This guide covers self-hosting **LokyProxy** on a VPS managed with **Dokploy** (Docker + Traefik + Let's Encrypt) with a **private ephemeral Redis** instance and the stateless **`docproc` Python vision/OCR sidecar** (`pypdfium2`, `RapidOCR`, faces/QR/signatures).

> Note: Per [LICENSE](../LICENSE), self-hosting is permitted for **personal, individual, non-commercial use only** unless you hold a separate written commercial license.

## 1. Infrastructure Requirements & Deployment Topologies

| Topology | Compose File | Minimum VPS | Recommended VPS | What Runs |
| :--- | :--- | :---: | :---: | :--- |
| **Dedicated API VPS** *(Recommended)* | [`docker-compose.api.yml`](../docker-compose.api.yml) | **2 vCPU / 4 GB RAM** (+ 2 GB swap) | 4 vCPU / 4–8 GB RAM | `lokyproxy` + `docproc` + `redis` |
| **All-in-One (+ OpenWebUI)** | [`docker-compose.dokploy.yml`](../docker-compose.dokploy.yml) | **2 vCPU / 4 GB RAM** (+ 2 GB swap) | **4 vCPU / 8 GB RAM** | `open-webui` + `lokyproxy` + `docproc` + `redis` |
| **Local dev (no Docker/Python)** | `yarn dev` | — | — | Single Node.js process (`DOCPROC_URL` unset) |

- **Base images:**
  - `lokyproxy` ([Dockerfile](../Dockerfile)) uses **`node:22-slim` (glibc)** for `onnxruntime-node` and installs `fonts-dejavu-core` for SVG placeholder labels.
  - `docproc` ([docproc/Dockerfile](../docproc/Dockerfile)) uses **`python:3.12-slim`** with permissive-licensed dependencies only (`Apache-2.0`/`MIT`/`BSD`, zero AGPL).
- **Memory caps:** both compose files set explicit `mem_limit` values (`redis: 256m`, `docproc: 1g`, `lokyproxy: 1g`, `open-webui: 2g`) and cap `docproc` concurrency (`DOCPROC_MAX_CONCURRENCY=2`) so heavy PDFs cannot crash the proxy or VPS.

---

## 2. Option A (Recommended): Dedicated API VPS (`docker-compose.api.yml`)

Run the privacy proxy API + `docproc` + `redis` on its own European VPS, and point OpenWebUI, LibreChat, or custom SDKs from the same or another VPS to `https://proxy.yourdomain.com/v1`.

```text
OpenWebUI / LibreChat / SDK (same or separate VPS)
   │ HTTPS (proxy.yourdomain.com/v1 + Bearer PROXY_AUTH_TOKEN)
   ▼
lokyproxy:3000    ← Auth, Layer 1 + Layer 2 ONNX NER, Redis vault, SSE streaming
   │ Internal Docker network (http://docproc:8000, mem_limit 1g)
   ▼
docproc:8000      ← Stateless Python: pypdfium2 + RapidOCR + FACE/QR/SIGNATURE
   │ HTTPS (identity & override headers stripped!)
   ▼
OpenAI / Gemini / Mistral
```

1. Create a **Compose** service in Dokploy pointing to **`./docker-compose.api.yml`**.
2. Generate secrets:
   ```bash
   openssl rand -hex 32   # PROXY_AUTH_TOKEN
   openssl rand -hex 32   # REDIS_PASSWORD
   openssl rand -hex 32   # DOCPROC_AUTH_TOKEN
   ```
3. Set environment variables in Dokploy:
   ```env
   PROXY_AUTH_TOKEN=<generated_secret>
   REDIS_PASSWORD=<generated_secret>
   DOCPROC_AUTH_TOKEN=<generated_secret>
   UPSTREAM_API_URL=https://generativelanguage.googleapis.com/v1beta/openai
   UPSTREAM_API_KEY=<your_provider_api_key>
   SESSION_TTL_SECONDS=3600
   NER_ENABLED=true
   NER_FAIL_OPEN=false
   ATTACHMENTS_MODE=anonymize
   ATTACHMENT_IMAGE_MODE=visual_redact
   ATTACHMENT_PDF_MODE=extract_text
   DOCPROC_MAX_CONCURRENCY=2
   ```
4. Attach your HTTPS domain (e.g. `proxy.yourdomain.com`) **only to `lokyproxy` port `3000`**. Keep `redis` and `docproc` strictly internal.

---

## 3. Option B: Full Multi-User Stack with OpenWebUI (`docker-compose.dokploy.yml`)

Use [docker-compose.dokploy.yml](../docker-compose.dokploy.yml) to add OpenWebUI on the same VPS (`4 vCPU / 8 GB RAM` recommended).

1. Set *Compose Path* to **`./docker-compose.dokploy.yml`**.
2. Provide the same env vars as Option A plus `WEBUI_SECRET_KEY=<generated_secret>`, `OPENWEBUI_ENABLE_SIGNUP=true`, and `OPENWEBUI_DEFAULT_USER_ROLE=pending`.
3. Attach your HTTPS domain **only to `open-webui` port `8080`**. Keep `redis`, `docproc`, and `lokyproxy` internal.
4. **Why this stays privacy-safe:**
   - OpenWebUI forwards `X-OpenWebUI-User-Id` and `X-OpenWebUI-Chat-Id`, isolating every user/chat under `lokyproxy:<userId>:session:<chatId>`.
   - LokyProxy strips all client identity and override headers before calling the upstream LLM.
   - Redis runs with `--save "" --appendonly no` (in-RAM TTL only).

---

## 4. Post-Deploy Verification

```bash
curl -sS https://proxy.yourdomain.com/health
```
When `docproc` is enabled, `attachments.engine` is `"docproc"` and `attachments.docproc.enabled` is `true`:
```json
{
  "status": "ok",
  "store": "redis",
  "blockBinaryAttachments": false,
  "attachments": {
    "mode": "anonymize",
    "engine": "docproc",
    "imageMode": "visual_redact",
    "pdfMode": "extract_text",
    "maxFileSizeBytes": 10485760,
    "maxPages": 30,
    "allowRemoteUrls": false,
    "docproc": {
      "enabled": true,
      "host": "docproc:8000",
      "detectFaces": true,
      "detectQr": true,
      "detectSignatures": true,
      "timeoutMs": 60000
    },
    "ocr": {
      "enabled": false,
      "ready": false,
      "loading": false,
      "languages": [],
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
  "uptime": 120
}
```

### Verify Bearer Auth & Smoke Test SSE
```bash
curl -i -sS https://proxy.yourdomain.com/v1/models   # Must return HTTP 401

curl -N https://proxy.yourdomain.com/v1/chat/completions \
  -H "Authorization: Bearer <PROXY_AUTH_TOKEN>" \
  -H "Content-Type: application/json" \
  -H "X-Tenant-Id: smoke-user" \
  -H "X-Session-Id: smoke-test" \
  -d '{
    "model": "gpt-4o-mini",
    "stream": true,
    "messages": [
      { "role": "user", "content": "Repeat these values: María García López, DNI 12345678Z." }
    ]
  }'
```

---

## 5. Operations & Updates
- **Persistent volumes:** `lokyproxy-models` (`/app/.cache/models`) caches the ~180 MB ONNX NER weights, and `docproc-cache` (`/app/.cache/docproc`) caches YuNet face detector weights.
- **Swap/safety net:** configure 2 GB of swap on the host Linux VPS to absorb occasional image builds in Dokploy.
- **Graceful shutdown:** `src/server.ts` handles `SIGINT`/`SIGTERM`, closing Fastify, `ocrEngine`, `nerDetector`, and `ioredis`.
- **Swapping models (Phase 3):** update `NER_MODEL` in Dokploy and redeploy. Old model folders inside `/app/.cache/models` can be pruned manually whenever you want to reclaim disk space.
