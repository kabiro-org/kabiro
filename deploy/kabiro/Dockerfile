# syntax=docker/dockerfile:1
FROM docker.io/oven/bun:1.4.5@sha256:3aa040e5445efa09d75bb428a64ba50db13e2b3ac9b6b0c7f145615f62b2ee18 AS bun
FROM registry.k8s.io/kubectl:v1.36.7@sha256:3f2cf571aa96e47b5df0c4770aef92322e9c6542ca8c3c412a5cb6c108a24ecc AS kubectl

FROM docker.io/library/golang:1.27.4-alpine3.23@sha256:f70850ef6ce341e8b6427f677049145d63c0b7ce002d4d7e3d464828b1b96dcd AS substrate-control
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

FROM docker.io/library/debian:bookworm-slim@sha256:e67eeead736ff7bbe258ef088bff683635c561b1fcfefad0806c1df4ab49ce0e AS runtime-base
COPY --from=bun /usr/local/bin/bun /usr/local/bin/bun
RUN apt-get update && apt-get install --yes --no-install-recommends ca-certificates git openssl \
  && rm -rf /var/lib/apt/lists/* /var/cache/apt/* /usr/share/doc/* /usr/share/man/* /usr/share/info/* /usr/share/locale/*

FROM docker.io/library/node:26.14.0-bookworm-slim@sha256:c54438ba7af5c051f986abcbd084d07111a0c442343f3c27941806a4dddcb57c AS build
COPY --from=bun /usr/local/bin/bun /usr/local/bin/bun
WORKDIR /opt/kabiro
COPY package.json bun.lock ./
COPY patches ./patches
RUN --mount=type=cache,target=/root/.bun/install/cache bun install --frozen-lockfile
COPY tsconfig.json tsconfig.base.json upstream.json ./
COPY deploy/substrate/pins.json ./deploy/substrate/pins.json
COPY deploy/helm/kabiro/image-pins.json ./deploy/helm/kabiro/image-pins.json
COPY packages ./packages
COPY scripts/kabiro ./scripts/kabiro
COPY apps/kabiro ./apps/kabiro
ARG KABIRO_SKIP_PRECOMPRESS=0
RUN KABIRO_SKIP_PRECOMPRESS="$KABIRO_SKIP_PRECOMPRESS" NODE_ENV=production bun run kabiro:build

FROM runtime-base AS dependencies
WORKDIR /opt/kabiro
COPY package.json bun.lock ./
COPY patches ./patches
# Prune CLI/build-only packages, TypeScript source/types, docs, and tests from production node_modules.
# Keep posthog-node/@posthog dist (statically imported by @mastra/core) while trimming their TypeScript src.
RUN --mount=type=cache,target=/root/.bun/install/cache bun install --production --frozen-lockfile \
  && rm -rf \
    node_modules/drizzle-kit \
    node_modules/.bun/drizzle-kit* \
    node_modules/tsx \
    node_modules/.bun/tsx* \
    node_modules/@esbuild \
    node_modules/esbuild \
    node_modules/@esbuild-kit \
    node_modules/.bun/@esbuild* \
    node_modules/.bun/esbuild* \
    node_modules/vite \
    node_modules/.bun/vite* \
    node_modules/rolldown \
    node_modules/@rolldown \
    node_modules/.bun/rolldown* \
    node_modules/.bun/@rolldown* \
    node_modules/lightningcss* \
    node_modules/.bun/lightningcss* \
    node_modules/oxfmt \
    node_modules/@oxfmt \
    node_modules/.bun/oxfmt* \
    node_modules/.bun/@oxfmt* \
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
    node_modules/@ai-sdk/*/src \
    node_modules/posthog-node/src \
    node_modules/@posthog/*/src \
    node_modules/@mastra/core/dist/test-utils \
    node_modules/.cache \
  && find node_modules -type d \( -name test -o -name tests -o -name __tests__ -o -name docs -o -name ai-docs \) -prune -exec rm -rf {} + \
  && find node_modules -type f \( \
       -name '*.map' -o -name '*.d.ts' -o -name '*.d.mts' -o -name '*.d.cts' -o -name '*.tsbuildinfo' \
       -o -name '*.md' -o -name 'README*' -o -name 'CHANGELOG*' -o -name 'LICENSE*' \
     \) -delete

FROM runtime-base AS kabiro
COPY --from=kubectl /bin/kubectl /usr/local/bin/kubectl
COPY --from=substrate-control /kabiro-substrate-control /usr/local/bin/kabiro-substrate-control
COPY --from=runtime-connector /kabiro-runtime-connector /usr/local/bin/kabiro-runtime-connector
WORKDIR /opt/kabiro
COPY --from=dependencies /opt/kabiro/node_modules ./node_modules
COPY package.json upstream.json LICENSE ./
COPY apps/kabiro/src ./apps/kabiro/src
COPY apps/kabiro/public ./apps/kabiro/public
COPY --from=build /opt/kabiro/apps/kabiro/dist ./apps/kabiro/dist
COPY packages ./packages
COPY deploy/substrate/pins.json ./deploy/substrate/pins.json
COPY deploy/helm/kabiro/image-pins.json ./deploy/helm/kabiro/image-pins.json
COPY scripts/kabiro/artifacts.ts scripts/kabiro/forge-identity.ts scripts/kabiro/forge-logout.ts scripts/kabiro/readiness.ts scripts/kabiro/openbao-bootstrap.ts scripts/kabiro/native-installation.ts ./scripts/kabiro/
COPY scripts/kubernetes/start.ts scripts/kubernetes/preflight.ts scripts/kubernetes/ingress-tls.ts scripts/kubernetes/maintenance.ts scripts/kubernetes/command.ts scripts/kubernetes/config.ts scripts/kubernetes/kubernetes-api.ts ./scripts/kubernetes/
COPY templates ./templates
# Runtime keeps the sealed baseline and models, not Kabiro's tests or build-time generators.
# Starter tests remain part of the admitted project template.
# COPY retains checkout modes. Keep public code readable to the non-root
# runtime even with umask 077, without making code writable or touching state.
RUN find apps/kabiro/src packages scripts/kubernetes -type f \( -name '*.test.ts' -o -name '*.spec.ts' \) -delete \
  && rm packages/db/src/generate.ts \
  && rm -r packages/db/native \
  && chmod -R u=rwX,go=rX apps packages scripts templates deploy package.json upstream.json LICENSE
# Every installed image embeds the exact runtime role references.
ARG KABIRO_RUNTIME_ARTIFACTS=null
RUN KABIRO_RUNTIME_ARTIFACTS="$KABIRO_RUNTIME_ARTIFACTS" bun -e 'await Bun.write("runtime-artifacts.json", process.env.KABIRO_RUNTIME_ARTIFACTS)' \
  && chmod 0444 runtime-artifacts.json
ENV NODE_ENV=production
USER 1000:1000
STOPSIGNAL SIGTERM
ENTRYPOINT ["bun", "scripts/kubernetes/start.ts"]
