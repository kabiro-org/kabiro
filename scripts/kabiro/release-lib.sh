# Shared by .github/workflows/images.yaml. Source it; it defines functions only.
release_exists() { docker buildx imagetools inspect "$1" >/dev/null 2>&1; }
release_digest() {
  local d; d="$(docker buildx imagetools inspect "$1" --format '{{.Manifest.Digest}}')"
  [[ "$d" =~ ^sha256:[a-f0-9]{64}$ ]] && printf '%s\n' "$d"
}
release_revision() {
  docker buildx imagetools inspect "$1" --format '{{json .Image}}' |
    jq -r '[.. | objects | select(has("Labels")) | .Labels["org.opencontainers.image.revision"] | select(. != null)] | first // empty'
}
release_children() {
  docker buildx imagetools inspect "$1" --format '{{json .Manifest}}' |
    jq -r 'if .manifests then [.manifests[].digest] else [.digest] end | .[]'
}
release_require_revision() {
  local f; f="$(release_revision "$1")"
  [[ "$f" == "$2" ]] || { echo "$1 exists but was built from '${f:-unknown}', not $2. Choose a new release version."; return 1; }
}
release_sign() {
  cosign verify --certificate-identity-regexp "^https://github.com/${GITHUB_REPOSITORY}/" \
    --certificate-oidc-issuer https://token.actions.githubusercontent.com "$1" >/dev/null 2>&1 || cosign sign --yes "$1"
}
release_combine() {
  local combined="$1" missing; shift
  if release_exists "$combined"; then
    missing="$(comm -23 <(for s in "$@"; do release_children "$s"; done | sort -u) <(release_children "$combined" | sort -u))"
    [[ -z "$missing" ]] || { echo "$combined already exists with different contents. Choose a new release version." >&2; return 1; }
  else
    docker buildx imagetools create --tag "$combined" "$@" >&2
  fi
  release_digest "$combined"
}
