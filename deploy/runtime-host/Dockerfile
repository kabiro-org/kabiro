# syntax=docker/dockerfile:1
FROM docker.io/library/golang:1.27.5-alpine3.25@sha256:5f45016684b61f62471a0fb44e9f5db16a4583df2cd2897c8e601123415c124d AS connector

WORKDIR /src/services/runtime-connector
COPY services/runtime-connector/go.mod services/runtime-connector/go.sum ./
RUN --mount=type=cache,target=/go/pkg/mod go mod download
COPY services/runtime-connector ./
RUN --mount=type=cache,target=/go/pkg/mod --mount=type=cache,id=kabiro-connector-go-build,target=/root/.cache/go-build CGO_ENABLED=0 go build -mod=readonly -trimpath -ldflags="-s -w" -o /kabiro-runtime-connector ./cmd/kabiro-runtime-connector

FROM docker.io/library/node:26.15.0-alpine3.25@sha256:df75aada7d777a1df91caffb68473c444bd6c9704280d878e6d66b4f638a58d3 AS node

FROM docker.io/oven/bun:1.5.0@sha256:01967713f1169462f5d7a800801b3371a1061262bb44b9425a9049cee5d8eed8 AS opencode-server
ARG TARGETARCH
WORKDIR /opt/kabiro/opencode/server
COPY deploy/opencode-server/package.json deploy/opencode-server/bun.lock ./
# Keep upstream dynamic native assets intact for both glibc and musl Linux containers.
RUN --mount=type=cache,target=/root/.bun/install/cache \
  cpu=x64; if [ "$TARGETARCH" = arm64 ]; then cpu=arm64; fi; bun install --frozen-lockfile --ignore-scripts --production --os=linux --libc='*' --cpu="$cpu" \
  && if [ "$cpu" = arm64 ]; then \
       rm -f node_modules/bun-pty/rust-pty/target/release/librust_pty.so node_modules/bun-pty/rust-pty/target/release/librust_pty_musl.so; \
     else \
       rm -f node_modules/bun-pty/rust-pty/target/release/librust_pty_arm64.so node_modules/bun-pty/rust-pty/target/release/librust_pty_arm64_musl.so; \
     fi \
  && find node_modules -type d \( -name test -o -name tests -o -name __tests__ -o -name docs \) -prune -exec rm -rf {} + \
  && find node_modules -type f \( \
       -name '*.map' -o -name '*.d.ts' -o -name '*.d.mts' -o -name '*.d.cts' -o -name '*.tsbuildinfo' \
       -o -name '*.md' -o -name 'LICENSE*' -o -name 'README*' -o -name 'CHANGELOG*' \
       -o -name '*.dylib' -o -name '*.dll' -o -name '*.exe' \
     \) -delete
COPY deploy/opencode-server/server.mjs deploy/opencode-server/build.mjs ./
COPY deploy/opencode-server/config ./config
RUN bun ./build.mjs \
  && rm -f ./build.mjs \
  && chmod -R a+rX,go-w,ug-s,o-t /opt/kabiro/opencode/server \
  && chmod 0555 config && chmod 0444 config/opencode.json config/AGENTS.md

FROM node AS bun-tool
ARG TARGETARCH
WORKDIR /opt/kabiro/opencode/server
COPY upstream.json /tmp/upstream.json
RUN --mount=type=cache,target=/root/.npm \
  node -e 'const fs=require("fs");const child=require("child_process");const crypto=require("crypto");const upstream=JSON.parse(fs.readFileSync("/tmp/upstream.json")).openCodeServer;const version=upstream.bunImage.match(/:([^@]+)@/)[1];const pins=upstream.bun[process.argv[1]];for(const [libc,pin] of Object.entries(pins)){const tar=child.execFileSync("npm",["pack","--ignore-scripts",pin.name+"@"+version]).toString().trim();if("sha512-"+crypto.createHash("sha512").update(fs.readFileSync(tar)).digest("base64")!==pin.integrity)throw new Error("Bun integrity mismatch");fs.mkdirSync("../"+libc,{recursive:true});child.execFileSync("tar",["-xzf",tar,"-C","../"+libc,"--strip-components=2","package/bin/bun"]);fs.chmodSync("../"+libc+"/bun",0o555);fs.unlinkSync(tar)}' "$TARGETARCH"

