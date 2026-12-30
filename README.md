# LokyProxy

Proxy HTTP ligero en **Node.js (ESM)** compatible con el endpoint estándar `/v1/chat/completions` (formato OpenAI) sobre **Fastify**. Pseudonimiza datos personales en España **en local / VPS europeo** antes de enviarlos a una API de LLM externa y re-identifica las respuestas en tiempo real (JSON y *streaming* SSE sin cortar etiquetas).

Orientado a minimización de datos bajo el **RGPD** y las orientaciones de la **AEPD**.

> [!IMPORTANT]
> **Uso estrictamente no comercial, local e individual.** Este código fuente **no puede utilizarse con fines comerciales** ni ofrecerse como servicio (de pago o gratuito) a terceros. Consulta los términos completos en [LICENSE](LICENSE).

```mermaid
flowchart LR
    Client["Cliente OpenAI\n(Jan / LibreChat / curl)"] -->|POST /v1/chat/completions\nBearer token| Server["Fastify Server\nsrc/server.js"]
    Server --> L1["Capa 1 (determinista)\nsrc/detectors/es.js"]
    Server --> L2["Capa 2 (ONNX CPU local)\nsrc/detectors/ner.js"]
    L1 --> Merge["Fusión híbrida\n(Capa 1 tiene prioridad)"]
    L2 --> Merge
    Merge <--> Store["Bóveda de sesión (TTL)\nsrc/store/redis.js\n(ioredis o Map en memoria)"]
    Server -->|Payload pseudonimizado| LLM["LLM Externo\n(OpenAI / Gemini / Mistral)"]
    LLM -->|JSON o SSE| ReId["Re-identificación al vuelo\nsrc/stream/reidentify.js"]
    ReId -->|Respuesta re-identificada| Client
```

## Estado y hoja de ruta

| Fase | Estado | Alcance |
| :--- | :--- | :--- |
| **Fase 1 (MVP)** | Completada | Proxy Fastify compatible con OpenAI, Capa 1 básica (DNI, NIE, CIF, IBAN, teléfono, email), Redis con TTL + fallback en memoria, streaming SSE sin cortar placeholders y Dockerfile. |
| **Fase 2 (Híbrido)** | Completada | Capa 1 ampliada (`CARD` Luhn, `NSS` TGSS, `ADDRESS`, `ORG` razones sociales/despachos/clínicas) + Capa 2 **NER local en ONNX sin GPU** (`Xenova/bert-base-multilingual-cased-ner-hrl`, `q8`, `~9–14 ms` en CPU), fail-closed `503`, `Dockerfile` sobre `node:22-slim`. |
| **Fase 3 (Fine-tuning y documentos)** | Próxima | *Fine-tuning* de un encoder español (`PlanTL-GOB-ES/roberta-base-bne` / `xlm-roberta-base`) exportado a ONNX `q8`, **extracción local PDF/OCR (o modelos documentales multimodales)** para sustituir el bloqueo actual de binarios y base multi-tenant para PYMES. Ver [docs/FASE_3_FINETUNING.md](docs/FASE_3_FINETUNING.md). |

---

## Entidades detectadas

| Etiqueta | Capa | Qué detecta / validación | Placeholder |
| :--- | :--- | :--- | :--- |
| `IBAN` | Capa 1 | IBAN español (`ES...`) con validación **módulo 97** (`BigInt`) | `[IBAN_1]` |
| `CARD` | Capa 1 | Tarjetas bancarias (Visa, Mastercard, Amex, Diners, Discover) + **Luhn mod 10** | `[CARD_1]` |
| `NSS` | Capa 1 | Número de Seguridad Social español (provincia válida + fórmula **TGSS mod 97**) | `[NSS_1]` |
| `EMAIL` | Capa 1 | Correos electrónicos (admite puntuación final de frase) | `[EMAIL_1]` |
| `DNI` | Capa 1 | DNI español (8 dígitos + letra de control **módulo 23**) | `[DNI_1]` |
| `NIE` | Capa 1 | NIE español (`X/Y/Z` + 7 dígitos + letra de control **módulo 23**) | `[NIE_1]` |
| `CIF` | Capa 1 | CIF español (algoritmo oficial **AEAT** por los 3 grupos de entidad) | `[CIF_1]` |
| `ADDRESS` | Capa 1 | Direcciones postales españolas/catalanas (tipo de vía + número obligatorio + detalles/CP opcionales) | `[ADDRESS_1]` |
| `ORG` | Capa 1 + 2 | Razones sociales (`S.L.`, `S.A.`, `S.L.P.`, `C.B.`, etc.), prefijos (`Despacho`, `Clínica`, `Gestoría`, etc.) y organizaciones detectadas por NER | `[ORG_1]` |
| `PHONE` | Capa 1 | Teléfonos españoles (`+34`, `(+34)`, `0034`, móviles `6/7`, fijos `8/9`) | `[PHONE_1]` |
| `PERSON` | Capa 2 (ONNX) | Nombres propios y apellidos en texto libre | `[PERSON_1]` |
| `LOC` | Capa 2 (ONNX) | Ciudades, regiones y ubicaciones en texto libre | `[LOC_1]` |

