# syntax=docker/dockerfile:1

# -------- dependencies stage --------
FROM node:22-alpine AS deps

WORKDIR /app

COPY package.json package-lock.json ./

RUN --mount=type=cache,id=sat-npm-cache,target=/root/.npm,sharing=locked \
    npm ci

FROM deps AS pg-import
COPY scripts/postgres ./scripts/postgres
CMD ["npm", "run", "db:migrate-to-postgres"]

# -------- frontend build stage --------
FROM deps AS build-web

COPY angular.json ./
COPY shared ./shared
COPY web ./web

RUN --mount=type=cache,id=sat-angular-cache,target=/app/.angular/cache,sharing=locked \
    NODE_OPTIONS=--max-old-space-size=4096 npm run build:web

# -------- server build stage --------
FROM deps AS build-server

COPY tsconfig.json tsconfig.server.json AGENT_INSTRUCTIONS.md ./
COPY scripts/build-server.mjs ./scripts/build-server.mjs
COPY shared ./shared
COPY server ./server

RUN npm run build:server

# -------- runtime stage --------
FROM node:22-bookworm-slim AS runtime
RUN apt-get update && apt-get install -y --no-install-recommends postgresql-client-15 ca-certificates && rm -rf /var/lib/apt/lists/*

WORKDIR /app

# Persist data across container restarts
VOLUME ["/app/data"]

# Copy package + production deps only
COPY package.json package-lock.json ./
RUN --mount=type=cache,id=sat-npm-cache,target=/root/.npm,sharing=locked \
    npm ci --omit=dev

# Copy built artifacts from the independent build stages
COPY scripts/postgres ./scripts/postgres
COPY scripts/audit-workspaces.mjs scripts/db-command.mjs ./scripts/
COPY --from=build-web /app/dist/web ./dist/web
COPY --from=build-server /app/dist/server ./dist/server
COPY --from=build-server /app/AGENT_INSTRUCTIONS.md ./AGENT_INSTRUCTIONS.md

# Expose HTTP API + UI port
EXPOSE 4317

# Server binds to 0.0.0.0 inside the container so docker port mapping works
ENV SAT_HOST=0.0.0.0

CMD ["node", "dist/server/api.mjs"]
