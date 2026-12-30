# LokyProxy Architecture

LokyProxy is an OpenAI-compatible reverse proxy (`/v1/chat/completions`) engineered to minimize personal data **before** it leaves your host for an external LLM API and restore original values on the fly as responses stream back.

## 1. Two-Layer Hybrid Pipeline

The anonymization engine ([src/engine/anonymizer.js](../src/engine/anonymizer.js)) processes every message (`content` strings, multimodal `{ type: 'text' }` parts, and `tool_calls[].function.arguments`) through two complementary layers:

### Why Two Layers
- **Layer 1 (deterministic):** exact for identifiers governed by strict formats or mathematical check digits, plus high-signal Spanish structural patterns (numbered street addresses, companies with legal suffixes, law firms/clinics).
- **Layer 2 (probabilistic, local ONNX NER):** covers unstructured free text with no fixed format (person names, organizations without legal suffixes, locations). Runs inside the Node.js process via `onnxruntime-node` on CPU — no GPU and no external network calls after model download.

### Strict Precedence Order
When character spans `[start, end)` overlap, **the higher-priority detector always wins**:

```text
IBAN > CARD > NSS > EMAIL > DNI > NIE > CIF > ADDRESS > ORG (legal suffix) > ORG (prefix) > PHONE > NER (Layer 2)
```

Examples of conflicts resolved by this hierarchy:
- An IBAN containing 9 digits starting with `6/7/8/9` is never split into a `PHONE` match.
- A full street address (`Calle de Alcalá 45, 3º B, 28014 Madrid`) is never fragmented when NER tags `Alcalá` or `Madrid` as `LOC`.
- A person followed by an organization (`María García de Despacho Legal SL`) trims the organization span to start at `Despacho`, allowing Layer 2 to tag `María García` as `PERSON`.

---

## 2. Layer 1: Deterministic Spanish Detectors (`src/detectors/es.js`)

| Detector | Algorithm / Rule | Canonical Normalization |
| :--- | :--- | :--- |
| `IBAN` | `ES` + 22 digits; ISO 13616 rearrangement (`BBAN + 1428 + check`) and `BigInt(...) % 97n === 1n` | Uppercase, no spaces/hyphens |
| `CARD` | Known network prefix/length (Visa, Mastercard, Amex, Diners, Discover) + **Luhn mod 10** | Digits only |
| `NSS` | 12 digits, valid Spanish province (`01–53` or `66`), official TGSS **mod-97** formula (`num < 10_000_000` uses `prov * 10_000_000 + num`) | 12 digits |
| `EMAIL` | Practical RFC-style regex whose lookahead permits trailing sentence periods | Lowercase |
| `DNI` | 8 digits + **mod-23** check letter (`TRWAGMYFPDXBNJZSQVHLCKE`); space separator restricted to uppercase letters to avoid false positives like `"12345678 y"` | Digits + uppercase letter |
| `NIE` | `[XYZ]` mapped to `0/1/2` + 7 digits + **mod-23** check letter | Uppercase, no hyphens |
| `CIF` | Official **AEAT** algorithm (sum of even digits + digit-sum of `odd * 2`) enforcing digit-only (`A,B,E,H`), letter-only (`N,P,Q,R,S,W`), and mixed (`C,D,F,G,J,U,V`) entity rules | Uppercase, no hyphens |
| `ADDRESS` | Spanish/Catalan street prefix + street name + **mandatory number** (or `s/n`) + optional details (`portal`, `planta`, `3º B`) + optional postal code/city | Collapsed whitespace, lowercase |
| `ORG` | **A:** capitalized legal entity ending in a Spanish suffix (`S.L.`, `S.A.`, `S.L.P.`, `C.B.`, `S.Coop.`, etc.), stripping leading stopwords (`En`, `De`, `La`). **B:** capitalized firm/clinic prefixes (`Despacho`, `Bufete`, `Gestoría`, `Clínica`, `Notaría`, etc.) without merging distinct entities joined by `y` | Collapsed whitespace, lowercase |
| `PHONE` | Optional `(+34)` / `+34` / `0034` prefix + explicit Spanish 9-digit groupings (`6/7/8/9`) with strict boundaries (avoids IPs and longer numbers) | 9 national digits |

---

## 3. Layer 2: Local ONNX NER (`src/detectors/ner.js`)

Powered by `@huggingface/transformers` on `onnxruntime-node` (CPU, `glibc`):

