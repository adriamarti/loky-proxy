# Phase 3 — Fine-Tuning a Custom Spanish NER Model, ONNX Export & Document Handling

## 1. Why Fine-Tune Instead of Training from Scratch

Training a language model from scratch requires millions of documents and costly GPU clusters. By contrast, **fine-tuning** a pretrained Spanish encoder and exporting it to quantized ONNX (`q8`) delivers strong returns at low cost:

- The Phase 2 default model (`Xenova/bert-base-multilingual-cased-ner-hrl`) was trained primarily on news and Wikipedia, so it loses recall on domain text such as **Spanish contracts, legal briefs, payrolls, accounting emails, and clinical notes**.
- A fine-tuned encoder keeps the same runtime footprint (**~130–180 MB in `q8`**, **~10 ms on CPU**, no GPU) while understanding real Spanish phrasing (`Dña. Carmen`, `S.L.P.`, `expediente 2025/0412`, diagnoses, etc.).
- **Clean licensing:** starting from an Apache 2.0 / MIT base model ensures no `NC/ND` restrictions on the trained weights themselves *(note: LokyProxy's own repository license remains non-commercial unless separately licensed by the author — see [LICENSE](../LICENSE))*.

---

## 2. Base Model Candidates (Permissive Licenses)

| Base Model | License | Languages | Strengths | When to Pick |
| :--- | :--- | :--- | :--- | :--- |
| **`PlanTL-GOB-ES/roberta-base-bne`** *(MarIA)* | `Apache-2.0` | Spanish | Trained by the Barcelona Supercomputing Center on a massive Spanish corpus (BNE). Very strong on legal/administrative Spanish. | **Recommended** when Spanish is the primary language. |
| **`xlm-roberta-base`** | `MIT` | 100 languages (es, ca, gl, eu, en...) | Strong multilingual coverage in a single model. | Recommended for mixed Spanish, Catalan, and English documents. |
| **`microsoft/mdeberta-v3-base`** | `MIT` | Multilingual | Higher accuracy on long/complex spans. | Alternative when recall outweighs CPU latency. |

---

## 3. Proposed BIO Label Taxonomy

### Core (drop-in compatible with Phase 2)
- `B-PERSON` / `I-PERSON` → `[PERSON_n]` (given names, compound names, surnames, initials + surname).
- `B-ORG` / `I-ORG` → `[ORG_n]` (companies, law firms, accounting agencies, clinics, banks, insurers).
- `B-LOC` / `I-LOC` → `[LOC_n]` (cities, provinces, neighborhoods, countries when sensitive).
- `B-ADDRESS` / `I-ADDRESS` → `[ADDRESS_n]` (incomplete or informal street addresses missed by Layer 1, e.g. *"el piso de Gran Vía junto a Callao"*).

### Optional Domain Extensions
- `B-CASE_ID` / `I-CASE_ID` → `[CASE_ID_n]` (court docket numbers, medical record IDs, policy numbers).
- `B-MEDICAL` / `I-MEDICAL` → `[MEDICAL_n]` (diagnoses, conditions, sensitive treatments).
- `B-VEHICLE_PLATE` / `I-VEHICLE_PLATE` → `[VEHICLE_PLATE_n]` (license plates for insurance claims).

> Structured identifiers with mathematical check digits (`DNI`, `NIE`, `CIF`, `IBAN`, `CARD`, `NSS`, `EMAIL`, `PHONE`) **stay in Layer 1** — never delegate exact checksums to a probabilistic model.

---

## 4. Building a GDPR-Safe Dataset

**Strict rule:** never train on real unredacted personal data and never upload client documents to third-party services for labeling.

### Step 1: Golden Evaluation Set (300–500 samples, eval-only)
- Collect recurring failure patterns observed during Phase 2 testing (false negatives and false positives).
- Replace all real values with synthetic equivalents preserving the exact sentence structure.
- **Never train on this set:** use it exclusively to benchmark whether a fine-tuned model genuinely beats Phase 2.

### Step 2: Synthetic Training Dataset (5,000–20,000 samples)
Combine three sources with exact character-level spans (`start`, `end`, `label`):
1. **Spanish domain templates** (leases, legal claims, invoices, payroll notes, accounting emails, clinical summaries) populated with `Faker('es_ES')`.
2. **LLM style augmentation** using placeholders or 100% fictitious data (typos, lowercase input, abbreviations like `Dña.`, `Av.`, `c/`, chat fragments, copy-pasted tables).
3. **Permissive public NER datasets** (optional) remapped into the BIO taxonomy above.

### Step 3: Hard Negatives (crucial for low false positives)
Include examples labeled `O` for capitalized phrases that commonly trip generic NER models:
- Public institutions/statutes that do not identify a private individual: `Tribunal Supremo`, `Agencia Tributaria`, `Seguridad Social`, `Boletín Oficial del Estado`, `Ley Orgánica 3/2018`, `RGPD`, `AEPD`.
- Sentence-initial or heading words: `Objeto`, `Cláusula Primera`, `Resumen`, `Lunes`, `Enero`, `Total`.
- Software/technical names: `OpenAI`, `Gemini`, `Fastify`, `Excel`, `PDF`.

---

## 5. Training & ONNX (`q8`) Export Pipeline

Suggested standalone folder structure (`training/`), isolated from the production Node.js runtime:

```text
training/
├── requirements.txt           # transformers, datasets, seqeval, accelerate, optimum[onnxruntime], faker
├── generate_dataset.py        # Synthetic generation with exact spans -> train.jsonl / val.jsonl
├── train.py                   # AutoModelForTokenClassification fine-tuning + seqeval metrics
├── export_onnx.sh             # ONNX export + dynamic INT8 (q8) quantization
└── evaluate.py                # Head-to-head Phase 2 vs fine-tuned evaluation on golden_eval.jsonl
```

### Typical Command Workflow

```bash
# 1. Generate synthetic dataset + 90/10 train/val split
python training/generate_dataset.py --samples 12000 --out training/data

# 2. Fine-tune (Apple Silicon MPS or cloud GPU ~20-40 min, < 5 EUR)
python training/train.py \
  --base-model PlanTL-GOB-ES/roberta-base-bne \
  --train-file training/data/train.jsonl \
  --val-file training/data/val.jsonl \
  --output-dir training/artifacts/loky-ner-es

# 3. Export to ONNX & quantize to INT8 (q8) for @huggingface/transformers
optimum-cli export onnx \
  --model training/artifacts/loky-ner-es \
  --task token-classification \
  --optimize O2 \
  training/artifacts/loky-ner-es-onnx

optimum-cli onnxruntime quantize \
  --onnx_model training/artifacts/loky-ner-es-onnx \
  --avx512_vnni \
  -o training/artifacts/loky-ner-es-onnx-q8
```

### Hosting the Model
Publish the ONNX bundle (`config.json`, `tokenizer.json`, `tokenizer_config.json`, `onnx/model_quantized.onnx`) either to:
- A Hugging Face repository (e.g. `your-org/loky-ner-es-v1-ONNX`), **or**
- A local directory mounted under `NER_CACHE_DIR` for fully air-gapped operation.

---

## 6. Plug-and-Play Integration in LokyProxy

LokyProxy is already decoupled so swapping models requires minimal changes:

1. For core tags (`PERSON`, `ORG`, `LOC`, `ADDRESS`), update `.env` only:
   ```env
   NER_MODEL=your-org/loky-ner-es-v1-ONNX
   NER_DTYPE=q8
   NER_MIN_SCORE=0.70
   ```
2. If you add new tags (e.g. `MEDICAL`, `CASE_ID`, `VEHICLE_PLATE`):
   - Add mappings to `LABEL_MAP` in [src/detectors/ner.ts](../src/detectors/ner.ts).
   - Add them to `ALLOWED_NER_ENTITIES` in [src/config.ts](../src/config.ts).
   - The anonymizer engine and SSE streaming layer require **no changes** because they match the generic placeholder regex `/\[[A-Z][A-Z0-9_]*_\d+\]/g`.

> **Tokenizer check for RoBERTa (`roberta-base-bne` / `xlm-roberta-base`):** verify whether the tokenizer emits character offsets (`start`/`end`) or `Ġ`/`▁` prefixes. [src/detectors/ner.ts](../src/detectors/ner.ts) already handles `##` and `▁`; if a BPE tokenizer emits `Ġ`, add `if (word.startsWith('Ġ'))` inside `cleanPieceWord`.

---

## 7. Acceptance Criteria (Definition of Done)

Before replacing the Phase 2 model, the fine-tuned model should hit these targets on the *Golden Evaluation Set*:

- **`PERSON` F1:** `>= 0.96`
- **`ORG` F1:** `>= 0.92`
- **`ADDRESS` / `LOC` F1:** `>= 0.93`
- **Critical false negatives (PII leak rate):** `< 2%`
- **CPU p95 latency:** `< 25 ms` per typical message (< 500 tokens)
- **Quantized size (`q8`):** `<= 200 MB`

---

## 8. Document Attachments: Local PDF/OCR Extraction vs. Multimodality

LokyProxy currently **blocks images and binary files by default** (`BLOCK_BINARY_ATTACHMENTS=true`, HTTP `400` `binary_attachment_blocked`), because forwarding an unredacted ID card photo, scanned invoice, or binary PDF would expose personal data directly to the external LLM.

To support document attachments safely, there are **two complementary approaches**:

### Option A — Local PDF/DOCX Extraction + OCR in the Proxy *(CPU, recommended first)*
Converts binary documents into plain text **locally**, reusing the existing hybrid pipeline (Layer 1 + Layer 2 + fine-tuned NER):

- **Text-based documents** (digital PDF, DOCX, CSV, TXT):
  - Lightweight Node.js extraction (`pdfjs-dist` / `pdf-parse` for PDF, `mammoth` for DOCX).
  - Replaces the attachment with extracted text before running Layer 1 + Layer 2.
- **Images & scanned PDFs** (`image_url`, scanned IDs/payrolls/invoices):
  - CPU-only local OCR via **`PaddleOCR` (ONNX)**, **`tesseract.js`**, or an internal OCR Docker sidecar.
  - Two output modes:
    1. **Redacted text mode:** replace the attachment with its pseudonymized OCR transcript (`[DNI_1]`, `[PERSON_1]`, etc.) — lowest latency and token cost.
    2. **Visual redaction mode (optional):** use OCR bounding boxes to draw opaque masks over detected PII spans before forwarding the image to a vision LLM.

### Option B — Multimodality / Fine-Tuned Document Models *(LayoutLMv3 / Donut / VLM)*
When visual layout matters (multi-column payroll tables, tax forms, ID card fields, handwritten scans), plain OCR text can lose critical structural context.

- **Document encoders in ONNX** (e.g. fine-tuned `LayoutLMv3`): combine OCR text + `(x, y)` coordinates + image patches for higher accuracy on structured Spanish forms.
- **Small fine-tuned VLMs** (only if a GPU is added to the VPS): read and redact directly on images, at higher RAM, latency, and hosting cost.

| Criterion | Option A (PDF/OCR + NER) | Option B (Multimodal / LayoutLMv3 / VLM) |
| :--- | :--- | :--- |
| **Hardware** | CPU (fits existing VPS) | Slow on CPU (LayoutLMv3) or GPU (VLM) |
| **Complexity** | Low–medium (reuses Layer 1 & 2) | High (requires coordinate/image-annotated datasets) |
| **Complex table/form accuracy** | Medium (depends on OCR reading order) | Very high |
| **Recommendation** | **Build first** in Phase 3 | Evaluate later for form-heavy verticals |

---

## 9. Phase 3b — Multi-Tenant Architecture & Observability

Future architectural extensions (subject to the licensing terms in [LICENSE](../LICENSE)):
1. **True multi-tenancy:** map client API keys to `tenantId` and pass it into `store.getMapping(sessionId, tenantId)` / `saveMapping(...)` (Redis keys already follow `lokyproxy:<tenantId>:session:<sessionId>` in [src/store/redis.ts](../src/store/redis.ts)).
2. **Per-tenant policies:** configurable entity sets, `NER_ALLOWLIST`, and `UPSTREAM_API_URL` per tenant.
3. **PII-free observability:** Prometheus `/metrics` endpoint exposing Layer 1 latency, Layer 2 latency, hit counts per entity type, and upstream errors.
4. **Continuous evaluation:** CI benchmark running the *Golden Evaluation Set* on every regex or ONNX model change.
