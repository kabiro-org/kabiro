# syntax=docker/dockerfile:1
FROM docker.io/library/golang:1.27.4-alpine3.23@sha256:f70850ef6ce341e8b6427f677049145d63c0b7ce002d4d7e3d464828b1b96dcd AS worker
WORKDIR /src/services/runtime-connector
COPY services/runtime-connector/go.mod services/runtime-connector/go.sum ./
RUN --mount=type=cache,target=/go/pkg/mod go mod download
COPY services/runtime-connector ./
RUN --mount=type=cache,target=/go/pkg/mod --mount=type=cache,id=kabiro-connector-go-build,target=/root/.cache/go-build \
  CGO_ENABLED=0 go build -mod=readonly -trimpath -ldflags="-s -w" -o /kabiro-browser-tools ./cmd/kabiro-browser-tools

FROM docker.io/library/node:26.14.0-bookworm-slim@sha256:c54438ba7af5c051f986abcbd084d07111a0c442343f3c27941806a4dddcb57c AS mcp
WORKDIR /opt/kabiro/browser-mcp
COPY upstream.json /tmp/upstream.json
RUN tarball="$(npm pack --silent --ignore-scripts chrome-devtools-mcp@1.13.0)" \
  && node -e "const fs=require('fs'),crypto=require('crypto');const expected=JSON.parse(fs.readFileSync('/tmp/upstream.json')).chromeDevToolsMcp.integrity;const actual='sha512-'+crypto.createHash('sha512').update(fs.readFileSync(process.argv[1])).digest('base64');if(actual!==expected)throw new Error('Browser MCP integrity mismatch')" "$tarball" \
  && tar -xzf "$tarball" --strip-components=1 \
  && rm "$tarball" \
  && rm -rf skills README* LICENSE* CHANGELOG* \
  && find . -type f \( -name '*.map' -o -name '*.d.ts' -o -name '*.d.mts' -o -name '*.d.cts' \) -delete \
  && if [ -d node_modules ]; then \
       find node_modules -type d \( -name test -o -name tests -o -name __tests__ -o -name docs \) -prune -exec rm -rf {} + \
       && find node_modules -type f \( -name '*.md' -o -name 'README*' -o -name 'CHANGELOG*' -o -name 'LICENSE*' \) -delete; \
     fi \
  && node -e "const fs=require('fs'),p=require('./package.json');fs.symlinkSync(p.bin['chrome-devtools-mcp'],'entrypoint.js')" \
  && test "$(node entrypoint.js --version)" = "1.13.0"

FROM docker.io/library/node:26.14.0-bookworm-slim@sha256:c54438ba7af5c051f986abcbd084d07111a0c442343f3c27941806a4dddcb57c AS agent-desktop
ARG TARGETARCH
WORKDIR /tmp/agent-desktop
COPY upstream.json /tmp/upstream.json
RUN arch="x64"; if [ "$TARGETARCH" = "arm64" ]; then arch="arm64"; fi \
  && tarball="$(npm pack --silent --ignore-scripts agent-desktop@1.4.0)" \
  && node -e "const fs=require('fs'),crypto=require('crypto');const expected=JSON.parse(fs.readFileSync('/tmp/upstream.json')).agentDesktop.integrity;const actual='sha512-'+crypto.createHash('sha512').update(fs.readFileSync(process.argv[1])).digest('base64');if(actual!==expected)throw new Error('agent-desktop integrity mismatch')" "$tarball" \
  && tar -xzf "$tarball" --strip-components=1 \
  && printf '%s  bin/agent-desktop-linux-%s\n' "$(tr -d '[:space:]' < "bin/agent-desktop-linux-${arch}.sha256")" "$arch" | sha256sum -c - \
  && printf '%s  bin/agent-desktop-linux-clipboard-owner-linux-%s\n' "$(tr -d '[:space:]' < "bin/agent-desktop-linux-clipboard-owner-linux-${arch}.sha256")" "$arch" | sha256sum -c - \
  && install -m 0755 "bin/agent-desktop-linux-${arch}" /agent-desktop \
  && install -m 0755 "bin/agent-desktop-linux-clipboard-owner-linux-${arch}" /agent-desktop-linux-clipboard-owner \
  && /agent-desktop --version

FROM mcr.microsoft.com/playwright:v1.65.1-noble@sha256:1507cbfc550a63a6b7396791ca4f00df17beb56342d2447b3f106c306f525579 AS browsers
# Copy the unmodified, digest-pinned Chromium distribution, not the upstream
# image's other browsers and development tools. Deleting inherited layers would
# not reduce downloads.
RUN chromium="$(find /ms-playwright -type f -path '/ms-playwright/chromium-*/chrome-linux*/chrome')" \
  && test -n "$chromium" && cp -a "$(dirname "$chromium")" /chromium

FROM docker.io/library/node:26.14.0-bookworm-slim@sha256:c54438ba7af5c051f986abcbd084d07111a0c442343f3c27941806a4dddcb57c
# Use the exact Debian FFmpeg package alongside TigerVNC Xvnc, openbox, AT-SPI,
# and xdotool for full virtual desktop recording (x11grab), visible cursor, and
# VNC streaming.
RUN apt-get update && apt-get install --yes --no-install-recommends \
    at-spi2-core ca-certificates dbus-x11 fonts-liberation fonts-noto-color-emoji \
    ffmpeg=7:5.1.9-0+deb12u1 openbox tigervnc-standalone-server xdotool \
    libasound2 libatk-bridge2.0-0 libatk1.0-0 libatspi2.0-0 libcairo2 libcups2 \
    libdbus-1-3 libdrm2 libgbm1 libglib2.0-0 libnspr4 libnss3 libpango-1.0-0 \
    libx11-6 libxcb1 libxcomposite1 libxdamage1 libxext6 libxfixes3 libxkbcommon0 libxrandr2 \
  && rm -rf /var/lib/apt/lists/* /var/cache/apt/* /usr/share/doc/* /usr/share/man/* /usr/share/info/* /usr/share/locale/* /var/log/apt/* /var/log/dpkg.log
COPY --from=agent-desktop /agent-desktop /usr/local/bin/agent-desktop
COPY --from=agent-desktop /agent-desktop-linux-clipboard-owner /usr/local/bin/agent-desktop-linux-clipboard-owner
COPY --from=browsers /chromium /opt/kabiro/chromium-bin
COPY --from=mcp /opt/kabiro/browser-mcp /opt/kabiro/browser-mcp
COPY --from=worker /kabiro-browser-tools /usr/local/bin/kabiro-browser-tools
RUN mkdir -p /tmp/.X11-unix && chmod 1777 /tmp/.X11-unix \
  && ln -s kabiro-browser-tools /usr/local/bin/kabiro-native-browser \
  && ln -s kabiro-browser-tools /usr/local/bin/kabiro-browser-worker \
  && printf '#!/bin/sh\nexec /usr/local/bin/kabiro-browser-tools recording-encoder "$@"\n' > /usr/local/bin/kabiro-recording-encoder \
  && chmod 0755 /usr/local/bin/kabiro-recording-encoder \
  && ln -s /opt/kabiro/chromium-bin/chrome /opt/kabiro/chromium \
  && ln -s /usr/bin/ffmpeg /usr/local/bin/ffmpeg \
  && node --version \
  && /usr/local/bin/agent-desktop --version \
  && /opt/kabiro/chromium --version \
  && test "$(/opt/kabiro/chromium --version | awk '{print $NF}' | cut -d . -f 1)" -ge 149
USER 0:0
WORKDIR /tmp
ENTRYPOINT ["/usr/local/bin/kabiro-native-browser"]