1. **Lazy singleton loading & cache:** downloads `NER_MODEL` with precision `NER_DTYPE` (`q8` by default, ~180 MB) into `NER_CACHE_DIR` once. Concurrent requests share a single load promise (`ensureLoaded()`).
2. **Non-blocking warmup:** when `NER_WARMUP=true`, model loading runs in the background during server boot so `/health` responds immediately while weights initialize.
3. **Overlapping chunking:** inputs longer than `1200` characters are split with `150`-character overlap (preferring paragraph/sentence boundaries) and deduplicated by highest score and span length.
4. **Token merging (`mergeNerTokens`):** supports both BIO tags (`B-PER`, `I-PER`) and pre-aggregated `entity_group` outputs, merges WordPiece (`##`) subwords, merges adjacent `B-PER` tokens, and filters by `NER_ENTITIES` and `NER_MIN_SCORE`.
5. **Offset-safe alignment (`alignEntitiesToText`):**
   - Works even when models emit `start: null, end: null` by building a flexible match pattern from token pieces.
   - Expands spans to full Unicode word boundaries (`\p{L}`) to avoid mid-word corruption.
   - Skips existing placeholder spans (`/\[[A-Z][A-Z0-9_]*_\d+\]/g`).
   - Respects `NER_ALLOWLIST`.
6. **Failure policy:**
   - `NER_FAIL_OPEN=false` *(default, GDPR-safe)*: returns HTTP `503 privacy_engine_error` if NER cannot load or run.
   - `NER_FAIL_OPEN=true`: logs a warning and temporarily degrades to Layer 1 only.

---

## 4. Multi-User Isolation, Session Consistency & TTL Vault

- **Tenant / user ID resolution (`resolveTenantId` in `src/server.js`):**
  - Checks headers in order: `X-Tenant-Id` → `X-OpenWebUI-User-Id` → `X-User-Id` → `'default'`.
  - Sanitizes safe identifiers or hashes arbitrary strings with SHA-256 (`usr-<24 hex>`).
  - Never reads or logs `X-OpenWebUI-User-Name` or `X-OpenWebUI-User-Email`.
- **Session ID resolution (`resolveSessionId` in `src/server.js`):**
  - Checks headers in order: `X-Session-Id` → `X-OpenWebUI-Chat-Id`.
  - Otherwise computes a deterministic SHA-256 digest of `tenantId + model + initial user message` (`auto-<24 hex>`), keeping multi-turn conversations consistent and isolated per user without placing PII in session keys.
- **Upstream header stripping:** outbound requests sent to the external LLM only include `content-type: application/json` and `authorization: Bearer <UPSTREAM_API_KEY>`, ensuring client/OpenWebUI identity headers are never leaked.
- **Canonical deduplication:** mappings store `forward["<TYPE>:<canonical>"] -> placeholder` and `reverse[placeholder] -> raw`. Format variants such as `12345678z` and `12.345.678-Z` share `[DNI_1]`.
- **Store abstraction (`src/store/redis.js`):**
  - Decoupled interface: `getMapping(sessionId, tenantId)`, `saveMapping(sessionId, mapping, ttl, tenantId)`, `deleteMapping(sessionId, tenantId)`, `close()`.
  - Redis key format: `lokyproxy:<tenantId>:session:<sessionId>` with `EX <SESSION_TTL_SECONDS>` (sliding TTL on every write).
  - Responses include `X-Loky-Tenant-Id` and `X-Loky-Session-Id` headers.
  - When `REDIS_URL` is unset, falls back to an in-memory `Map` with lazy expiry and periodic `.unref()` cleanup.

---

## 5. SSE Streaming Re-identification (`src/stream/reidentify.js`)

LLMs tokenize placeholders and frequently split them across separate SSE frames:

```text
data: {"choices":[{"index":0,"delta":{"content":"Holder [D"}}]}
data: {"choices":[{"index":0,"delta":{"content":"NI_"}}]}
data: {"choices":[{"index":0,"delta":{"content":"1] confirmed"}}]}
```

To restore values without corrupting frames or adding latency:
1. **`StringDecoder('utf8')`** safely reassembles multibyte UTF-8 characters (`ñ`, `á`, `€`) split across TCP chunks.
2. Complete SSE lines are parsed and routed through an independent **`createPlaceholderReplacer` per `choice.index`** (and per `tool_call.index` / `reasoning_content`).
3. **Minimal prefix buffering:** the replacer only buffers a tail starting at `[` if it is a real prefix of an active key in `reverseMap` (`[`, `[D`, `[DNI`, `[DNI_1`). Unrelated brackets such as `[note]` or `arr[0]` pass through immediately.
4. **Guaranteed flush:** pending buffers are flushed on `finish_reason !== null`, immediately before `data: [DONE]`, and on stream close.
5. Anti-buffering headers for Traefik/Nginx: `Content-Type: text/event-stream; charset=utf-8`, `Cache-Control: no-cache, no-transform`, `Connection: keep-alive`, and `X-Accel-Buffering: no`.

---

## 6. Multimodal Attachment Anonymization (`src/attachments/`)

