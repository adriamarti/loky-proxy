# Fase 3 — Fine-tuning de NER español propio y exportación a ONNX

## 1. Por qué hacer fine-tuning (y por qué no entrenar desde cero)

Entrenar un modelo de lenguaje desde cero requiere millones de documentos y presupuestos de GPU elevados. En cambio, hacer ***fine-tuning*** de un *encoder* español preentrenado y exportarlo a ONNX cuantizado (`q8`) tiene un retorno excelente:

- El modelo actual de Fase 2 (`Xenova/bert-base-multilingual-cased-ner-hrl`) fue entrenado principalmente con noticias y Wikipedia, por lo que pierde precisión en textos de **despachos de abogados, gestorías, asesorías y clínicas en España**.
- Un *encoder* afinado sobre nuestro dominio mantiene el mismo footprint (**~130–180 MB en `q8`**, **~10 ms en CPU**, sin GPU), pero entiende el contexto español real (`Dña. Carmen`, `S.L.P.`, `expediente 2025/0412`, `diagnóstico`, etc.).
- **Propiedad y licencia limpia:** al partir de un modelo base con licencia permisiva (Apache 2.0 / MIT), los pesos resultantes son aptos para uso comercial en PYMES sin restricciones `NC/ND`.

---

## 2. Selección del modelo base (licencias comerciales libres)

| Modelo base | Licencia | Idiomas | Ventajas | Cuándo elegirlo |
| :--- | :--- | :--- | :--- | :--- |
| **`PlanTL-GOB-ES/roberta-base-bne`** *(MarIA)* | `Apache-2.0` | Español | Entrenado por el Barcelona Supercomputing Center con corpus masivo en español (BNE). Excelente en texto legal/administrativo español. | **Recomendado** si el foco principal es España (castellano). |
| **`xlm-roberta-base`** | `MIT` | 100 idiomas (es, ca, gl, eu, en...) | Muy buen soporte multilingüe en una sola instancia. | Recomendado si gestionas documentos mezclando castellano, catalán e inglés. |
| **`microsoft/mdeberta-v3-base`** | `MIT` | Multilingüe | Mayor precisión en *spans* complejos/largos. | Alternativa si priorizas precisión sobre latencia (algo más lento en CPU). |

---

## 3. Taxonomía de etiquetas BIO propuesta

### Núcleo (compatible sin cambios con Fase 2)
- `B-PERSON` / `I-PERSON` → `[PERSON_n]` (nombres, apellidos, nombres compuestos, iniciales + apellido).
- `B-ORG` / `I-ORG` → `[ORG_n]` (empresas, despachos, gestorías, clínicas, bancos, mutuas, aseguradoras privadas).
- `B-LOC` / `I-LOC` → `[LOC_n]` (ciudades, provincias, barrios, países cuando aplique).
- `B-ADDRESS` / `I-ADDRESS` → `[ADDRESS_n]` (direcciones incompletas o sin formato estándar que Capa 1 no captura, ej. *"el piso de Gran Vía junto a Callao"*).

### Extensiones opcionales para vertical PYME
- `B-CASE_ID` / `I-CASE_ID` → `[CASE_ID_n]` (números de expediente judicial, autos, historias clínicas, pólizas).
- `B-MEDICAL` / `I-MEDICAL` → `[MEDICAL_n]` (diagnósticos, patologías, medicamentos sensibles en clínicas).
- `B-VEHICLE_PLATE` / `I-VEHICLE_PLATE` → `[VEHICLE_PLATE_n]` (matrículas en peritajes/seguros).

> Los identificadores estructurados con validación matemática (`DNI`, `NIE`, `CIF`, `IBAN`, `CARD`, `NSS`, `EMAIL`, `PHONE`) **siguen en Capa 1** — no conviene delegar un checksum exacto a una red probabilística.

---

## 4. Construcción del dataset (RGPD-by-design)

**Regla estricta:** nunca entrenar con datos personales reales sin anonimizar ni subir documentos de clientes a terceros para etiquetarlos.

### Paso 1: *Golden Evaluation Set* (300–500 ejemplos, solo evaluación)
- Recoge errores reales observados durante el uso de Fase 2 (falsos negativos y falsos positivos).
- Sustituye todos los datos reales por datos ficticios equivalentes manteniendo la misma estructura sintáctica.
- **No uses este conjunto en entrenamiento:** sirve para medir con objetividad si el modelo nuevo mejora de verdad a Fase 2.

