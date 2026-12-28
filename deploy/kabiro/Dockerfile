# syntax=docker/dockerfile:1
FROM docker.io/oven/bun:1.5.0@sha256:01967713f1169462f5d7a800801b3371a1061262bb44b9425a9049cee5d8eed8 AS bun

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
       --outfile /opt/kabiro/kabiro.aot \
  && mkdir -p /opt/kabiro/prod-node_modules/@napi-rs \
  && cp -rL /opt/kabiro/node_modules/@napi-rs/canvas /opt/kabiro/prod-node_modules/@napi-rs/canvas \
  && for d in /opt/kabiro/node_modules/@napi-rs/canvas-linux-* /opt/kabiro/node_modules/.bun/@napi-rs+canvas@*/node_modules/@napi-rs/canvas-linux-*; do \
       if [ -e "$d" ]; then cp -rL "$d" "/opt/kabiro/prod-node_modules/@napi-rs/$(basename "$d")"; fi; \
     done \
  && cp -rL /opt/kabiro/node_modules/pdfjs-dist /opt/kabiro/prod-node_modules/pdfjs-dist \
  && rm -rf /opt/kabiro/prod-node_modules/pdfjs-dist/build \
            /opt/kabiro/prod-node_modules/pdfjs-dist/web \
            /opt/kabiro/prod-node_modules/pdfjs-dist/legacy/web \
            /opt/kabiro/prod-node_modules/pdfjs-dist/types \
  && find /opt/kabiro/prod-node_modules -type f \( -name '*.map' -o -name '*.d.ts' -o -name '*.d.mts' -o -name '*.md' -o -name 'README*' -o -name 'LICENSE*' \) -delete \
  && chmod -R u=rwX,go=rX /opt/kabiro/kabiro.aot /opt/kabiro/apps/kabiro/dist /opt/kabiro/prod-node_modules

FROM runtime-base AS kabiro
COPY --from=substrate-control /kabiro-substrate-control /usr/local/bin/kabiro-substrate-control
COPY --from=runtime-connector /kabiro-runtime-connector /usr/local/bin/kabiro-runtime-connector
WORKDIR /opt/kabiro
# Only @napi-rs/canvas (+ its linux native binding) and pdfjs-dist legacy runtime are external to kabiro.aot / conversion-worker.js.
COPY --from=build /opt/kabiro/prod-node_modules ./node_modules
RUN bun -e 'await import("@napi-rs/canvas"); await import("pdfjs-dist/legacy/build/pdf.mjs");'
COPY --chmod=644 package.json LICENSE ./
COPY --from=build /opt/kabiro/kabiro.aot ./kabiro.aot
COPY --chmod=755 apps/kabiro/public ./apps/kabiro/public
COPY --from=build /opt/kabiro/apps/kabiro/dist ./apps/kabiro/dist
COPY --chmod=755 packages/db/migrations ./packages/db/migrations
COPY --chmod=755 templates ./templates
# Runtime ships the Bun 1.5 AOT binary + static Vite SPA client bundle (including native Solid 2 IDE) + migrations + starter templates,
# keeping all TypeScript source and test suites out of the production image.
ENV NODE_ENV=production
USER 1000:1000
STOPSIGNAL SIGTERM
ENTRYPOINT ["bun", "--aot-program-file", "/opt/kabiro/kabiro.aot"]
