#!/usr/bin/env bash
set -euo pipefail
zeros="$(printf '0%.0s' {1..64})"
chart=(deploy/helm/kabiro --namespace kabiro
  --set "image=ghcr.io/example/kabiro@sha256:$zeros"
  --set domain=kabiro.local
  --set substrate.workspaceConfigurationSecret=native-workspaces
  --set substrate.provisionerTokenSecret=native-provisioner)
mise exec -- helm lint "${chart[@]}"
mise exec -- helm template kabiro "${chart[@]}" \
  | mise exec -- kubeconform -strict -summary -ignore-missing-schemas -kubernetes-version 1.35.0
