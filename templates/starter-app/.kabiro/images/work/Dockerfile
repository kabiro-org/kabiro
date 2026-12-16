FROM docker.io/library/node:26.15.0-trixie-slim@sha256:d1bc497dd8ceb2b022365a924f667bca16d1cfe64079911ede70f426a8346818
USER 0:0
RUN apt-get update && apt-get install --yes --no-install-recommends ca-certificates git \
  && rm -rf /var/lib/apt/lists/* \
  && test "$(id -u node)" = 1000 && test "$(id -g node)" = 1000 \
  && install -d -o 1000 -g 1000 /opt/kabiro-starter-deps /opt/kabiro-starter-deps/.kabiro /workspace
USER 1000:1000
WORKDIR /opt/kabiro-starter-deps
COPY --chown=1000:1000 package.json package-lock.json ./
COPY --chown=1000:1000 .kabiro/repair-framework-export.mjs ./.kabiro/repair-framework-export.mjs
RUN npm ci --no-audit --no-fund \
  && sha256sum package-lock.json | awk '{print $1}' > package-lock.sha256 \
  && rm -rf /home/node/.npm /tmp/*
WORKDIR /workspace
