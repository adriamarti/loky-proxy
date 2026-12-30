# Security & Privacy (GDPR)

## Implemented Design Guarantees

- **Local PII processing:** both Layer 1 (regex + mathematical validation) and Layer 2 (ONNX NER model) run locally inside the Node.js process. No unredacted data is sent to third-party services for detection.
- **PII-free logs:** structured Pino logs only record aggregated metadata (`sessionId`, `redacted` counts per entity type, `totalRedacted`, `stream`, `blockedTypes`). The original request payload is never logged.
- **Fail-closed by default:** with `NER_FAIL_OPEN=false`, if the ONNX model fails to load or run, LokyProxy returns HTTP `503` and **blocks** the outbound LLM call rather than risking an unredacted leak of names or organizations. Attachment processing is likewise fail-closed: encrypted PDFs, remote URLs, unsupported binary types, `input_audio`, or OCR failures are rejected instead of forwarded unredacted.
- **RAM-only multimodal processing & metadata stripping:** attachments are decoded, OCR'd, extracted, and visually redacted entirely in memory (`Buffer`), without writing raw files to disk. Images are re-encoded without EXIF/GPS/XMP/ICC metadata, original filenames are neutralized (`documento_1.pdf`, `imagen_1.png`), and the session cache stores **only already-redacted outputs**.
- **Binary blocking option:** setting `ATTACHMENTS_MODE=block` (or legacy `BLOCK_BINARY_ATTACHMENTS=true`) rejects all images and binary files with HTTP `400` (`binary_attachment_blocked`).
- **Ephemeral TTL vault:** the bidirectional placeholder mapping lives solely in private Redis (or an in-memory `Map` during local development) and expires automatically after `SESSION_TTL_SECONDS`.
- **Constant-time authentication:** `PROXY_AUTH_TOKEN` is verified with `crypto.timingSafeEqual`. `UPSTREAM_API_KEY` is never exposed in responses or error payloads.
- **PII-free session IDs:** when `X-Session-Id` is omitted, the automatic session ID is derived via SHA-256 (`auto-<24 hex>`), without exposing the prompt content.
- **Unprivileged containers:** both Docker images run as non-root (`USER node` for `lokyproxy`, `USER appuser` for the optional `docproc` sidecar). When `docproc` is deployed, keep it on the internal Docker network only and set `DOCPROC_AUTH_TOKEN` for shared Bearer authentication.

---

## Threat Model & Honest Limitations

LokyProxy significantly reduces personal data exposure to external LLM providers, but **does not by itself constitute full GDPR compliance**:

1. **Probabilistic detection in free text (Layer 2):** the NER model can occasionally produce false negatives on uncommon names, companies without legal suffixes, or highly specialized jargon. That is why a fine-tuned Spanish model is planned in [docs/PHASE_3_FINETUNING.md](docs/PHASE_3_FINETUNING.md).
2. **Indirect quasi-identifiers:** descriptive text such as *"the only cardiologist in town born on..."* can still re-identify a person through context even without a name or national ID.
3. **Visual redaction limitations (text vs. faces/QR/signatures):** in `ATTACHMENT_IMAGE_MODE=visual_redact` (the default), LokyProxy strips EXIF/GPS/XMP/ICC metadata and draws opaque labeled boxes over detected text PII. When the optional **`docproc` Python sidecar** is enabled (`DOCPROC_URL`), it also detects and masks **faces (`[FACE_n]`)**, **QR/barcodes (`[QR_n]`)**, and **handwritten signatures (`[SIGNATURE_n]`)**. However, **face and signature detection are probabilistic** (faint/overlapping ink or heavily rotated faces can occasionally be missed). For strict zero-pixel guarantees on signed contracts or ID card photos, use `extract_text` (default for PDFs) or `block`. Audio (`input_audio`) is blocked fail-closed because local transcription is not yet included.
4. **External LLM provider:** the upstream provider still receives pseudonymized text. For sensitive workloads, prefer providers offering a Data Processing Agreement (DPA), zero training on API data, and EU hosting.

---

## Production Hardening Checklist

- [ ] **Enforce TLS** (HTTPS via Traefik / Let's Encrypt) in front of LokyProxy.
- [ ] **Keep Redis private** on the internal Docker network (port `6379` closed externally, password enabled).
- [ ] **Strong `PROXY_AUTH_TOKEN`** (at least 32 random bytes, e.g. `openssl rand -hex 32`) rotated periodically.
- [ ] **`DEBUG_LOG_REDACTED=false`** in production.
- [ ] **`NER_ENABLED=true`**, **`NER_FAIL_OPEN=false`**, **`ATTACHMENTS_MODE=anonymize`** *(or `block`)*, **`ATTACHMENT_ALLOW_REMOTE_URLS=false`**, and either **`attachments.engine === "docproc"`** *(with `docproc` kept internal and `DOCPROC_AUTH_TOKEN` set)* or **`OCR_ENABLED=true`** verified via `GET /health`.
- [ ] **`SESSION_TTL_SECONDS`** set to the shortest practical window (e.g. `1800`–`3600`).
- [ ] **`.env` and `.cache/`** kept out of version control (excluded in `.gitignore`).