### Paso 2: Dataset sintético de entrenamiento (5.000–20.000 ejemplos)
Combina tres fuentes con etiquetas exactas a nivel de carácter (`start`, `end`, `label`):
1. **Plantillas de dominio español** (demandas, contratos de arrendamiento, facturas, correos de gestoría, nóminas, informes médicos) rellenadas con `Faker('es_ES')`.
2. **Variación de estilo con LLM** usando *placeholders* o datos 100% inventados (párrafos con faltas de ortografía, minúsculas, abreviaturas tipo `Dña.`, `Av.`, `c/`, listas de WhatsApp/email y tablas copiadas).
3. **Dataset público de apoyo** (opcional) con licencia comercial compatible, remapeado a la taxonomía BIO anterior.

### Paso 3: *Hard Negatives* (clave para evitar falsos positivos)
Incluye ejemplos etiquetados como `O` de expresiones que suelen confundir a modelos NER genéricos:
- Instituciones/leyes públicas que **no** identifican a una persona: `Tribunal Supremo`, `Agencia Tributaria`, `Seguridad Social`, `Boletín Oficial del Estado`, `Ley Orgánica 3/2018`, `RGPD`, `AEPD`.
- Palabras capitalizadas tras punto o encabezados: `Objeto`, `Cláusula Primera`, `Resumen`, `Lunes`, `Enero`, `Total`.
- Conceptos técnicos/software: `OpenAI`, `Gemini`, `Fastify`, `Excel`, `PDF`.

---

## 5. Pipeline de entrenamiento y exportación a ONNX (`q8`)

Estructura sugerida para crear una carpeta `training/` en Fase 3 (separada del runtime Node.js de producción):

```text
training/
├── requirements.txt           # transformers, datasets, seqeval, accelerate, optimum[onnxruntime], faker
├── generate_dataset.py        # Generación sintética con spans exactos -> train.jsonl / val.jsonl
├── train.py                   # Fine-tuning AutoModelForTokenClassification + evaluación seqeval
├── export_onnx.sh             # Exportación ONNX + cuantización dinámica INT8 (q8)
└── evaluate.py                # Comparativa directa Fase 2 vs modelo nuevo sobre golden_eval.jsonl
```

### Flujo de comandos típico

```bash
# 1. Generar dataset sintético + partición train/val (90/10)
python training/generate_dataset.py --samples 12000 --out training/data

# 2. Entrenamiento (Apple Silicon MPS o GPU cloud ~20-40 min, < 5 EUR)
python training/train.py \
  --base-model PlanTL-GOB-ES/roberta-base-bne \
  --train-file training/data/train.jsonl \
  --val-file training/data/val.jsonl \
  --output-dir training/artifacts/loky-ner-es

# 3. Exportar a ONNX y cuantizar a INT8 (q8) compatible con @huggingface/transformers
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

### Publicación del modelo
Sube el contenido ONNX resultante (formato compatible con Transformers.js: `config.json`, `tokenizer.json`, `tokenizer_config.json`, `onnx/model_quantized.onnx`) a:
- Un repositorio privado o público en Hugging Face (ej. `tu-org/loky-ner-es-v1-ONNX`), **o**
- Una ruta local dentro de tu VPS montada en `NER_CACHE_DIR` para despliegue 100% air-gapped.

---

## 6. Integración plug-and-play en LokyProxy

LokyProxy ya está desacoplado para cambiar de modelo **sin reescribir el proxy**:

1. Si usas las etiquetas núcleo (`PERSON`, `ORG`, `LOC`, `ADDRESS`), solo actualiza `.env`:
   ```env
   NER_MODEL=tu-org/loky-ner-es-v1-ONNX
   NER_DTYPE=q8
   NER_MIN_SCORE=0.70
   ```
2. Si añades nuevas etiquetas (ej. `MEDICAL`, `CASE_ID`, `VEHICLE_PLATE`):
   - Añádelas a `LABEL_MAP` en [src/detectors/ner.js](../src/detectors/ner.js).
   - Añádelas a `ALLOWED_NER_ENTITIES` en [src/config.js](../src/config.js).
   - El motor de anonimización y el stream SSE **no requieren cambios**, ya que usan la regex genérica `/\[[A-Z][A-Z0-9_]*_\d+\]/g`.

> **Verificación crítica al cambiar a RoBERTa (`roberta-base-bne` / `xlm-roberta-base`):** comprueba que el tokenizer emite offsets (`start`/`end`) o prefijos `Ġ`/`▁`. En [src/detectors/ner.js](../src/detectors/ner.js) ya se gestionan `##` y `▁`; si usas un modelo BPE tipo GPT/RoBERTa que devuelva `Ġ`, añade `if (word.startsWith('Ġ'))` en `cleanPieceWord`.

---

## 7. Criterios de aceptación (Definition of Done)

Para sustituir el modelo de Fase 2 en producción, el nuevo modelo debe cumplir en el *Golden Evaluation Set*:

