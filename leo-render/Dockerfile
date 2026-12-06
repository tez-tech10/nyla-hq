# Nyla HQ — leo-render (Leo's video engine). Build context: repository root (see leo-render/railway.json).
FROM node:22-bookworm-slim AS build
WORKDIR /app
COPY leo-render/package.json leo-render/package-lock.json ./
RUN npm ci
COPY leo-render/tsconfig.json ./
COPY leo-render/src ./src
RUN npm run build && npm prune --omit=dev

FROM node:22-bookworm-slim
# Set WITH_LOCAL_WHISPER=1 (Railway build variable) to transcribe short clips on the box with
# faster-whisper instead of an API. It makes the image about 1 GB bigger and needs ~2 GB RAM.
ARG WITH_LOCAL_WHISPER=0
RUN apt-get update \
 && apt-get install -y --no-install-recommends ffmpeg fonts-dejavu-core ca-certificates \
 && if [ "$WITH_LOCAL_WHISPER" = "1" ]; then \
      apt-get install -y --no-install-recommends python3 python3-pip \
      && pip3 install --no-cache-dir --break-system-packages faster-whisper==1.1.1 ; \
    fi \
 && rm -rf /var/lib/apt/lists/*
ENV NODE_ENV=production WORK_DIR=/tmp/leo
WORKDIR /app
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY leo-render/package.json ./
COPY leo-render/scripts ./scripts
USER node
EXPOSE 8080
CMD ["node", "dist/index.js"]
