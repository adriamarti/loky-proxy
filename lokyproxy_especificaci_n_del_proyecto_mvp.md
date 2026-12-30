# LokyProxy — Especificación del Proyecto (MVP)

## 1. Objetivo
**LokyProxy** es un proxy HTTP ligero en **Node.js** compatible con el endpoint estándar `/v1/chat/completions` (formato OpenAI) diseñado para **pseudonimizar datos personales en local/VPS europeo** antes de enviarlos a una API de LLM externa y **re-identificar las respuestas en tiempo real** (incluido *streaming* SSE).

El foco inicial es uso personal y validación de baja latencia, con arquitectura preparada para escalar a PYMES en España (despachos de abogados, gestorías, clínicas) bajo requisitos de minimización del RGPD y las orientaciones de la AEPD (2026).

---

## 2. Stack Tecnológico
- **Runtime:** Node.js (v20/v22 LTS)
- **Servidor HTTP:** Fastify (baja latencia y buen soporte de streams)
- **Almacén temporal (bóveda de sesión):** Redis (con TTL automático para borrado de datos)
- **Despliegue:** Docker en VPS europeo gestionado con **Dokploy** (Traefik + Let's Encrypt HTTPS + red interna para Redis)
- **Futuro (Fase 2 - sin GPU):** Modelo NER ligero tipo Encoder en ONNX (`onnxruntime-node` o `@huggingface/transformers`) para detectar nombres propios, direcciones y empresas en texto libre.

---

## 3. Flujo de Datos (Arquitectura en 4 Pasos)
1. **Entrada:** El cliente (ej. OpenClient, Jan, LibreChat, curl) envía `POST /v1/chat/completions` a LokyProxy con cabecera `Authorization: Bearer <PROXY_AUTH_TOKEN>`.
2. **Pseudonimización (Capa 1 - MVP):**
   - El proxy extrae o genera un `sessionId` (cabecera `X-Session-Id` o hash de la conversación).
   - Aplica detección determinista mediante **Regex + validación matemática** para formatos de España:
     - **DNI / NIE** (con validación de letra de control)
     - **CIF** (con validación de dígito/letra de control)
     - **IBAN español (`ES...`)** (validación módulo 97)
     - **Teléfonos españoles** (`+34`, móviles `6/7`, fijos `8/9`)
     - **Correos electrónicos**
   - Sustituye cada valor único por un placeholder consistente dentro de la sesión (`[DNI_1]`, `[IBAN_1]`, `[EMAIL_1]`, etc.) y guarda el mapa bidireccional en **Redis** con un TTL configurable (ej. `SESSION_TTL_SECONDS=3600`).
3. **Reenvío al LLM externo:**
   - LokyProxy reenvía la petición ya limpia al proveedor configurado (`UPSTREAM_API_URL` + `UPSTREAM_API_KEY`).
   - En modo `dry-run` / desarrollo (`DEBUG_LOG_REDACTED=true`), imprime en consola el texto pseudonimizado que realmente sale hacia la API externa (nunca imprimir los valores reales en logs de producción).
4. **Re-identificación al vuelo (Streaming SSE y JSON):**
   - Si `stream: false`, reemplaza los placeholders en el JSON de respuesta antes de devolverlo.
   - Si `stream: true`, intercepta el `ReadableStream` SSE y usa un **búfer de caracteres** para evitar cortar placeholders partidos entre chunks (ej. `[DNI_` + `1]`), sustituyendo por el valor real al instante.
   - Devuelve las cabeceras `Content-Type: text/event-stream`, `Cache-Control: no-cache` y `X-Accel-Buffering: no`.

---

## 4. Estructura de Archivos Propuesta
```text
lokyproxy/
├── src/
│   ├── server.js              # Servidor Fastify, auth Bearer y ruta /v1/chat/completions
│   ├── config.js              # Lectura y validación de variables de entorno
│   ├── detectors/
│   │   └── es.js              # Regex + validadores matemáticos (DNI, NIE, CIF, IBAN, tel, email)
│   ├── engine/
│   │   └── anonymizer.js      # Lógica de pseudonimización y des-anonimización con diccionario
│   ├── store/
│   │   └── redis.js           # Interfaz desacoplada getMapping / saveMapping (Redis con TTL)
│   └── stream/
│       └── reidentify.js      # Transform stream / búfer SSE para reemplazar placeholders al vuelo
├── .env.example
├── Dockerfile
├── package.json
└── README.md
```

---

## 5. Variables de Entorno (`.env.example`)
```env
PORT=3000
NODE_ENV=production

# Seguridad del proxy
PROXY_AUTH_TOKEN=cambia_este_token_seguro

# Proveedor LLM externo (compatible con OpenAI)
UPSTREAM_API_URL=https://api.openai.com/v1
UPSTREAM_API_KEY=sk-tu-api-key

# Redis interno en Dokploy (sin exponer puerto público)
REDIS_URL=redis://default:password@redis-service:6379
SESSION_TTL_SECONDS=3600

# Depuración local (mantener en false en producción)
DEBUG_LOG_REDACTED=false
```

---

## 6. Requisitos No Funcionales y Seguridad
- **Redis privado:** Nunca exponer el puerto `6379` fuera de la red interna de Docker en Dokploy.
- **Sin persistencia accidental:** El diccionario de equivalencias vive solo en Redis con expiración automática (TTL).
- **Auditoría sin PII:** Los logs solo deben registrar métricas o conteos (ej. *"2 DNIs y 1 IBAN pseudonimizados"*), nunca datos personales reales.
- **Desacoplamiento:** Mantener `src/store/redis.js` tras una interfaz simple (`getMapping`, `saveMapping`) para permitir cambiar fácilmente a `Map` en memoria para tests locales o añadir aislamiento por `tenant_id` en el futuro.

---

## 7. Prompt inicial sugerido para Antigravity
> "Lee este `SPEC.md` y crea el proyecto inicial `lokyproxy` en Node.js (ESM) con Fastify, `ioredis` y la estructura de archivos definida. Implementa primero `src/detectors/es.js` con validación real de DNI/NIE/CIF/IBAN, `src/store/redis.js` con fallback opcional a memoria si no hay `REDIS_URL`, `src/stream/reidentify.js` para SSE sin cortar etiquetas y `src/server.js` con el `Dockerfile` listo para Dokploy."