- **F1 `PERSON`:** `>= 0.96`
- **F1 `ORG`:** `>= 0.92`
- **F1 `ADDRESS` / `LOC`:** `>= 0.93`
- **Falsos negativos críticos (fuga de PII):** `< 2%`
- **Latencia p95 en CPU:** `< 25 ms` por mensaje típico (< 500 tokens)
- **Tamaño cuantizado (`q8`):** `<= 200 MB`

---

## 8. Documentos adjuntos: Extracción PDF/OCR local vs Multimodalidad

Actualmente LokyProxy **bloquea por defecto** imágenes y archivos binarios (`BLOCK_BINARY_ATTACHMENTS=true`, HTTP `400` `binary_attachment_blocked`) porque enviar una foto de un DNI, una factura escaneada o un PDF binario sin procesar expondría datos personales directamente al LLM externo.

Para soportar adjuntos de forma segura en la siguiente iteración existen **dos enfoques complementarios**:

### Opción A — Extracción local PDF/DOCX + OCR en el proxy *(CPU, recomendada como primer paso)*
Convierte cualquier documento binario a texto plano **en local**, reutilizando sin cambios el pipeline híbrido (Capa 1 + Capa 2 + modelo NER afinado):

- **Documentos con capa de texto** (PDF digital, DOCX, CSV, TXT):
  - Extracción ligera en Node.js (`pdfjs-dist` / `pdf-parse` para PDF, `mammoth` para DOCX).
  - El texto extraído se sustituye en el mensaje antes de pasar por Capa 1 + Capa 2.
- **Imágenes y PDFs escaneados** (`image_url`, escaneos de DNI/nóminas/facturas):
  - OCR local sin GPU mediante **`PaddleOCR` (ONNX)**, **`tesseract.js`** o un *sidecar* OCR interno en Docker.
  - Dos modos de salida:
    1. **Texto anonimizado:** reemplazar el adjunto por su transcripción OCR ya pseudonimizada (`[DNI_1]`, `[PERSON_1]`, etc.) — mínima latencia y coste en tokens.
    2. **Redacción visual (opcional):** usar las *bounding boxes* del OCR para pintar rectángulos opacos sobre los datos detectados antes de reenviar la imagen al LLM.

### Opción B — Multimodalidad / modelos documentales afinados *(LayoutLMv3 / Donut / VLM)*
Cuando la posición visual del dato es crítica (tablas complejas de nóminas, modelos fiscales AEAT, facturas multi-columna o formularios manuscritos), el texto plano del OCR puede perder contexto.

- **Modelos documentales en ONNX** (`LayoutLMv3` o similares con *fine-tuning* sobre documentos españoles sintéticos): combinan texto OCR + coordenadas `(x, y)` + parches de imagen para clasificar campos clave con mucha mayor precisión.
- **VLMs pequeños afinados** (solo si se incorpora GPU en el VPS): capaces de leer y anonimizar directamente sobre la imagen, pero con un coste notablemente mayor de RAM, latencia y despliegue.

| Criterio | Opción A (PDF/OCR + NER) | Opción B (Multimodal / LayoutLMv3 / VLM) |
| :--- | :--- | :--- |
| **Hardware** | CPU (compatible con VPS actual en Hetzner) | CPU lenta (LayoutLMv3) o GPU (VLM) |
| **Complejidad** | Baja–media (reutiliza Capa 1 y Capa 2) | Alta (dataset anotado con coordenadas/imágenes) |
| **Precisión en tablas/formularios** | Media (depende del orden del OCR) | Muy alta |
| **Recomendación** | **Implementar primero** en Fase 3 | Evaluar después para verticales con formularios complejos |

---

## 9. Fase 3b — Evolución a multi-tenant / SaaS para PYMES

Una vez validado el modelo propio, los siguientes pasos naturales de producto son:
1. **Multi-tenant real:** mapear API keys de cliente a `tenantId` y pasarlo a `store.getMapping(sessionId, tenantId)` / `saveMapping(...)` (la clave `lokyproxy:<tenantId>:session:<sessionId>` ya está implementada en [src/store/redis.js](../src/store/redis.js)).
2. **Políticas por cliente:** permitir configurar qué entidades redactar, `NER_ALLOWLIST` y `UPSTREAM_API_URL` por tenant.
3. **Observabilidad sin PII:** endpoint `/metrics` (Prometheus) con latencia de Capa 1, latencia de Capa 2, tasa de hits por tipo de entidad y errores upstream.
4. **Evaluación continua:** script automático en CI que ejecute el *Golden Evaluation Set* en cada actualización de regex o de pesos ONNX.
