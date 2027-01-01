# Next Improvements Roadmap

This document specifies the next two planned improvements to make **LokyProxy** easier for third parties to evaluate and more flexible across heterogeneous enterprise LLM stacks.

> Related docs: [Architecture](ARCHITECTURE.md) · [Phase 3: Spanish NER Fine-Tuning](PHASE_3_FINETUNING.md) · [Security & Privacy (GDPR)](../SECURITY.md)

---

## 1. Manual Document Testing (BYOD Local Evaluation Harness)

### Problem
`yarn demo` currently runs only against the synthetic fixtures created by `test/e2e/generate_fixtures.mjs`. Evaluators, DPOs, and prospective clients often want to test their own representative invoice, contract, scanned ID, or spreadsheet locally and **visually verify** what leaves the proxy—without uploading real files to any external LLM API.

### Proposed CLI UX
Extend `scripts/generate_demo.mjs` (and add a dedicated `package.json` script `demo:file`) to accept a user-provided local path:

```bash
yarn demo:file -- ./path/to/document.pdf
# or directly:
node scripts/generate_demo.mjs --file ./path/to/document.pdf \
  [--pdf-mode visual_images|extract_text] \
  [--image-mode visual_redact|extract_text] \
  [--max-pages 5] \
  [--clean] \
  [--open]
```

**Supported formats:** `.pdf`, `.png`, `.jpg`/`.jpeg`, `.webp`, `.docx`, `.xlsx`, `.csv`, `.txt` (sniffs real MIME type via magic bytes, identical to production).

### Runtime & Outputs
- Runs through the real `buildServer()` pipeline via Fastify `app.inject()` against the in-memory mock upstream (**zero external network calls to LLM providers**).
- Automatically delegates OCR and visual detection (`FACE`, `QR`/barcodes, `SIGNATURE`) to a local Python `docproc` container when `DOCPROC_URL` is set (otherwise runs Node-only local fallback).
- Writes outputs to gitignored `demo-output/`:
  - `demo-output/index.html` — self-contained comparison showing **Original**, **Exact Outbound Payload** (with highlighted placeholders), **Re-identified Round-Trip**, entity count table (`PERSON`, `ORG`, `LOC`, `DNI`, `NIE`, `CIF`, `IBAN`, `CARD`, `NSS`, `PHONE`, `EMAIL`, `ADDRESS`, `FACE`, `QR`, `SIGNATURE`), and EXIF/GPS/XMP stripping verification badge.
  - `demo-output/compare_<name>.png` — side-by-side PNG for images and `visual_images` PDF pages (one image per page, capped by `--max-pages` with default `5`).

### Privacy & Security Guardrails
- `demo-output/` stays excluded in `.gitignore`.
- Provide `--clean` (or an ephemeral `mkdtemp` option) so sensitive evaluation files and rendered comparisons are not left behind on disk after review.
- Display a clear CLI warning reminding users never to commit real personal data to version control.

### Acceptance Criteria
- Works completely offline in Node-only mode and with local `DOCPROC_URL` parity mode (`FACE`/`QR`/`SIGNATURE`).
- Rejects encrypted PDFs, malformed files, and unsupported formats with the exact same fail-closed error codes as production (`400`/`422`/`503`).
- Zero outbound HTTP requests to any external LLM host.
- Covered by unit/smoke tests verifying CLI argument parsing, format sniffing, and `--clean` behavior.

---

## 2. Multi-Provider Routing (OpenAI, Gemini, Claude) & Per-Request Upstream Token (BYOK)

### Problem
Today, `UPSTREAM_API_URL` and `UPSTREAM_API_KEY` are fixed in server environment variables. A single LokyProxy deployment is locked to one upstream LLM provider and one shared API key, forcing teams that use **OpenAI**, **Google Gemini**, and **Anthropic Claude** to run separate proxy instances or redeploy to switch providers/keys.

### Proposed Request Contract
Keep `Authorization: Bearer <PROXY_AUTH_TOKEN>` strictly for **proxy authentication** (verified with `crypto.timingSafeEqual`). Decouple the upstream provider and upstream API key per request:

#### Provider Selection (precedence order)
1. Explicit header: `X-Loky-Provider: openai | gemini | anthropic`
2. Model prefix: `openai/gpt-4o-mini`, `gemini/gemini-3.5-flash-lite`, `anthropic/claude-sonnet-4-6` (prefix is stripped before forwarding upstream)
3. Automatic model-name inference:
   - `gpt-*`, `o1*`, `o3*`, `o4*` → `openai`
   - `gemini-*` → `gemini`
   - `claude-*` → `anthropic`