---

## Estructura del proyecto

```text
loky-proxy/
├── src/
│   ├── server.js              # Servidor Fastify, auth Bearer, /health, /v1/models y /v1/chat/completions
│   ├── config.js              # Lectura y validación de variables de entorno (incluye NER_*)
│   ├── detectors/
│   │   ├── es.js              # Capa 1: DNI, NIE, CIF, IBAN, CARD, NSS, ADDRESS, ORG, PHONE, EMAIL
│   │   └── ner.js             # Capa 2: NER local ONNX con @huggingface/transformers
│   ├── engine/
│   │   └── anonymizer.js      # Fusión híbrida Capa 1 + Capa 2 y des-anonimización
│   ├── store/
│   │   └── redis.js           # Bóveda de sesión (ioredis con TTL o fallback en memoria)
│   └── stream/
│       └── reidentify.js      # Transform stream SSE con búfer por frame y soporte UTF-8
├── test/                      # Suites automatizadas con node:test (39 tests)
├── docs/
│   ├── ARCHITECTURE.md        # Diseño técnico interno del pipeline híbrido y SSE
│   ├── DEPLOYMENT_DOKPLOY.md  # Guía paso a paso de despliegue en VPS con Dokploy
│   └── FASE_3_FINETUNING.md   # Hoja de ruta técnica para fine-tuning de NER español + ONNX
├── SECURITY.md                # Política de seguridad, modelo de amenazas y checklist RGPD
├── LICENSE                    # Licencia de uso personal, local y no comercial
├── .env.example
├── .dockerignore
├── .gitignore
├── Dockerfile                 # node:22-slim (glibc) para onnxruntime-node
└── package.json
```

---

## Inicio rápido en local

### Requisitos
- **Node.js** `>=20` (probado en `v22`)
- **Yarn**
- **Redis** *(opcional en local: si se deja `REDIS_URL` vacío, se usa un `Map` en memoria con TTL)*

### Instalación y arranque

```bash
git clone https://github.com/adriamarti/loky-proxy.git
cd loky-proxy
yarn install
cp .env.example .env
# Edita .env con PROXY_AUTH_TOKEN y UPSTREAM_API_KEY
yarn dev
```

La primera vez que arranque con `NER_ENABLED=true`, descargará los pesos cuantizados (`q8`, ~180 MB) de `Xenova/bert-base-multilingual-cased-ner-hrl` en `NER_CACHE_DIR` (por defecto `.cache/models`). En arranques posteriores corre 100% offline.

### Probar en local con Google Gemini

Puedes usar la capa oficial compatible con OpenAI de Google AI Studio sin tocar el código:

```env
PORT=3000
NODE_ENV=development
PROXY_AUTH_TOKEN=test-local-123
UPSTREAM_API_URL=https://generativelanguage.googleapis.com/v1beta/openai
UPSTREAM_API_KEY=AIza...tu_clave_de_google_ai_studio
REDIS_URL=
SESSION_TTL_SECONDS=3600
NER_ENABLED=true
NER_MIN_SCORE=0.70
DEBUG_LOG_REDACTED=true
```

> Puedes generar un `PROXY_AUTH_TOKEN` seguro con `openssl rand -hex 32`. Mantén siempre `DEBUG_LOG_REDACTED=false` en producción.

### Tests automatizados

```bash
yarn test
```

---

## Variables de entorno

