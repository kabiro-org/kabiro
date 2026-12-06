FROM docker.io/library/node:26.14.0-bookworm-slim@sha256:c54438ba7af5c051f986abcbd084d07111a0c442343f3c27941806a4dddcb57c
USER 0:0
RUN apt-get update && apt-get install --yes --no-install-recommends ca-certificates git \
  && rm -rf /var/lib/apt/lists/* \
  && test "$(id -u node)" = 1000 && test "$(id -g node)" = 1000
USER 1000:1000
