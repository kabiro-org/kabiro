# syntax=docker/dockerfile:1
# Multi-arch (linux/amd64 + linux/arm64) C++ whisper.cpp transcription server image.
# Ships only the statically linked whisper-server binary, ffmpeg (for browser WebM/Opus/MP4
# conversion via --convert), and curl (for one-time GGML model preload into the retained PVC).
FROM docker.io/library/debian:trixie-slim@sha256:8aa5a7bf5a1955bddbe7d74fcdd0b91ab30e74362a8b73af672b0481b35b44a0 AS build
ARG WHISPER_CPP_VERSION=v1.9.6
RUN apt-get update && apt-get install --yes --no-install-recommends \
    build-essential ca-certificates cmake git \
  && rm -rf /var/lib/apt/lists/* /var/cache/apt/*
WORKDIR /src
RUN git clone --depth 1 --branch "${WHISPER_CPP_VERSION}" https://github.com/ggml-org/whisper.cpp.git .
RUN cmake -B build \
    -DCMAKE_BUILD_TYPE=Release \
    -DBUILD_SHARED_LIBS=OFF \
    -DGGML_NATIVE=OFF \
    -DWHISPER_BUILD_EXAMPLES=OFF \
    -DWHISPER_BUILD_TESTS=OFF \
    -DWHISPER_BUILD_SERVER=ON \
  && cmake --build build --config Release --target whisper-server -j"$(nproc)" \
  && strip build/bin/whisper-server

FROM docker.io/library/debian:trixie-slim@sha256:8aa5a7bf5a1955bddbe7d74fcdd0b91ab30e74362a8b73af672b0481b35b44a0
RUN apt-get update && apt-get install --yes --no-install-recommends \
    ca-certificates curl ffmpeg=7:7.1.6-0+deb13u1 libgomp1 \
  && rm -rf /var/lib/apt/lists/* /var/cache/apt/* /usr/share/doc/* /usr/share/man/* /usr/share/info/* /usr/share/locale/* /var/log/apt/* /var/log/dpkg.log \
  && groupadd --gid 1000 whisper \
  && useradd --uid 1000 --gid 1000 --home-dir /tmp --no-create-home --shell /usr/sbin/nologin whisper
COPY --from=build /src/build/bin/whisper-server /usr/local/bin/whisper-server
USER 1000:1000
WORKDIR /tmp
EXPOSE 8000
ENTRYPOINT ["whisper-server"]