| Variable | Obligatoria | Default | Descripción |
| :--- | :--- | :--- | :--- |
| `PORT` | No | `3000` | Puerto de escucha HTTP |
| `HOST` | No | `0.0.0.0` | Interfaz de escucha |
| `NODE_ENV` | No | `production` | Entorno (`production` / `development`) |
| `PROXY_AUTH_TOKEN` | **Sí** | — | Token Bearer que deben enviar los clientes a LokyProxy |
| `UPSTREAM_API_URL` | No | `https://api.openai.com/v1` | URL base del proveedor LLM compatible con OpenAI |
| `UPSTREAM_API_KEY` | **Sí** | — | API key del proveedor externo |
| `REDIS_URL` | No | — | URL de Redis (`redis://...`). Si se omite, activa el fallback en memoria con TTL |
| `SESSION_TTL_SECONDS` | No | `3600` | Expiración automática de la bóveda de sesión en segundos |
| `NER_ENABLED` | No | `true` | Activa/desactiva la Capa 2 NER ONNX |
| `NER_MODEL` | No | `Xenova/bert-base-multilingual-cased-ner-hrl` | Repositorio Hugging Face ONNX compatible con Transformers.js |
| `NER_DTYPE` | No | `q8` | Precisión de pesos ONNX (`q8`, `fp32`, `fp16`, `q4`, `auto`) |
| `NER_MIN_SCORE` | No | `0.70` | Umbral mínimo de confianza `[0, 1]` |
| `NER_ENTITIES` | No | `PERSON,ORG,LOC` | Entidades activas de NER (`PERSON`, `ORG`, `LOC`, `ADDRESS`) |
| `NER_CACHE_DIR` | No | `.cache/models` | Directorio de caché local/persistente para los pesos ONNX |
| `NER_ALLOWLIST` | No | — | Lista separada por comas de términos que no deben ocultarse |
| `NER_WARMUP` | No | `true` | Precarga el modelo NER en segundo plano al arrancar |
| `NER_FAIL_OPEN` | No | `false` | `false` = responde `503` si falla NER (RGPD-safe); `true` = continúa solo con Capa 1 |
| `BLOCK_BINARY_ATTACHMENTS` | No | `true` | Bloquea con HTTP `400` adjuntos binarios/imágenes (`image_url`, `file`, `input_audio`, `attachments`) para evitar fugas sin OCR |
| `DEBUG_LOG_REDACTED` | No | `false` | Si es `true`, imprime los mensajes ya pseudonimizados enviados al LLM (nunca PII real) |

---

## Endpoints

### `GET /health` *(sin autenticación)*
Pensado para *healthchecks* de Docker, Dokploy y Traefik.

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
  "uptime": 42
}
```

### `GET /v1/models` *(autenticado)*
Passthrough hacia `${UPSTREAM_API_URL}/models` para que clientes gráficos (Jan, LibreChat, OpenWebUI) listen los modelos disponibles.

### `POST /v1/chat/completions` *(autenticado)*
Endpoint principal compatible con OpenAI. Acepta opcionalmente `X-Session-Id` para mantener consistencia multi-turno (si no se envía, deriva un hash SHA-256 determinista del inicio de la conversación sin incluir PII en la clave).

```bash
curl -N http://localhost:3000/v1/chat/completions \
  -H "Authorization: Bearer test-local-123" \
  -H "Content-Type: application/json" \
  -H "X-Session-Id: caso-001" \
  -d '{
    "model": "gemini-3.5-flash-lite",
    "stream": true,
    "messages": [
      {
        "role": "user",
        "content": "Resume el caso de María García López del Despacho Martínez Asociados en Calle de Alcalá 45, 3º B, 28014 Madrid. DNI 12345678Z, IBAN ES91 2100 0418 4502 0005 1332, NSS 28 12345678 40 y tarjeta 4539 1488 0343 6467."
      }
    ]
  }'
```

---

## Documentación adicional

- **[Arquitectura técnica](docs/ARCHITECTURE.md)** — Pipeline híbrido, orden de precedencia, alineación NER y buffering SSE sin cortes.
- **[Despliegue en Dokploy](docs/DEPLOYMENT_DOKPLOY.md)** — Redis privado, volumen persistente ONNX, `node:22-slim`, Traefik y verificación post-despliegue.
- **[Plan de Fase 3: Fine-tuning de NER español](docs/FASE_3_FINETUNING.md)** — Selección de modelo base, dataset sintético sin PII, exportación ONNX `q8`, métricas objetivo y evolución multi-tenant.
- **[Seguridad y privacidad (RGPD)](SECURITY.md)** — Garantías implementadas, límites conocidos y checklist de *hardening* para producción.

---

## Licencia y restricciones de uso

Copyright (c) 2026 **adriamarti** — [https://github.com/adriamarti/loky-proxy](https://github.com/adriamarti/loky-proxy)

Este proyecto se distribuye bajo la **[LokyProxy Non-Commercial Personal Use License](LICENSE)**:

- **Permitido:** únicamente el uso **personal, individual, local y no comercial** (estudio, evaluación o instancia privada de un solo usuario).
- **Prohibido:** cualquier **uso comercial** (incluyendo empresas, despachos, gestorías, clínicas o actividades con ánimo de lucro) sin licencia comercial previa por escrito del autor.
- **Prohibido:** **ofrecer el servicio a terceros** (SaaS, API pública, proxy compartido o alojamiento gestionado), tanto de pago como gratuito.