By default (`ATTACHMENTS_MODE=anonymize`), LokyProxy inspects inline base64 attachments entirely in RAM before anything leaves the host:

1. **Inspection & Guardrails (`inspect.js`):**
   - Rejects remote `http(s)://`, `file://`, and `ftp://` URLs (`400 remote_attachment_blocked`) to prevent SSRF and unredacted bypasses.
   - Sniffs real format via **magic bytes** (`%PDF-`, PNG, JPEG, WebP, GIF, TIFF, BMP, OpenXML ZIP entries `word/document.xml` / `xl/workbook.xml`, and strict UTF-8 text).
   - Enforces `ATTACHMENT_MAX_MB`, `ATTACHMENT_MAX_PAGES`, `ATTACHMENT_MAX_COUNT`, and `MAX_BODY_MB`.
   - Neutralizes original client filenames (`documento_1.pdf`, `imagen_1.png`, etc.) so filenames containing PII are never forwarded.
   - Rejects unsupported formats (`input_audio`, unknown binaries, legacy `attachments` arrays, encrypted PDFs) fail-closed.
2. **Images — Visual Redaction (`visualRedact.js` + `ocr.js`):**
   - Applies `.rotate()` via `sharp` to materialize EXIF orientation into pixel coordinates **before** OCR and compositing.
   - Runs a lazy, serialized `tesseract.js` worker (`{ blocks: true }`) to collect word-level bounding boxes and builds a character-offset-indexed transcript.
   - Runs the hybrid anonymizer with `ocrMode: true` (enabling OCR digit-confusion normalization and contextual Spanish ID fallbacks).
   - Maps matched spans to per-line union bounding boxes with safety padding and composites opaque `#000000` rectangles labeled with white placeholders (`[DNI_1]`, `[PERSON_1]`, etc.) via SVG.
   - Re-encodes without `.withMetadata()` so EXIF/GPS/XMP/ICC tags are always stripped, even when zero text PII is found.
   - Optionally appends a concise companion note listing the placeholders so the vision LLM references them verbatim for seamless re-identification.
3. **PDFs (`extractors/pdf.js`) & Office Files (`extractors/office.js`):**
   - `extract_text` *(default)*: extracts digital text per page via `pdfjs-dist` (`useSystemFonts: true`, `isEvalSupported: false`). Pages with low text (`< 30` chars) or embedded images are rendered via `@napi-rs/canvas` and passed through local OCR, merging any OCR lines missing from the digital layer.
   - `visual_images`: renders each page to PNG and runs the visual redaction pipeline above.
   - DOCX (`mammoth`), XLSX (`exceljs`), and UTF-8 CSV/TXT/JSON/XML are extracted locally in memory and anonymized through Layers 1 & 2.
4. **Redacted-Only Session Cache (`processor.js` + `store/redis.js`):**
   - Stores only **already-redacted** attachment outputs under `lokyproxy:<tenantId>:session:<sessionId>:att:<hash>` with the session TTL, avoiding repeated OCR/PDF parsing on multi-turn follow-ups.
   - Cache keys include the effective image/PDF mode fingerprint so per-request overrides (`X-Loky-Image-Mode` / `X-Loky-Pdf-Mode`) never collide.
5. **Per-Request Header Overrides (`server.js`):**
   - Callers can override the server defaults per request with `X-Loky-Image-Mode: visual_redact | extract_text | block` and `X-Loky-Pdf-Mode: extract_text | visual_images | block`.
   - Invalid values return `400 invalid_header_override`; headers can never weaken `ATTACHMENTS_MODE=block`, `ATTACHMENT_IMAGE_MODE=block`, or `ATTACHMENT_PDF_MODE=block`, and are never forwarded upstream.
6. **Optional Stateless Python Sidecar (`docproc/` + `docprocClient.js`):**
   - When `DOCPROC_URL` is configured (default in `docker-compose.api.yml` and `docker-compose.dokploy.yml`), heavy PDF and vision tasks are delegated over internal HTTP to `docproc` with explicit container `mem_limit` and `MAX_CONCURRENCY` caps.
   - Replaces `tesseract.js`/`pdfjs-dist` with `RapidOCR` (PP-OCRv4 ONNX) and `pypdfium2` (both `Apache-2.0`), and adds non-text visual PII detection: **faces (`[FACE_n]`, YuNet ONNX with Haar fallback)**, **QR/barcodes (`[QR_n]`, `zxing-cpp`)**, and **handwritten signatures (`[SIGNATURE_n]`, Spanish label ROI cues + non-text ink clusters via OpenCV)**.
   - When `DOCPROC_URL` is unset (e.g. `yarn dev`), LokyProxy automatically falls back to its built-in Node.js OCR and PDF stack. If `docproc` is configured but unreachable, requests fail closed with HTTP `503`.
