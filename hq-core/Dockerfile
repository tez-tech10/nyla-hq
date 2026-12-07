# Nyla HQ — hq-core. Build context: repository root (see hq-core/railway.json).
FROM node:22-slim AS build
WORKDIR /app
COPY hq-core/package.json hq-core/package-lock.json ./
RUN npm ci
COPY hq-core/tsconfig.json ./
COPY hq-core/src ./src
RUN npm run build && npm prune --omit=dev

FROM node:22-slim
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY hq-core/package.json ./
COPY hq-core/migrations ./migrations
COPY hq-core/public ./public
COPY agents.json ./agents.json
USER node
EXPOSE 8080
CMD ["node", "dist/index.js"]
