#!/usr/bin/env bash
# Image/package proof only. No native Actor, Project, snapshot or model
# is started here. The separate Substrate live lane owns lifecycle qualification.
set -euo pipefail
image="${1:?Supply the exact locally loaded image ID}"
[[ "$image" =~ ^sha256:[a-f0-9]{64}$ ]]
platform="$(docker image inspect "$image" --format '{{.Os}}/{{.Architecture}}')"
case "$platform" in linux/amd64|linux/arm64) ;; *) echo "Unsupported native Actor platform: $platform" >&2; exit 1 ;; esac
test "$(docker version --format '{{.Server.Os}}/{{.Server.Arch}}')" = "$platform"
docker run --rm --network=none --read-only --cap-drop=ALL --user 1000:1000 \
  --security-opt=no-new-privileges --tmpfs /tmp --entrypoint /bin/sh "$image" -ec '
    test "$(id -u)" = 1000
    test -x /usr/local/bin/kabiro-runtime-connector
    test -x /usr/bin/git
    test -s /etc/ssl/certs/ca-certificates.crt
    test -s /usr/lib/libgcc_s.so.1
    test -s /usr/lib/libstdc++.so.6
    test -n "$(git --version)"
    test -n "$(forgejo-runner --version)"
    for libc in glibc musl; do
      test -x "/opt/kabiro/opencode/$libc/bun"
      test ! -e "/opt/kabiro/language-tools/$libc"
    done
    test -n "$(/opt/kabiro/opencode/musl/bun --version)"
    test -s /opt/kabiro/language-tools/node_modules/typescript/lib/tsserver.js
    test -s /opt/kabiro/language-tools/node_modules/typescript-language-server/lib/cli.mjs
    test -s /opt/kabiro/language-tools/node_modules/pyright/langserver.index.js
    test -s /opt/kabiro/opencode/server/server.mjs
    test -r /opt/kabiro/opencode/server/config/AGENTS.md
    test -r /opt/kabiro/opencode/server/config/opencode.json
    test ! -S /var/run/docker.sock
  '
printf '{"nativeActorImagePackages":true,"platform":"%s","nativeActorLifecycle":false}\n' "$platform"
