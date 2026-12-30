#!/usr/bin/env bash
# Package proof only: non-root user and version tools, no App/DB/Actor/snapshot.
set -euo pipefail
image="${1:?Supply the exact locally loaded image ID}"
role="${2:?Supply starter-work or starter-postgres}"
[[ "$image" =~ ^sha256:[a-f0-9]{64}$ ]] || exit 1
run_args=(--rm --pull=never --network=none --read-only --cap-drop=ALL)
case "$role" in
  starter-work)
    # The entrypoint starts as root to bind :80, then drops to the work user.
    run_args+=(--user 1000:1000)
    recipe=work; base=node
    proof='test "$(id -u)" = 1000 && test "$(id -g)" = 1000 && test "$(node --version)" = "v$KABIRO_STARTER_VERSION" && case "$(git --version)" in "git version "*) ;; *) exit 1 ;; esac' ;;
  starter-postgres)
    recipe=postgres; base=postgres
    proof='test "$(id -u)" -ne 0 && test "$(id -u)" = "$(id -u postgres)" && test "$(id -g)" = "$(id -g postgres)" && case "$(postgres --version)" in "postgres (PostgreSQL) $KABIRO_STARTER_VERSION"|"postgres (PostgreSQL) $KABIRO_STARTER_VERSION ("*) ;; *) exit 1 ;; esac' ;;
  *) echo "Unsupported Starter proof role: $role" >&2; exit 1 ;;
esac
root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
version="$(sed -n "s|^FROM docker.io/library/$base:\\([0-9.]*\\)-.*$|\\1|p" "$root/templates/starter-app/.kabiro/images/$recipe/Dockerfile")"
[[ "$version" =~ ^[0-9]+\.[0-9]+(\.[0-9]+)?$ ]] || exit 1
platform="$(docker image inspect "$image" --format '{{.Os}}/{{.Architecture}}')"
[[ "$platform" == "linux/amd64" || "$platform" == "linux/arm64" ]] || { echo "Unsupported Starter platform: $platform" >&2; exit 1; }
test "$(docker version --format '{{.Server.Os}}/{{.Server.Arch}}')" = "$platform"
docker run "${run_args[@]}" \
  --security-opt=no-new-privileges --cpus=1 --memory=256m \
  --env "KABIRO_STARTER_VERSION=$version" --entrypoint /bin/sh "$image" -ec "$proof"
printf '{"starterImagePackages":true,"role":"%s","platform":"%s","version":"%s","nativeActorLifecycle":false}\n' "$role" "$platform" "$version"
