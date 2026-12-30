# node:22-slim (glibc) is required by onnxruntime-node native binaries
FROM node:22-slim

RUN apt-get update \
  && apt-get install -y --no-install-recommends fonts-dejavu-core \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY package.json yarn.lock ./
RUN yarn install --frozen-lockfile --production && yarn cache clean

COPY src ./src

RUN mkdir -p /app/.cache/models /app/.cache/ocr && chown -R node:node /app/.cache

ENV NODE_ENV=production
ENV PORT=3000
ENV HOST=0.0.0.0
ENV NER_CACHE_DIR=/app/.cache/models
ENV OCR_CACHE_DIR=/app/.cache/ocr

USER node

EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 3000) + '/health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "src/server.ts"]
