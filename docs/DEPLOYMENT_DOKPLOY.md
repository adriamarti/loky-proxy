# Despliegue en Dokploy (VPS europeo)

Esta guía describe cómo desplegar **LokyProxy** en producción con **Dokploy** (Docker + Traefik + Let's Encrypt) y **Redis privado** en red interna.

## 1. Requisitos de infraestructura

- **VPS en la UE** (recomendado para minimizar transferencias y cumplir RGPD): mínimo **2 vCPU y 2 GB RAM** (Node.js + modelo ONNX `q8` en RAM ~300–400 MB + Redis).
- **Dokploy** instalado con Traefik y certificados Let's Encrypt.
- **Nota sobre la imagen Docker:** el [Dockerfile](../Dockerfile) usa **`node:22-slim` (glibc)** en lugar de `alpine` (`musl`) porque `onnxruntime-node` requiere binarios nativos compilados contra `glibc`.

---

## 2. Paso a paso en Dokploy

### Paso 1: Crear el servicio Redis privado
1. En tu proyecto de Dokploy, crea una base de datos **Redis**.
2. **No expongas el puerto `6379` públicamente.** Redis debe ser accesible solo dentro de la red interna de Docker.
3. Anota la URL interna (ej. `redis://default:<password>@<nombre-servicio-redis>:6379`).

### Paso 2: Crear la aplicación LokyProxy
1. Crea una nueva aplicación conectada a este repositorio Git.
2. En *Build Type*, selecciona **Dockerfile** (`./Dockerfile`).
3. En *Container Port*, configura **`3000`**.

### Paso 3: Configurar volumen persistente para el modelo ONNX
Para evitar descargar los ~180 MB del modelo cada vez que se redespliega el contenedor:
1. En la pestaña **Mounts / Volumes**, añade un volumen persistente:
   - **Mount Path:** `/app/.cache/models`
2. El `Dockerfile` ya crea ese directorio con propietario `node:node` antes de ejecutar con `USER node`.

### Paso 4: Variables de entorno de producción
Genera un token seguro en local:
```bash
openssl rand -hex 32
```

Configura en Dokploy:
```env
PORT=3000
HOST=0.0.0.0
NODE_ENV=production

PROXY_AUTH_TOKEN=<token_generado_con_openssl>
UPSTREAM_API_URL=https://api.openai.com/v1
UPSTREAM_API_KEY=<tu_api_key_real>

REDIS_URL=redis://default:<password>@<nombre-servicio-redis>:6379
SESSION_TTL_SECONDS=3600

NER_ENABLED=true
NER_MODEL=Xenova/bert-base-multilingual-cased-ner-hrl
NER_DTYPE=q8
NER_MIN_SCORE=0.70
NER_ENTITIES=PERSON,ORG,LOC
NER_CACHE_DIR=/app/.cache/models
NER_ALLOWLIST=
NER_WARMUP=true
NER_FAIL_OPEN=false

BLOCK_BINARY_ATTACHMENTS=true
DEBUG_LOG_REDACTED=false
```

> Puedes apuntar `UPSTREAM_API_URL` a cualquier proveedor compatible con OpenAI (ej. Mistral en la UE `https://api.mistral.ai/v1`, o Gemini `https://generativelanguage.googleapis.com/v1beta/openai`).

### Paso 5: Dominio, HTTPS y Healthcheck
1. Asigna tu dominio (ej. `proxy.tudominio.es`) con **HTTPS (Let's Encrypt)** activo.
2. Configura el **Healthcheck Path** en `/health` (puerto `3000`).
   - El servidor arranca inmediatamente y precarga NER en segundo plano (`NER_WARMUP=true`). Comprueba que `ner.ready` pase a `true` antes de dirigir tráfico crítico.
3. LokyProxy ya devuelve `Cache-Control: no-cache, no-transform` y `X-Accel-Buffering: no` para evitar que Traefik o proxies intermedios retengan el *streaming* SSE.

---

## 3. Verificación post-despliegue

### Comprobar salud del servicio, Redis y modelo NER
```bash
curl -sS https://proxy.tudominio.es/health
```
Respuesta esperada:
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
  "uptime": 120
}
```

### Comprobar protección Bearer
```bash
curl -i -sS https://proxy.tudominio.es/v1/models
# Debe devolver HTTP 401
```

### Comprobar streaming SSE extremo a extremo
```bash
curl -N https://proxy.tudominio.es/v1/chat/completions \
  -H "Authorization: Bearer <PROXY_AUTH_TOKEN>" \
  -H "Content-Type: application/json" \
  -H "X-Session-Id: smoke-test" \
  -d '{
    "model": "gpt-4o-mini",
    "stream": true,
    "messages": [
      { "role": "user", "content": "Repite estos datos: María García López, DNI 12345678Z." }
    ]
  }'
```

---

## 4. Operación y actualizaciones
- **Primer despliegue:** el contenedor tardará ~1–2 min en descargar el modelo ONNX dentro de `/app/.cache/models`. Los despliegues siguientes lo reutilizarán en segundos.
- **Apagado limpio:** `src/server.js` captura `SIGINT` y `SIGTERM` para cerrar Fastify, `ioredis` y `nerDetector.dispose()` sin fugas.
- **Cambio de modelo (Fase 3):** cambia `NER_MODEL` en Dokploy y redespliega. El nuevo modelo se descargará en `/app/.cache/models` sin perder los anteriores (puedes limpiar modelos viejos dentro del volumen cuando quieras liberar disco).
