# syntax=docker/dockerfile:1
FROM docker.io/library/golang:1.27.5-alpine3.25@sha256:5f45016684b61f62471a0fb44e9f5db16a4583df2cd2897c8e601123415c124d AS worker
WORKDIR /src/services/runtime-connector
COPY services/runtime-connector/go.mod services/runtime-connector/go.sum ./
RUN --mount=type=cache,target=/go/pkg/mod go mod download
COPY services/runtime-connector ./
RUN --mount=type=cache,target=/go/pkg/mod --mount=type=cache,id=kabiro-connector-go-build,target=/root/.cache/go-build \
  CGO_ENABLED=0 go build -mod=readonly -trimpath -ldflags="-s -w" -o /kabiro-browser-tools ./cmd/kabiro-browser-tools

FROM docker.io/library/node:26.15.0-trixie-slim@sha256:d1bc497dd8ceb2b022365a924f667bca16d1cfe64079911ede70f426a8346818 AS agent-browser
ARG TARGETARCH
WORKDIR /tmp/agent-browser
COPY upstream.json /tmp/upstream.json
RUN pkg="$(node -e "const u=JSON.parse(require('fs').readFileSync('/tmp/upstream.json','utf8')).agentBrowser;const e=u.linux[process.env.TARGETARCH];if(!e)throw new Error('unsupported arch');console.log(e.name+'@'+u.version)")" \
  && tarball="$(npm pack --silent --ignore-scripts "$pkg")" \
  && node -e "const fs=require('fs'),crypto=require('crypto');const expected=JSON.parse(fs.readFileSync('/tmp/upstream.json','utf8')).agentBrowser.linux[process.env.TARGETARCH].integrity;const actual='sha512-'+crypto.createHash('sha512').update(fs.readFileSync(process.argv[1])).digest('base64');if(actual!==expected)throw new Error('agent-browser integrity mismatch')" "$tarball" \
  && tar -xzf "$tarball" --strip-components=1 package/bin/agent-browser \
  && install -m 0755 bin/agent-browser /agent-browser \
  && /agent-browser --version

FROM mcr.microsoft.com/playwright:v1.66.0-noble@sha256:34fd38488e4367bb217f88795119f8f07eb2822ee8684d7f24d3430945319bbe AS browsers
# Copy the unmodified, digest-pinned Chromium distribution, not the upstream
# image's other browsers and development tools. Deleting inherited layers would
# not reduce downloads.
RUN chromium="$(find /ms-playwright -type f -path '/ms-playwright/chromium-*/chrome-linux*/chrome')" \
  && test -n "$chromium" && cp -a "$(dirname "$chromium")" /chromium

FROM docker.io/library/debian:trixie-slim@sha256:8aa5a7bf5a1955bddbe7d74fcdd0b91ab30e74362a8b73af672b0481b35b44a0
# Headless Chromium + native Rust agent-browser (CDP) + FFmpeg for WebM recording.
# Zero X11, zero VNC, zero Node.js runtime.
RUN apt-get update && apt-get install --yes --no-install-recommends \
    ca-certificates ffmpeg=7:7.1.6-0+deb13u1 fonts-liberation fonts-noto-color-emoji \
    libasound2t64 libatk-bridge2.0-0t64 libatk1.0-0t64 libatspi2.0-0t64 libcairo2 libcups2t64 \
    libdbus-1-3 libdrm2 libgbm1 libglib2.0-0t64 libnspr4 libnss3 libpango-1.0-0 \
    libx11-6 libxcb1 libxcomposite1 libxdamage1 libxext6 libxfixes3 libxkbcommon0 libxrandr2 \
  && rm -rf /var/lib/apt/lists/* /var/cache/apt/* /usr/share/doc/* /usr/share/man/* /usr/share/info/* /usr/share/locale/* /var/log/apt/* /var/log/dpkg.log
COPY --from=agent-browser /agent-browser /usr/local/bin/agent-browser
COPY --from=browsers /chromium /opt/kabiro/chromium-bin
COPY --from=worker /kabiro-browser-tools /usr/local/bin/kabiro-browser-tools
RUN ln -s kabiro-browser-tools /usr/local/bin/kabiro-native-browser \
  && ln -s kabiro-browser-tools /usr/local/bin/kabiro-browser-worker \
  && ln -s /opt/kabiro/chromium-bin/chrome /opt/kabiro/chromium \
  && ln -s /usr/bin/ffmpeg /usr/local/bin/ffmpeg \
  && /usr/local/bin/agent-browser --version \
  && /opt/kabiro/chromium --version \
  && test "$(/opt/kabiro/chromium --version | awk '{print $NF}' | cut -d . -f 1)" -ge 149
USER 0:0
WORKDIR /tmp
ENTRYPOINT ["/usr/local/bin/kabiro-native-browser"]
