FROM docker.io/library/golang:1.27.4-alpine3.23@sha256:f70850ef6ce341e8b6427f677049145d63c0b7ce002d4d7e3d464828b1b96dcd AS connector

WORKDIR /src/services/runtime-connector
COPY services/runtime-connector/go.mod services/runtime-connector/go.sum ./
RUN go mod download
COPY services/runtime-connector ./
RUN --mount=type=cache,id=kabiro-connector-go-build,target=/root/.cache/go-build CGO_ENABLED=0 go build -mod=readonly -trimpath -ldflags="-s -w" -o /kabiro-runtime-connector ./cmd/kabiro-runtime-connector

FROM docker.io/library/node:26.14.0-alpine3.23@sha256:b8c56f4bf34a261b6f580d6b0bc56cee3bd0271208a8457935d47d5778b411cc AS node

FROM node AS language-node-musl
RUN mkdir -p /opt/node-runtime/lib \
  && cp -L /usr/local/bin/node /opt/node-runtime/node \
  && cp -L /usr/lib/libstdc++.so.6 /opt/node-runtime/lib/libstdc++.so.6 \
  && cp -L /usr/lib/libgcc_s.so.1 /opt/node-runtime/lib/libgcc_s.so.1

FROM docker.io/library/node:26.14.0-bookworm-slim@sha256:c54438ba7af5c051f986abcbd084d07111a0c442343f3c27941806a4dddcb57c AS language-node-glibc
RUN mkdir -p /opt/node-runtime/lib \
  && cp -L /usr/local/bin/node /opt/node-runtime/node \
  && cp -L "$(find /usr/lib -name libstdc++.so.6 -print -quit)" /opt/node-runtime/lib/libstdc++.so.6 \
  && cp -L "$(find /usr/lib -name libgcc_s.so.1 -print -quit)" /opt/node-runtime/lib/libgcc_s.so.1

FROM docker.io/oven/bun:1.4.5@sha256:3aa040e5445efa09d75bb428a64ba50db13e2b3ac9b6b0c7f145615f62b2ee18 AS opencode-server
ARG TARGETARCH
WORKDIR /opt/kabiro/opencode/server
COPY deploy/opencode-server/package.json deploy/opencode-server/bun.lock ./
COPY patches/gitlab-ai-provider-zod4-types.patch /opt/kabiro/patches/gitlab-ai-provider-zod4-types.patch
# Keep upstream dynamic native assets intact for both glibc and musl containers.
RUN cpu=x64; if [ "$TARGETARCH" = arm64 ]; then cpu=arm64; fi; bun install --frozen-lockfile --ignore-scripts --production --os='*' --cpu="$cpu"
COPY deploy/opencode-server/server.mjs deploy/opencode-server/retained-events.mjs deploy/opencode-server/install-skills.mjs ./
COPY deploy/opencode-server/config ./config
RUN chmod 0555 config && chmod 0444 config/opencode.json config/AGENTS.md

FROM docker.io/oven/bun:1.4.5@sha256:3aa040e5445efa09d75bb428a64ba50db13e2b3ac9b6b0c7f145615f62b2ee18 AS input-stop
WORKDIR /src
COPY deploy/input-stop/package.json deploy/input-stop/bun.lock ./
RUN bun install --frozen-lockfile --ignore-scripts --production
COPY upstream.json ./upstream.json
COPY apps/kabiro/src/agent/opencode-adapter.ts apps/kabiro/src/agent/input-stop-worker.ts ./apps/kabiro/src/agent/
COPY scripts/kabiro/build-input-stop.ts ./scripts/kabiro/build-input-stop.ts
RUN bun scripts/kabiro/build-input-stop.ts /out

FROM node AS bun-tool
ARG TARGETARCH
WORKDIR /opt/kabiro/opencode/server
COPY upstream.json /tmp/upstream.json
RUN node -e 'const fs=require("fs");const child=require("child_process");const crypto=require("crypto");const pins=JSON.parse(fs.readFileSync("/tmp/upstream.json")).openCodeServer.bun[process.argv[1]];for(const [libc,pin] of Object.entries(pins)){const tar=child.execFileSync("npm",["pack","--ignore-scripts",pin.name+"@1.4.5"]).toString().trim();if("sha512-"+crypto.createHash("sha512").update(fs.readFileSync(tar)).digest("base64")!==pin.integrity)throw new Error("Bun integrity mismatch");fs.mkdirSync("../"+libc,{recursive:true});child.execFileSync("tar",["-xzf",tar,"-C","../"+libc,"--strip-components=2","package/bin/bun"]);fs.chmodSync("../"+libc+"/bun",0o555);fs.unlinkSync(tar)}' "$TARGETARCH"

