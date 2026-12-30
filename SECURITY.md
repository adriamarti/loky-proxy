# Security & Privacy (GDPR)

## Implemented Design Guarantees

- **Local PII processing:** both Layer 1 (regex + mathematical validation) and Layer 2 (ONNX NER model) run locally inside the Node.js process. No unredacted data is sent to third-party services for detection.
- **PII-free logs:** structured Pino logs only record aggregated metadata (`sessionId`, `redacted` counts per entity type, `totalRedacted`, `stream`, `blockedTypes`). The original request payload is never logged.
- **Fail-closed by default:** with `NER_FAIL_OPEN=false`, if the ONNX model fails to load or run, LokyProxy returns HTTP `503` and **blocks** the outbound LLM call rather than risking an unredacted leak of names or organizations.
- **Binary attachments blocked by default:** with `BLOCK_BINARY_ATTACHMENTS=true`, images and binary files are rejected with HTTP `400` (`binary_attachment_blocked`) before reaching Redis, NER, or the upstream provider.
- **Ephemeral TTL vault:** the bidirectional placeholder mapping lives solely in private Redis (or an in-memory `Map` during local development) and expires automatically after `SESSION_TTL_SECONDS`.
- **Constant-time authentication:** `PROXY_AUTH_TOKEN` is verified with `crypto.timingSafeEqual`. `UPSTREAM_API_KEY` is never exposed in responses or error payloads.
- **PII-free session IDs:** when `X-Session-Id` is omitted, the automatic session ID is derived via SHA-256 (`auto-<24 hex>`), without exposing the prompt content.
- **Unprivileged container:** the Docker image runs as non-root (`USER node`).

---

## Threat Model & Honest Limitations

LokyProxy significantly reduces personal data exposure to external LLM providers, but **does not by itself constitute full GDPR compliance**:

1. **Probabilistic detection in free text (Layer 2):** the NER model can occasionally produce false negatives on uncommon names, companies without legal suffixes, or highly specialized jargon. That is why a fine-tuned Spanish model is planned in [docs/PHASE_3_FINETUNING.md](docs/PHASE_3_FINETUNING.md).
2. **Indirect quasi-identifiers:** descriptive text such as *"the only cardiologist in town born on..."* can still re-identify a person through context even without a name or national ID.
3. **Images and binary attachments (blocked by default):** in multimodal messages, only `{ type: 'text' }` parts are inspected. **`BLOCK_BINARY_ATTACHMENTS=true`** rejects any request containing `image_url`, `file`, `input_audio`, or `attachments` with HTTP `400` (`binary_attachment_blocked`) so photos of ID cards or scanned PDFs never leak unredacted. If explicitly disabled, binary parts pass through unmodified because OCR/visual redaction is not yet implemented. See [docs/PHASE_3_FINETUNING.md](docs/PHASE_3_FINETUNING.md) for the planned local PDF/OCR and multimodal options.
4. **External LLM provider:** the upstream provider still receives pseudonymized text. For sensitive workloads, prefer providers offering a Data Processing Agreement (DPA), zero training on API data, and EU hosting.

---

## Production Hardening Checklist

- [ ] **Enforce TLS** (HTTPS via Traefik / Let's Encrypt) in front of LokyProxy.
- [ ] **Keep Redis private** on the internal Docker network (port `6379` closed externally, password enabled).
- [ ] **Strong `PROXY_AUTH_TOKEN`** (at least 32 random bytes, e.g. `openssl rand -hex 32`) rotated periodically.
- [ ] **`DEBUG_LOG_REDACTED=false`** in production.
- [ ] **`NER_ENABLED=true`**, **`NER_FAIL_OPEN=false`**, and **`BLOCK_BINARY_ATTACHMENTS=true`** verified via `GET /health`.
- [ ] **`SESSION_TTL_SECONDS`** set to the shortest practical window (e.g. `1800`–`3600`).
- [ ] **`.env` and `.cache/`** kept out of version control (excluded in `.gitignore`).
