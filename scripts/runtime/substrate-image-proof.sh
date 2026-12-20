#!/usr/bin/env bash
# Image/package proof only; Substrate live lane owns lifecycle qualification.
set -euo pipefail
image="${1:?Supply the exact locally loaded image ID}"
[[ "$image" =~ ^sha256:[a-f0-9]{64}$ ]]
platform="$(docker image inspect "$image" --format '{{.Os}}/{{.Architecture}}')"
[[ "$platform" == "linux/amd64" || "$platform" == "linux/arm64" ]] || { echo "Unsupported native Actor platform: $platform" >&2; exit 1; }
test "$(docker version --format '{{.Server.Os}}/{{.Server.Arch}}')" = "$platform"
docker run --rm --network=none --read-only --cap-drop=ALL --user 1000:1000 \
  --security-opt=no-new-privileges --tmpfs /tmp --entrypoint /bin/sh "$image" -ec '
    test "$(id -u)" = 1000 && test ! -S /var/run/docker.sock
    for f in /usr/local/bin/kabiro-runtime-connector /usr/bin/git /opt/kabiro/opencode/glibc/bun /opt/kabiro/opencode/musl/bun; do test -x "$f"; done
    for f in /etc/ssl/certs/ca-certificates.crt /usr/lib/libgcc_s.so.1 /usr/lib/libstdc++.so.6 \
      /opt/kabiro/language-tools/node_modules/typescript/lib/tsserver.js \
      /opt/kabiro/language-tools/node_modules/typescript-language-server/lib/cli.mjs \
      /opt/kabiro/language-tools/node_modules/pyright/langserver.index.js \
      /opt/kabiro/opencode/server/server.mjs; do test -s "$f"; done
    test -r /opt/kabiro/opencode/server/config/AGENTS.md && test -r /opt/kabiro/opencode/server/config/opencode.json
    test ! -e /opt/kabiro/language-tools/glibc && test ! -e /opt/kabiro/language-tools/musl
    test -n "$(git --version)" && test -n "$(forgejo-runner --version)" && test -n "$(/opt/kabiro/opencode/musl/bun --version)"
  '
printf '{"nativeActorImagePackages":true,"platform":"%s","nativeActorLifecycle":false}\n' "$platform"