FROM node AS language-tools
WORKDIR /opt/kabiro/language-tools
COPY deploy/language-tools/package.json deploy/language-tools/package-lock.json ./
# Preserve TypeScript declarations, Pyright stubs, and framework/WASM assets used by language servers.
RUN --mount=type=cache,target=/root/.npm npm ci --ignore-scripts --omit=dev --no-audit --no-fund \
  && find node_modules -type f -name '*.map' -delete \
  && find node_modules \
       -path 'node_modules/pyright/dist/typeshed-fallback' -prune -o \
       -path 'node_modules/typescript/lib' -prune -o \
       -type d \( -name test -o -name tests -o -name __tests__ -o -name docs \) -prune -exec rm -rf {} + \
  && find node_modules \
       -path 'node_modules/pyright/dist/typeshed-fallback' -prune -o \
       -path 'node_modules/typescript/lib' -prune -o \
        -type f \( -name '*.md' -o -name 'LICENSE*' -o -name 'README*' -o -name 'CHANGELOG*' -o -name 'ThirdPartyNoticeText.txt' \) -delete \
  && node -e 'const fs=require("fs");for(const p of ["typescript-language-server/lib/cli.mjs","pyright/langserver.index.js","vscode-langservers-extracted/bin/vscode-html-language-server","vscode-langservers-extracted/bin/vscode-css-language-server","vscode-langservers-extracted/bin/vscode-json-language-server","yaml-language-server/bin/yaml-language-server","bash-language-server/out/cli.js","@vue/language-server/bin/vue-language-server.js","svelte-language-server/bin/server.js","@astrojs/language-server/bin/nodeServer.js"])fs.accessSync("node_modules/"+p)'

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

FROM docker.io/library/alpine:3.25@sha256:deacde40308b959536d03736c06b3d40e090189155a25fe244ec5c606cf9dc2e AS runtime-host-base

COPY --from=connector /kabiro-runtime-connector /usr/local/bin/kabiro-runtime-connector
RUN apk add --no-cache ca-certificates git libgcc libstdc++ \
  && kabiro-runtime-connector 2>&1 | grep -q 'usage: kabiro-runtime-connector'

LABEL org.opencontainers.image.source="https://github.com/kabiro-org/kabiro"
LABEL org.opencontainers.image.version="0.1.0"

ENTRYPOINT ["/usr/local/bin/kabiro-runtime-connector"]
CMD []

FROM runtime-host-base AS opencode-server-musl
ARG TARGETARCH
WORKDIR /opt/kabiro/opencode/server
COPY --from=bun-tool /opt/kabiro/opencode/musl/bun /usr/local/bin/bun
COPY deploy/opencode-server/package.json deploy/opencode-server/bun.lock ./
RUN --mount=type=cache,target=/root/.bun/install/cache \
  cpu=x64; if [ "$TARGETARCH" = arm64 ]; then cpu=arm64; fi; bun install --frozen-lockfile --ignore-scripts --production --os=linux --libc=musl --cpu="$cpu"
COPY deploy/opencode-server/server.mjs deploy/opencode-server/build.mjs ./
COPY deploy/opencode-server/config ./config
RUN bun ./build.mjs --aot-only musl \
  && chmod 0444 /opt/kabiro/opencode/server/opencode-server-musl.aot

FROM runtime-host-base AS runtime-host
COPY --from=language-tools /opt/kabiro/language-tools/node_modules /opt/kabiro/language-tools/node_modules
COPY --from=opencode-server /opt/kabiro/opencode/server /opt/kabiro/opencode/server
COPY --from=opencode-server-musl /opt/kabiro/opencode/server/opencode-server-musl.aot /opt/kabiro/opencode/server/opencode-server-musl.aot
COPY --from=bun-tool /opt/kabiro/opencode/glibc/bun /opt/kabiro/opencode/glibc/bun
COPY --from=bun-tool /opt/kabiro/opencode/musl/bun /opt/kabiro/opencode/musl/bun
COPY --from=verification-tool /usr/local/bin/forgejo-runner /usr/local/bin/forgejo-runner
# Prove the merged musl AOT binary and pruned provider chunks load cleanly on the final Alpine filesystem.
RUN /opt/kabiro/opencode/musl/bun --config=/dev/null --no-env-file --no-install -e 'const fs=require("fs"),cp=require("child_process");const cwd="/opt/kabiro/opencode/server";for(const sub of ["providers/openai/responses","providers/openai/chat","providers/anthropic","providers/deepseek","providers/google"]){const mod=await import(cwd+"/node_modules/@opencode/ai/"+sub+".js");if(typeof mod.model!=="function")throw new Error("Missing "+sub);}const db="/tmp/musl-proof.db",pw="proof";const child=cp.spawn("/opt/kabiro/opencode/musl/bun",["--aot-program-file",cwd+"/opencode-server-musl.aot"],{cwd,env:{...process.env,KABIRO_NATIVE_LIBC:"musl",KABIRO_OPENCODE_CONFIG_DIR:cwd+"/config",OPENCODE_DB:db,OPENCODE_PASSWORD:pw,OPENCODE_DISABLE_MODELS_FETCH:"1"}});const auth="Basic "+Buffer.from("opencode:"+pw).toString("base64");let ok=false;for(let i=0;i<500&&child.exitCode===null;i++){try{const r=await fetch("http://127.0.0.1:4096/api/info",{headers:{authorization:auth}});if(r.ok){ok=true;break;}}catch{}await Bun.sleep(20);}child.kill("SIGTERM");for(const p of [db,db+"-wal",db+"-shm"])fs.rmSync(p,{force:true});if(!ok)throw new Error("Final-image musl AOT proof failed");'
