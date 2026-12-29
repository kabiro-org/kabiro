# Project release recipe

Adaptable Kubernetes release example (source-only Projects need no release config).

Add a `"release"` section to `.kabiro/system.json` (e.g. `{ "schemaVersion": 1, "images": ["web"], "chart": "app" }`), and copy `kabiro-release.yml` → `.forgejo/workflows/kabiro-release.yml`,
`publish.mjs` → `.kabiro/publish.mjs`, and `chart/` → `deploy/chart/`, then adapt build, port, and health checks.
Requires an HTTPS Forgejo public origin with trusted TLS; the runner uses Node's proxy/CA trust without relaxing TLS.

- The `release` object in `.kabiro/system.json` declares `images`, optional `chart`, and/or `files` (generic package uploads at
  `/api/packages/{owner}/generic/{name}/{version}/{filename}`).
- The `publish` workflow builds the image, reads back its immutable digest, stamps `deploy/chart/values.yaml`,
  and pushes the Helm OCI chart last. Never reuse versions or add production credentials to the workflow.

## External consumption

Create scoped read credentials in **Project Settings → Releases → External access** (repository reader vs package reader).
`argocd-application.yaml` is an operator-owned example using Argo's native OCI polling (`enableOCI: "true"`).
Supply workload `imagePullSecrets` separately in the destination namespace.

## Verification

```sh
mise exec -- bun run test:controllers project-releases
mise exec -- bun run test:native native-project-releases
KABIRO_RUN_ARGO_RELEASE_PROOF=1 mise exec -- bun run test:native native-project-releases
mise exec -- bun run test:live native-publication.live
```

The `native-publication.live` lane requires the commissioned native setup in
[the Substrate profile](../../deploy/substrate/README.md).
