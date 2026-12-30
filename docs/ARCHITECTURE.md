# Arquitectura de LokyProxy

LokyProxy implementa un proxy inverso compatible con OpenAI (`/v1/chat/completions`) diseñado para minimizar datos personales **antes** de que salgan hacia un proveedor de LLM externo y restaurarlos al vuelo al recibir la respuesta.

## 1. Pipeline híbrido de dos capas

El núcleo de anonimización ([src/engine/anonymizer.js](../src/engine/anonymizer.js)) ejecuta dos capas complementarias en cada mensaje (`content` string, partes `{ type: 'text' }` multimodales y `tool_calls[].function.arguments`):

### Por qué dos capas
- **Capa 1 (determinista):** infalible con identificadores sujetos a formato o dígito de control matemático, además de patrones estructurales muy claros en España (direcciones numeradas, razones sociales con sufijo legal, despachos/clínicas).
- **Capa 2 (probabilística, NER en ONNX local):** cubre texto libre sin patrón fijo (nombres y apellidos, empresas sin sufijo legal, localidades). Corre dentro del mismo proceso Node.js usando `onnxruntime-node` en CPU, sin GPU y sin llamadas a terceros.

### Orden estricto de precedencia
Ante cualquier solapamiento de caracteres `[start, end)`, **siempre gana el detector de mayor prioridad**:

```text
IBAN > CARD > NSS > EMAIL > DNI > NIE > CIF > ADDRESS > ORG (sufijo legal) > ORG (prefijo) > PHONE > NER (Capa 2)
```

Ejemplos de conflictos que esta jerarquía evita:
- Un IBAN que contiene 9 dígitos empezando por `6/7/8/9` no se trocea como `PHONE`.
- Una dirección completa (`Calle de Alcalá 45, 3º B, 28014 Madrid`) no se fragmenta cuando NER detecta `Alcalá` o `Madrid` como `LOC`.
- Una persona seguida de organización (`María García de Despacho Legal SL`) recorta la entidad antes de `Despacho`, dejando que Capa 2 detecte a `María García` como `PERSON`.

---

## 2. Capa 1: Detectores deterministas (`src/detectors/es.js`)

| Detector | Algoritmo / regla | Normalización canónica |
| :--- | :--- | :--- |
| `IBAN` | `ES` + 22 dígitos; reordenamiento ISO 13616 (`BBAN + 1428 + check`) y `BigInt(...) % 97n === 1n` | Mayúsculas sin espacios/guiones |
| `CARD` | Prefijo/longitud de red conocida (Visa, Mastercard, Amex, Diners, Discover) + **Luhn mod 10** | Solo dígitos |
| `NSS` | 12 dígitos, provincia válida (`01–53` o `66`) y fórmula oficial TGSS **mod 97** (`num < 10_000_000` usa `prov * 10_000_000 + num`) | 12 dígitos |
| `EMAIL` | Regex RFC práctica con lookahead que admite punto final de frase | Minúsculas |
| `DNI` | 8 dígitos + letra de control **módulo 23** (`TRWAGMYFPDXBNJZSQVHLCKE`); espacio previo solo con letra mayúscula para evitar falsos positivos como `"12345678 y"` | Dígitos + mayúscula |
| `NIE` | `[XYZ]` mapeado a `0/1/2` + 7 dígitos + letra de control **módulo 23** | Mayúsculas sin guiones |
| `CIF` | Algoritmo oficial **AEAT** (suma pares + dígitos de `impar * 2`) respetando grupos solo dígito (`A,B,E,H`), solo letra (`N,P,Q,R,S,W`) o mixto (`C,D,F,G,J,U,V`) | Mayúsculas sin guiones |
| `ADDRESS` | Prefijo de vía español/catalán + nombre + **número obligatorio** (o `s/n`) + detalles opcionales (`portal`, `planta`, `3º B`) + CP/ciudad opcional | Espacios normalizados en minúsculas |
| `ORG` | **A:** razón social en mayúsculas con sufijo legal (`S.L.`, `S.A.`, `S.L.P.`, `C.B.`, `S.Coop.`, etc.), recortando stopwords iniciales (`En`, `De`, `La`). **B:** prefijos (`Despacho`, `Bufete`, `Gestoría`, `Clínica`, `Notaría`, etc.) seguidos de palabras capitalizadas sin fusionar entidades unidas por `y` | Espacios normalizados en minúsculas |
| `PHONE` | Prefijo opcional `(+34)` / `+34` / `0034` + agrupaciones españolas de 9 dígitos (`6/7/8/9`) con fronteras estrictas (evita IPs y números largos) | 9 dígitos nacionales |

---

## 3. Capa 2: NER local en ONNX (`src/detectors/ner.js`)

Usa `@huggingface/transformers` sobre `onnxruntime-node` (CPU, `glibc`):

