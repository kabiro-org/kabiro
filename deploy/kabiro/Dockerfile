# syntax=docker/dockerfile:1
FROM docker.io/oven/bun:1.5.0@sha256:01967713f1169462f5d7a800801b3371a1061262bb44b9425a9049cee5d8eed8 AS bun
FROM registry.k8s.io/kubectl:v1.36.7@sha256:3f2cf571aa96e47b5df0c4770aef92322e9c6542ca8c3c412a5cb6c108a24ecc AS kubectl

FROM docker.io/library/golang:1.27.5-alpine3.25@sha256:5f45016684b61f62471a0fb44e9f5db16a4583df2cd2897c8e601123415c124d AS substrate-control
WORKDIR /src
COPY services/substrate-control/go.mod services/substrate-control/go.sum ./
RUN --mount=type=cache,target=/go/pkg/mod go mod download
COPY services/substrate-control ./
RUN --mount=type=cache,target=/go/pkg/mod --mount=type=cache,target=/root/.cache/go-build \
  CGO_ENABLED=0 go build -mod=readonly -trimpath -ldflags="-s -w" -o /kabiro-substrate-control .

FROM substrate-control AS runtime-connector
WORKDIR /src/runtime-connector
COPY services/runtime-connector/go.mod services/runtime-connector/go.sum ./
RUN --mount=type=cache,target=/go/pkg/mod go mod download
COPY services/runtime-connector ./
RUN --mount=type=cache,target=/go/pkg/mod --mount=type=cache,id=kabiro-connector-go-build,target=/root/.cache/go-build \
  CGO_ENABLED=0 go build -mod=readonly -trimpath -ldflags="-s -w" -o /kabiro-runtime-connector ./cmd/kabiro-runtime-connector

FROM docker.io/library/debian:trixie-slim@sha256:8aa5a7bf5a1955bddbe7d74fcdd0b91ab30e74362a8b73af672b0481b35b44a0 AS runtime-base
COPY --from=bun /usr/local/bin/bun /usr/local/bin/bun
RUN apt-get update && apt-get install --yes --no-install-recommends ca-certificates git openssl \
  && rm -rf /var/lib/apt/lists/* /var/cache/apt/* /usr/share/doc/* /usr/share/man/* /usr/share/info/* /usr/share/locale/*

FROM docker.io/library/node:26.15.0-trixie-slim@sha256:d1bc497dd8ceb2b022365a924f667bca16d1cfe64079911ede70f426a8346818 AS build
COPY --from=bun /usr/local/bin/bun /usr/local/bin/bun
WORKDIR /opt/kabiro
COPY package.json bun.lock ./
RUN --mount=type=cache,target=/root/.bun/install/cache bun install --frozen-lockfile
COPY tsconfig.json tsconfig.base.json upstream.json ./
COPY deploy/helm/kabiro/image-pins.json ./deploy/helm/kabiro/image-pins.json
COPY packages ./packages
COPY scripts/kabiro ./scripts/kabiro
COPY scripts/kubernetes ./scripts/kubernetes
COPY apps/kabiro ./apps/kabiro
ARG KABIRO_SKIP_PRECOMPRESS=0
RUN KABIRO_SKIP_PRECOMPRESS="$KABIRO_SKIP_PRECOMPRESS" NODE_ENV=production bun run build \
  && bun build apps/kabiro/src/planning/attachments/conversion-worker.ts \
       --target=bun --minify \
       --external @napi-rs/canvas \
       --external pdfjs-dist \
       --external pdfjs-dist/legacy/build/pdf.mjs \
       --outfile apps/kabiro/dist/conversion-worker.js \
  && bun compile scripts/kubernetes/start.ts \
       --no-compile-runtime \
       --aot-allow-code-from-disk \
       --external @napi-rs/canvas \
       --external pdfjs-dist \
       --external pdfjs-dist/legacy/build/pdf.mjs \
       --outfile /opt/kabiro/kabiro.aot

FROM runtime-base AS dependencies
WORKDIR /opt/kabiro
COPY package.json bun.lock ./
# Prune CLI/build-only packages, TypeScript source/types, docs, and tests from production node_modules.
RUN --mount=type=cache,target=/root/.bun/install/cache bun install --production --frozen-lockfile \
  && rm -rf \
    node_modules/drizzle-kit \
    node_modules/.bun/drizzle-kit* \
    node_modules/vite \
    node_modules/.bun/vite* \
    node_modules/rolldown \
    node_modules/@rolldown \
    node_modules/.bun/rolldown* \
    node_modules/.bun/@rolldown* \
    node_modules/lightningcss* \
    node_modules/.bun/lightningcss* \
    node_modules/prettier \
    node_modules/.bun/prettier* \
    node_modules/bun-types \
    node_modules/.bun/bun-types* \
    node_modules/@tanstack/start-plugin-core \
    node_modules/.bun/@tanstack+start-plugin-core* \
    node_modules/caniuse-lite/data/regions \
    node_modules/.bun/caniuse-lite*/node_modules/caniuse-lite/data/regions \
    node_modules/effect/src \
    node_modules/effect/ai-docs \
    node_modules/zod/src \
    node_modules/.cache \
  && find node_modules -type d \( -name test -o -name tests -o -name __tests__ -o -name docs -o -name ai-docs \) -prune -exec rm -rf {} + \
  && find node_modules -type f \( \
       -name '*.map' -o -name '*.d.ts' -o -name '*.d.mts' -o -name '*.d.cts' -o -name '*.tsbuildinfo' \
       -o -name '*.md' -o -name 'README*' -o -name 'CHANGELOG*' -o -name 'LICENSE*' \
     \) -delete