4. Fallback to the server's configured `UPSTREAM_API_URL` for full backward compatibility.

Invalid `X-Loky-Provider` values fail closed with `HTTP 400` (`invalid_provider_override`).

#### Per-Request Upstream API Token (BYOK)
- Optional request header: `X-Loky-Upstream-Key: <provider_api_key>`
- Gated by a server-level flag: `ALLOW_BYOK_UPSTREAM_KEY=true|false` (defaults to `false` in hardened single-key deployments; set to `true` when multi-key flexibility is desired).
- If a client sends `X-Loky-Upstream-Key` while `ALLOW_BYOK_UPSTREAM_KEY=false`, fail closed with `HTTP 403` (`byok_disabled`).
- **Key resolution order:**
  1. `X-Loky-Upstream-Key` (only when `ALLOW_BYOK_UPSTREAM_KEY=true`)
  2. Provider-specific environment variable (`OPENAI_API_KEY`, `GEMINI_API_KEY`, `ANTHROPIC_API_KEY`)
  3. Legacy fallback `UPSTREAM_API_KEY`

If no key resolves for the selected provider, return `HTTP 401`/`503` without echoing any secret.

### Provider Adapters (`src/providers/`)

| Provider | Official Base URL (allowlisted) | Protocol Notes |
| :--- | :--- | :--- |
| `openai` | `https://api.openai.com/v1` | Native OpenAI `/chat/completions` (JSON + SSE) |
| `gemini` | `https://generativelanguage.googleapis.com/v1beta/openai` | Native OpenAI-compatible endpoint |
| `anthropic` | `https://api.anthropic.com/v1/messages` | Thin adapter translating OpenAI messages & base64 redacted `image_url` blocks to Anthropic Messages API (`x-api-key` + `anthropic-version`), and normalizing JSON & SSE `content_block_delta` chunks back into OpenAI format so `src/stream/reidentify.ts` works identically |

- **`GET /v1/models`:** accepts optional `?provider=openai|gemini|anthropic` query param or `X-Loky-Provider` + `X-Loky-Upstream-Key` headers.

#### Example Request
```bash
curl -N https://proxy.yourdomain.com/v1/chat/completions \
  -H "Authorization: Bearer ${PROXY_AUTH_TOKEN}" \
  -H "X-Loky-Provider: anthropic" \
  -H "X-Loky-Upstream-Key: ${ANTHROPIC_API_KEY}" \
  -H "X-Session-Id: case-001" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "claude-sonnet-4-6",
    "stream": true,
    "messages": [{ "role": "user", "content": "Summarize María García’s contract, DNI 12345678Z." }]
  }'
```

### Security & Threat Model Requirements
- **SSRF prevention (no arbitrary upstream URLs):** resolve provider identifiers strictly against a hardcoded server-side allowlist of official HTTPS endpoints. Never accept a raw `X-Loky-Upstream-Url` header from clients.
- **Header stripping:** strip `X-Loky-Upstream-Key`, `X-Loky-Provider`, and all `X-Loky-*` headers before forwarding upstream.
- **Zero key leakage:** never log upstream keys in Pino, never echo keys in error payloads, and never include keys in Redis session or attachment-cache keys.
- **Backward compatibility:** existing single-provider `.env` deployments (`UPSTREAM_API_URL` + `UPSTREAM_API_KEY`) keep working with zero configuration changes.

### Implementation Plan & Verification Checklist
1. Add `src/providers/registry.ts` (official allowlist + precedence resolver + BYOK gate).
2. Add `src/providers/anthropic.ts` (request/response + SSE stream adapter to OpenAI shape).
3. Wire provider selection and key resolution into `src/server.ts` for `/v1/chat/completions` and `/v1/models` with strict header stripping.
4. Update `.env.example`, `README.md`, and `SECURITY.md` with `ALLOW_BYOK_UPSTREAM_KEY` and optional `OPENAI_API_KEY` / `GEMINI_API_KEY` / `ANTHROPIC_API_KEY`.
5. Unit & integration tests:
   - Provider precedence (`X-Loky-Provider` → prefix → model inference → default).
   - SSRF allowlist rejects unknown providers (`400`).
   - BYOK disabled rejects `X-Loky-Upstream-Key` (`403`); enabled forwards key to target provider only and strips header from upstream/logs.
   - Anthropic JSON + SSE translation with split-safe placeholder re-identification.
   - Multi-provider smoke test in `test/e2e/run_e2e.mjs`.
