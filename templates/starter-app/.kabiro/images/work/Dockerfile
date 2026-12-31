FROM docker.io/library/node:26.15.0-alpine3.25@sha256:df75aada7d777a1df91caffb68473c444bd6c9704280d878e6d66b4f638a58d3
USER 0:0
RUN apk add --no-cache ca-certificates git \
  && test "$(id -u node)" = 1000 && test "$(id -g node)" = 1000 \
  && install -d -o 1000 -g 1000 /opt/kabiro-starter-deps /workspace
USER 1000:1000
WORKDIR /opt/kabiro-starter-deps
COPY --chown=1000:1000 package.json package-lock.json ./
RUN npm ci --no-audit --no-fund \
  && rm -rf /home/node/.npm
WORKDIR /workspace
USER 0:0