1. **Carga y caché:** descarga una sola vez el modelo indicado en `NER_MODEL` con precisión `NER_DTYPE` (`q8` por defecto, ~180 MB) dentro de `NER_CACHE_DIR`. Las llamadas concurrentes comparten una única promesa de carga (`ensureLoaded()`).
2. **Warmup no bloqueante:** si `NER_WARMUP=true`, la precarga arranca en segundo plano al iniciar Fastify para que `/health` responda al instante mientras se prepara el modelo.
3. **Chunking con solapamiento:** textos de más de `1200` caracteres se dividen en ventanas con `150` caracteres de solapamiento (cortando preferiblemente en saltos de párrafo o frase) y después se deduplican los spans solapados conservando mayor puntuación y longitud.
4. **Fusión de tokens (`mergeNerTokens`):** soporta salida BIO (`B-PER`, `I-PER`) y salida agrupada (`entity_group`), une subwords WordPiece (`##`), agrupa tokens `B-PER` consecutivos y filtra por `NER_ENTITIES` y `NER_MIN_SCORE`.
5. **Alineación segura (`alignEntitiesToText`):**
   - Funciona incluso cuando el modelo devuelve `start: null, end: null`, reconstruyendo un regex flexible desde los tokens.
   - Expande automáticamente a límites de palabra Unicode (`\p{L}`) para evitar mutilaciones parciales (ej. `[PERSON_1]cía`).
   - Ignora coincidencias dentro de placeholders existentes (`/\[[A-Z][A-Z0-9_]*_\d+\]/g`).
   - Omite cualquier término incluido en `NER_ALLOWLIST`.
6. **Política de fallos:**
   - `NER_FAIL_OPEN=false` *(default, RGPD-safe)*: responde `503 privacy_engine_error` si NER no puede cargarse o ejecutarse.
   - `NER_FAIL_OPEN=true`: registra un warning y degrada temporalmente a Capa 1.

---

## 4. Consistencia de sesión y bóveda temporal

- **Identificador de sesión (`resolveSessionId` en `src/server.js`):**
  - Si el cliente envía `X-Session-Id`, se sanea (o se hashea si contiene caracteres no seguros).
  - Si no lo envía, se calcula un SHA-256 determinista del `model` + primer mensaje de usuario (`auto-<24 hex>`), de forma que una conversación multi-turno mantiene el mismo diccionario `[DNI_1]` / `[PERSON_1]` sin guardar PII en la clave de sesión.
- **Deduplicación canónica:** el diccionario guarda `forward["<TIPO>:<canonical>"] -> placeholder` y `reverse[placeholder] -> raw`. Variantes como `12345678z` y `12.345.678-Z` comparten `[DNI_1]`.
- **Almacén (`src/store/redis.js`):**
  - Interfaz desacoplada: `getMapping(sessionId, tenantId)`, `saveMapping(sessionId, mapping, ttl, tenantId)`, `deleteMapping(sessionId, tenantId)`, `close()`.
  - Clave en Redis: `lokyproxy:<tenantId>:session:<sessionId>` con `EX <SESSION_TTL_SECONDS>` (TTL deslizante en cada guardado).
  - Si `REDIS_URL` no está definida, usa un `Map` en memoria con expiración en lectura y barrido periódico con `.unref()`.

---

## 5. Re-identificación en Streaming SSE (`src/stream/reidentify.js`)

Los proveedores de LLM tokenizan los placeholders y suelen partirlos entre eventos SSE distintos:

```text
data: {"choices":[{"index":0,"delta":{"content":"Titular [D"}}]}
data: {"choices":[{"index":0,"delta":{"content":"NI_"}}]}
data: {"choices":[{"index":0,"delta":{"content":"1] confirmado"}}]}
```

Para sustituirlos sin corrupción ni latencia artificial:
1. **`StringDecoder('utf8')`** reconstruye caracteres multibyte (`ñ`, `á`, `€`) aunque un chunk TCP parta una secuencia UTF-8.
2. El stream agrupa líneas SSE completas y mantiene un **`createPlaceholderReplacer` independiente por `choice.index`** (y por `tool_call.index` / `reasoning_content`).
3. **Búfer mínimo por prefijo real:** el replacer solo retiene un sufijo desde el último `[` si coincide con el prefijo de alguna clave activa en `reverseMap` (`[`, `[D`, `[DNI`, `[DNI_1`). Corchetes normales como `[nota]` o `arr[0]` se emiten al instante.
4. **Vaciado garantizado (`flush()`):** cuando llega `finish_reason !== null`, antes de emitir `data: [DONE]` o al cerrarse el stream, se libera cualquier carácter pendiente sin perder texto.
5. Cabeceras anti-buffering para Traefik/Nginx: `Content-Type: text/event-stream; charset=utf-8`, `Cache-Control: no-cache, no-transform`, `Connection: keep-alive` y `X-Accel-Buffering: no`.