FROM docker.io/library/node:26.15.0-trixie-slim@sha256:d1bc497dd8ceb2b022365a924f667bca16d1cfe64079911ede70f426a8346818 AS theia
ENV PUPPETEER_SKIP_DOWNLOAD=true
WORKDIR /src/deploy/theia-ide
RUN apt-get update \
  && apt-get install --yes --no-install-recommends git python3 make g++ \
  && rm -rf /var/lib/apt/lists/*
COPY deploy/theia-ide/package.json deploy/theia-ide/package-lock.json ./
COPY deploy/theia-ide/browser-app/package.json ./browser-app/package.json
COPY deploy/theia-ide/browser-app/esbuild.mjs ./browser-app/esbuild.mjs
COPY deploy/theia-ide/kabiro-ide-extension/package.json ./kabiro-ide-extension/package.json
RUN npm ci --no-audit --no-fund
COPY deploy/theia-ide/kabiro-ide-extension ./kabiro-ide-extension
RUN npm run build \
  && chmod -R u=rwX,go=rX /src/deploy/theia-ide/browser-app/lib/frontend

FROM runtime-base AS kabiro
COPY --from=kubectl /bin/kubectl /usr/local/bin/kubectl
COPY --from=substrate-control /kabiro-substrate-control /usr/local/bin/kabiro-substrate-control
COPY --from=runtime-connector /kabiro-runtime-connector /usr/local/bin/kabiro-runtime-connector
WORKDIR /opt/kabiro
COPY --from=dependencies /opt/kabiro/node_modules ./node_modules
COPY package.json upstream.json LICENSE ./
COPY --from=build /opt/kabiro/kabiro.aot ./kabiro.aot
COPY apps/kabiro/public ./apps/kabiro/public
COPY --from=build /opt/kabiro/apps/kabiro/dist ./apps/kabiro/dist
COPY --from=theia /src/deploy/theia-ide/browser-app/lib/frontend ./deploy/theia-ide/browser-app/lib/frontend
COPY packages/db/migrations ./packages/db/migrations
COPY deploy/helm/kabiro/image-pins.json ./deploy/helm/kabiro/image-pins.json
COPY templates ./templates
# Runtime ships the Bun 1.5 AOT binary + Vite SSR/client bundles + migrations + starter templates,
# keeping all TypeScript source and test suites out of the production image.
RUN chmod -R u=rwX,go=rX kabiro.aot apps packages templates deploy package.json upstream.json LICENSE
ENV NODE_ENV=production
USER 1000:1000
STOPSIGNAL SIGTERM
ENTRYPOINT ["bun", "--aot-program-file", "/opt/kabiro/kabiro.aot"]
