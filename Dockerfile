# syntax=docker/dockerfile:1.7
# One image definition for every Relay process. Build a specific app with --target:
#   docker build --target api    -t relay-api .
#   docker build --target worker -t relay-worker .
#   docker build --target mcp    -t relay-mcp .
#   docker build --target web    -t relay-web --build-arg API_URL=http://api:4000 .
#   docker build --target migrate -t relay-migrate .
# The TypeScript services run through tsx (the workspace packages export their sources), so there
# is no separate compile step to drift out of sync with `pnpm typecheck`.

ARG NODE_VERSION=22

FROM node:${NODE_VERSION}-bookworm-slim AS base
ENV PNPM_HOME=/pnpm PATH=/pnpm:$PATH CI=true
RUN corepack enable && corepack prepare pnpm@11.7.0 --activate
WORKDIR /app

FROM base AS deps
COPY pnpm-lock.yaml pnpm-workspace.yaml package.json ./
COPY apps/api/package.json apps/api/
COPY apps/worker/package.json apps/worker/
COPY apps/web/package.json apps/web/
COPY apps/mcp/package.json apps/mcp/
COPY packages/core/package.json packages/core/
COPY packages/db/package.json packages/db/
COPY packages/mail/package.json packages/mail/
COPY packages/sdk/package.json packages/sdk/
COPY packages/shopify/package.json packages/shopify/
RUN --mount=type=cache,id=pnpm,target=/pnpm/store pnpm install --frozen-lockfile

FROM deps AS source
COPY tsconfig.base.json tsconfig.json ./
COPY packages packages
COPY apps apps

FROM source AS web-build
# Next.js bakes rewrites into the build, so the API origin the web server proxies to is a build argument.
ARG API_URL=http://api:4000
ENV API_URL=${API_URL} NEXT_TELEMETRY_DISABLED=1
RUN pnpm --filter @relay/web build

FROM source AS service
ENV NODE_ENV=production
# Run as the unprivileged user that ships with the Node image.
RUN mkdir -p /app/data/exports && chown -R node:node /app/data
USER node

FROM service AS api
ENV HOST=0.0.0.0 PORT=4000
EXPOSE 4000
HEALTHCHECK --interval=15s --timeout=3s --retries=3 CMD node -e "fetch('http://127.0.0.1:4000/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["pnpm", "--filter", "@relay/api", "start"]

FROM service AS worker
CMD ["pnpm", "--filter", "@relay/worker", "start"]

FROM service AS mcp
ENV MCP_TRANSPORT=http MCP_HOST=0.0.0.0
EXPOSE 4100
CMD ["pnpm", "--filter", "@relay/mcp", "start"]

FROM service AS migrate
CMD ["pnpm", "--filter", "@relay/db", "migrate"]

FROM base AS web
ENV NODE_ENV=production NEXT_TELEMETRY_DISABLED=1
COPY --from=web-build --chown=node:node /app /app
USER node
EXPOSE 3000
CMD ["pnpm", "--filter", "@relay/web", "start"]
