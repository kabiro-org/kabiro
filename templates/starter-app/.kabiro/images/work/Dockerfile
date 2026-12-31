FROM docker.io/library/node:26.15.0-trixie@sha256:dbb2466ce9312874d6fb2e7424c0b85a11ba3da17d1c322d0760c78c47d031ff
USER 0:0
RUN test "$(id -u node)" = 1000 && test "$(id -g node)" = 1000 \
  && install -d -o 1000 -g 1000 /opt/kabiro-starter-deps /workspace
USER 1000:1000
WORKDIR /opt/kabiro-starter-deps
COPY --chown=1000:1000 package.json package-lock.json ./
RUN npm ci --no-audit --no-fund \
  && rm -rf /home/node/.npm /tmp/*
WORKDIR /workspace
USER 0:0