FROM node AS language-tools
WORKDIR /opt/kabiro/language-tools
COPY deploy/language-tools/package.json deploy/language-tools/package-lock.json ./
RUN npm ci --ignore-scripts --omit=dev --no-audit --no-fund

FROM node AS verification-tool
ARG TARGETARCH
COPY upstream.json /tmp/upstream.json
RUN runner_arch="$(node -e "process.stdout.write(process.argv[1] === 'arm64' ? 'arm64' : 'amd64')" "$TARGETARCH")" \
  && runner_version="$(node -e "process.stdout.write(JSON.parse(require('fs').readFileSync('/tmp/upstream.json')).forgejoRunner.version)")" \
  && runner_sha="$(node -e "process.stdout.write(JSON.parse(require('fs').readFileSync('/tmp/upstream.json')).forgejoRunner.sha256[process.argv[1]])" "$runner_arch")" \
  && wget -q -O /usr/local/bin/forgejo-runner "https://code.forgejo.org/forgejo/runner/releases/download/v$runner_version/forgejo-runner-$runner_version-linux-$runner_arch" \
  && echo "$runner_sha  /usr/local/bin/forgejo-runner" | sha256sum -c - \
  && chmod 0555 /usr/local/bin/forgejo-runner \
  && test "$(forgejo-runner --version | awk '{print $3}')" = "v$runner_version"

FROM docker.io/library/node:26.14.0-bookworm-slim@sha256:c54438ba7af5c051f986abcbd084d07111a0c442343f3c27941806a4dddcb57c AS theia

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
RUN npm run build

FROM docker.io/library/node:26.14.0-bookworm-slim@sha256:c54438ba7af5c051f986abcbd084d07111a0c442343f3c27941806a4dddcb57c AS developer-ide
COPY --from=theia /src/deploy/theia-ide/browser-app/lib /opt/kabiro/theia/lib
COPY --from=theia /src/deploy/theia-ide/browser-app/package.json /opt/kabiro/theia/package.json
# Source checkouts can have a restrictive umask. This published application
# bundle, including Theia's runtime-read metadata, must be readable by UID 1000.
RUN chmod -R u=rwX,go=rX /opt/kabiro/theia
USER 1000:1000
ENV XDG_CONFIG_HOME=/home/node/.kabiro-theia
ENV THEIA_CONFIG_DIR=/home/node/.kabiro-theia
ENTRYPOINT ["node", "/opt/kabiro/theia/lib/backend/main.js", "--hostname", "0.0.0.0", "--port", "4400", "--session-preference", "security.workspace.trust.enabled=false"]

FROM node AS runtime-host-base

COPY --from=connector /kabiro-runtime-connector /usr/local/bin/kabiro-runtime-connector
RUN apk add --no-cache ca-certificates git libgcc libstdc++ \
  && kabiro-runtime-connector 2>&1 | grep -q 'usage: kabiro-runtime-connector'

LABEL org.opencontainers.image.source="https://github.com/maxcodefaster/kabiro"
LABEL org.opencontainers.image.version="0.1.0"

ENTRYPOINT ["/usr/local/bin/kabiro-runtime-connector"]
CMD []

FROM runtime-host-base AS runtime-host
COPY --from=language-tools /opt/kabiro/language-tools/node_modules /opt/kabiro/language-tools/node_modules
COPY --from=language-node-glibc /opt/node-runtime /opt/kabiro/language-tools/glibc
COPY --from=language-node-musl /opt/node-runtime /opt/kabiro/language-tools/musl
COPY --from=opencode-server /opt/kabiro/opencode/server /opt/kabiro/opencode/server
COPY --from=input-stop /out/input-stop.mjs /opt/kabiro/opencode/server/input-stop.mjs
COPY --from=bun-tool /opt/kabiro/opencode/glibc/bun /opt/kabiro/opencode/glibc/bun
COPY --from=bun-tool /opt/kabiro/opencode/musl/bun /opt/kabiro/opencode/musl/bun
COPY --from=verification-tool /usr/local/bin/forgejo-runner /usr/local/bin/forgejo-runner
RUN chmod -R a+rX,go-w,ug-s,o-t /opt/kabiro/opencode/server \
  && kabiro-runtime-connector opencode-manifest > /opt/kabiro/opencode/manifest.json \
  && chmod 0444 /opt/kabiro/opencode/manifest.json

FROM runtime-host AS runtime
