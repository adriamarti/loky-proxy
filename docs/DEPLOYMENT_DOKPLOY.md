# Deploying on Dokploy (European VPS)

This guide covers self-hosting **LokyProxy** on a VPS managed with **Dokploy** (Docker + Traefik + Let's Encrypt) and a **private ephemeral Redis** instance on the internal Docker network.

> Note: Per [LICENSE](../LICENSE), self-hosting is permitted for **personal, individual, non-commercial use only** unless you hold a separate written commercial license.

## 1. Infrastructure Requirements

- **European VPS** (recommended for GDPR data minimization): minimum **2 vCPU and 4 GB RAM** for the full OpenWebUI + LokyProxy + Redis stack (**2 GB RAM** minimum for standalone LokyProxy + Redis).
- **Dokploy** with Traefik and Let's Encrypt enabled.
- **Base image note:** the [Dockerfile](../Dockerfile) uses **`node:22-slim` (glibc)** instead of `alpine` (`musl`) because `onnxruntime-node` ships native binaries linked against `glibc`.

---

## 2. Option 1 (Recommended): Full Multi-User Stack with OpenWebUI (`docker-compose.dokploy.yml`)

Use [docker-compose.dokploy.yml](../docker-compose.dokploy.yml) to run **authentication, user roles, persistent conversation history, and document text extraction** inside **OpenWebUI** while keeping **LokyProxy** stateless and lightweight behind the internal Docker network.

```text
User (browser)
   │ HTTPS (chat.yourdomain.com)
   ▼
open-webui:8080   ← Multi-user auth, roles, chat history stored on your VPS,
   │                local PDF/DOCX/XLSX text extraction
   │ Internal Docker network (http://lokyproxy:3000/v1)
   ▼
lokyproxy:3000    ← Layer 1 + Layer 2 ONNX + user/chat isolation in Redis
   │ HTTPS (identity headers stripped!)
   ▼
OpenAI / Gemini / Mistral
```

### Step-by-Step in Dokploy Compose

1. Create a new **Compose** service in Dokploy connected to this repository.
2. Set *Compose Path* to **`./docker-compose.dokploy.yml`**.
3. Generate secure secrets locally:
   ```bash
   openssl rand -hex 32   # PROXY_AUTH_TOKEN
   openssl rand -hex 32   # REDIS_PASSWORD
   openssl rand -hex 32   # WEBUI_SECRET_KEY
   ```
4. Configure these environment variables in Dokploy:
   ```env
   PROXY_AUTH_TOKEN=<generated_secret>
   REDIS_PASSWORD=<generated_secret>
   WEBUI_SECRET_KEY=<generated_secret>

   UPSTREAM_API_URL=https://generativelanguage.googleapis.com/v1beta/openai
   UPSTREAM_API_KEY=<your_provider_api_key>

   SESSION_TTL_SECONDS=3600
   NER_ENABLED=true
   NER_MODEL=Xenova/bert-base-multilingual-cased-ner-hrl
   NER_DTYPE=q8
   NER_MIN_SCORE=0.70
   NER_ENTITIES=PERSON,ORG,LOC
   NER_ALLOWLIST=
   NER_WARMUP=true
   NER_FAIL_OPEN=false
   BLOCK_BINARY_ATTACHMENTS=true

   OPENWEBUI_ENABLE_SIGNUP=true
   OPENWEBUI_DEFAULT_USER_ROLE=pending
   ```
5. Attach your HTTPS domain (e.g. `chat.yourdomain.com`) **only to `open-webui` port `8080`**.
   - Keep `redis` and `lokyproxy` internal (only attach a domain to `lokyproxy:3000` if external SDKs/agents also call the API directly).
6. Deploy and open `https://chat.yourdomain.com`:
   - The **first registered account** automatically becomes Admin.
   - Subsequent signups land in `pending` until approved by the Admin.
7. **Why this stays privacy-safe:**
   - OpenWebUI forwards `X-OpenWebUI-User-Id` and `X-OpenWebUI-Chat-Id` (`ENABLE_FORWARD_USER_INFO_HEADERS=true`), so LokyProxy isolates every user and every chat under `lokyproxy:<userId>:session:<chatId>` in Redis.
   - LokyProxy strips **all** client identity headers (`X-OpenWebUI-User-Email`, `X-OpenWebUI-User-Name`, `X-OpenWebUI-User-Id`) before contacting the upstream LLM.
   - Redis runs with `--save "" --appendonly no`, keeping placeholder vaults strictly in RAM with automatic TTL expiration.

---

## 3. Option 2: Standalone LokyProxy (API / Agents Only)

If you only need the OpenAI-compatible API endpoint for Vercel AI SDK, LangChain, or custom apps:

### Step 1: Create a Private Redis Service
1. Inside your Dokploy project, create a **Redis** database service.
2. **Do not expose port `6379` publicly.** Redis must only be reachable over the internal Docker network.
3. Copy the internal connection string (e.g. `redis://default:<password>@<redis-service-name>:6379`).

### Step 2: Create the LokyProxy Application
1. Create a new Application connected to this Git repository.
2. Set *Build Type* to **Dockerfile** (`./Dockerfile`).
3. Set *Container Port* to **`3000`**.

### Step 3: Mount a Persistent Volume for ONNX Weights
To avoid re-downloading the ~180 MB model on every deploy:
1. Under **Mounts / Volumes**, add a persistent volume:
   - **Mount Path:** `/app/.cache/models`
2. The `Dockerfile` pre-creates this directory owned by `node:node` before switching to `USER node`.

### Step 4: Configure Production Environment Variables
```env
PORT=3000
HOST=0.0.0.0
NODE_ENV=production

PROXY_AUTH_TOKEN=<token_generated_with_openssl>
UPSTREAM_API_URL=https://api.openai.com/v1
UPSTREAM_API_KEY=<your_real_provider_api_key>

REDIS_URL=redis://default:<password>@<redis-service-name>:6379
SESSION_TTL_SECONDS=3600

NER_ENABLED=true
NER_MODEL=Xenova/bert-base-multilingual-cased-ner-hrl
NER_DTYPE=q8
NER_MIN_SCORE=0.70
NER_ENTITIES=PERSON,ORG,LOC
NER_CACHE_DIR=/app/.cache/models
NER_ALLOWLIST=
NER_WARMUP=true
NER_FAIL_OPEN=false

BLOCK_BINARY_ATTACHMENTS=true
DEBUG_LOG_REDACTED=false
```

### Step 5: Domain, HTTPS & Healthcheck
1. Assign your domain (e.g. `proxy.yourdomain.com`) with **HTTPS (Let's Encrypt)** enabled.
2. Configure **Healthcheck Path** to `/health` on port `3000`.
   - Fastify binds immediately while `NER_WARMUP=true` loads the model in the background. Confirm `ner.ready` becomes `true` before routing sensitive traffic.
3. LokyProxy sends `Cache-Control: no-cache, no-transform` and `X-Accel-Buffering: no` so Traefik and upstream proxies do not buffer SSE chunks.

---

## 4. Post-Deploy Verification

### Check Health, Redis & NER Status
```bash
curl -sS https://proxy.yourdomain.com/health
```
Expected response:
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
  "uptime": 120
}
```

### Verify Bearer Auth Enforcement
```bash
curl -i -sS https://proxy.yourdomain.com/v1/models
# Must return HTTP 401
```

### Smoke Test End-to-End SSE Streaming
```bash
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
- **First boot:** allow ~1–2 minutes for the initial ONNX model download into `/app/.cache/models`. Later redeploys reuse the cached weights in seconds.
- **Graceful shutdown:** `src/server.ts` handles `SIGINT` and `SIGTERM`, closing Fastify, `ioredis`, and `nerDetector.dispose()`.
- **Swapping models (Phase 3):** update `NER_MODEL` in Dokploy and redeploy. Old model folders inside `/app/.cache/models` can be pruned manually whenever you want to reclaim disk space.
