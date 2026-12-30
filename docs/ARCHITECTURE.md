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
