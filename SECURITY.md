# Seguridad y Privacidad (RGPD)

## Garantías de diseño implementadas

- **Procesamiento local de PII:** tanto la Capa 1 (regex + validación matemática) como la Capa 2 (modelo NER en ONNX) se ejecutan localmente en el proceso Node.js. Ningún dato sin pseudonimizar se envía a terceros para ser detectado.
- **Logs sin PII:** los logs estructurados (Pino) solo registran metadatos agregados (`sessionId`, `redacted` por tipo, `totalRedacted`, `stream`). Nunca se registra el cuerpo original de entrada.
- **Fail-closed por defecto:** con `NER_FAIL_OPEN=false`, si el modelo ONNX falla o no está disponible, LokyProxy responde `503` y **bloquea** el envío al LLM externo antes que arriesgar una fuga de nombres u organizaciones.
- **Bóveda efímera con TTL:** el diccionario de equivalencias solo vive en Redis privado (o en `Map` en memoria en desarrollo) y expira automáticamente tras `SESSION_TTL_SECONDS`.
- **Autenticación segura:** `PROXY_AUTH_TOKEN` se verifica en tiempo constante mediante `crypto.timingSafeEqual`. `UPSTREAM_API_KEY` nunca se devuelve en respuestas ni errores.
- **Sesiones sin PII:** cuando no se proporciona `X-Session-Id`, el identificador automático se deriva mediante SHA-256 (`auto-<hex>`), sin exponer el texto original.
- **Contenedor restringido:** la imagen Docker se ejecuta con usuario no-root (`USER node`).

---

## Modelo de amenazas y limitaciones honestas

LokyProxy reduce drásticamente la exposición de datos personales frente a un LLM externo, pero **no sustituye por sí solo el cumplimiento integral del RGPD**:

1. **Detección probabilística en texto libre (Capa 2):** el modelo NER puede tener falsos negativos ocasionales en nombres poco frecuentes, empresas sin sufijo legal o jerga muy específica. Por eso existe la hoja de ruta de *fine-tuning* en [docs/FASE_3_FINETUNING.md](docs/FASE_3_FINETUNING.md).
2. **Cuasi-identificadores indirectos:** frases descriptivas como *"el único cardiólogo del pueblo que nació el día que..."* pueden re-identificar a una persona por contexto aunque no contengan nombre ni DNI.
3. **Imágenes y adjuntos binarios (bloqueados por defecto):** en mensajes multimodales solo se analizan las partes `{ type: 'text' }`. Por seguridad, **`BLOCK_BINARY_ATTACHMENTS=true`** rechaza con HTTP `400` (`binary_attachment_blocked`) cualquier petición que contenga `image_url`, `file`, `input_audio` o `attachments`, evitando que una foto de un DNI o un PDF escaneado se envíe sin anonimizar al LLM. Si se desactiva explícitamente, dichos adjuntos pasan intactos porque en Fase 2 aún no hay OCR ni redacción visual. Ver las dos opciones planificadas (extracción PDF/OCR local vs multimodalidad) en [docs/FASE_3_FINETUNING.md](docs/FASE_3_FINETUNING.md).
4. **Proveedor externo:** el LLM externo recibe texto pseudonimizado. Para datos sensibles o clientes empresariales, sigue siendo recomendable usar un proveedor con contrato de encargado de tratamiento (DPA) y política de no-entrenamiento en la UE.

---

## Checklist antes de pasar a producción

- [ ] **TLS obligatorio** (HTTPS vía Traefik / Let's Encrypt) delante de LokyProxy.
- [ ] **Redis privado** en red interna Docker (puerto `6379` cerrado al exterior y con contraseña).
- [ ] **`PROXY_AUTH_TOKEN` robusto** (mínimo 32 bytes aleatorios, ej. `openssl rand -hex 32`) y rotación periódica.
- [ ] **`DEBUG_LOG_REDACTED=false`** en producción.
- [ ] **`NER_ENABLED=true`**, **`NER_FAIL_OPEN=false`** y **`BLOCK_BINARY_ATTACHMENTS=true`** verificados en `GET /health`.
- [ ] **`SESSION_TTL_SECONDS`** ajustado al mínimo operativo necesario (ej. `1800`–`3600`).
- [ ] **Archivo `.env` y carpeta `.cache/`** fuera de control de versiones (ya excluidos en `.gitignore`).
