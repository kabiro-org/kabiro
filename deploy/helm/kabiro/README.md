# Kabiro Helm Chart

This chart installs Kabiro on an existing Kubernetes cluster using **pinned official Substrate** as its sole execution runtime. By default it runs as one self-contained appliance (PostgreSQL, Forgejo, OpenBao, Garage S3, Voice, and a built-in **Traefik v3** edge proxy) with optional overrides for managed PostgreSQL and S3.

See [deploy/substrate/README.md](../../substrate/README.md#qualification-scope) for runtime architecture, worker pools, and qualification scope.

## Prerequisites

- **Kubernetes cluster** with Linux `arm64` or `amd64` control-plane nodes and a dynamic RWO `StorageClass` supporting POSIX permissions (set `storageClass` if no default exists).
- **Official Substrate v1.0.1** installed out of the box on a dedicated runtime worker pool matching your target worker architecture (`linux/amd64` or `linux/arm64`), plus durable snapshot storage — **recommended: `microvm` (`ateworker-microvm`)** on KVM + local NVMe nodes ([deploy/substrate/worker-pool.yaml](../../substrate/worker-pool.yaml); use `gvisor` on local Kind / non-KVM nodes). See [deploy/substrate/README.md](../../substrate/README.md).
- **Projected identities & Router trust**:
  - Cluster support for `PodCertificateRequest` and `ClusterTrustBundle` APIs (on **Azure AKS**, use **Kubernetes >= 1.37**, where both APIs are enabled by default; on self-managed clusters running 1.35/1.36, enable the feature gates).
  - Allow Kabiro Pod's exact SPIFFE identity (`spiffe://cluster.local/ns/<ns>/sa/<sa>`) on the native Router ([commissioning steps](../../substrate/README.md#commission-kabiro-router-identity)).
  - Supply Substrate's workspace configuration Secret (`substrate.workspaceConfigurationSecret`) and short-lived provisioner Secret (`substrate.provisionerTokenSecret`).
- **Digest-pinned images**: Supply an immutable `@sha256` Kabiro image and ensure worker nodes can pull the pinned native runtime/starter images ([native image contract](../../substrate/README.md#project-images-and-native-preparation)). For private registries, supply `registryCASecret` with public `ca.crt`.
- **DNS**: Point three DNS records at the `<release>-edge` Service LoadBalancer IP: `<domain>`, `git.<domain>`, and `*.runtime.<domain>`. No separate Ingress Controller or `cert-manager` installation is required.

## Security & Hardening

- All workloads (including the built-in Traefik v3 `edge` proxy) run non-root with read-only root filesystems, dropped capabilities, no privilege escalation, and `RuntimeDefault` seccomp. Short `own-state`/`own-data`/`own-acme` init containers fix initial PVC ownership once on fresh claims.
- The built-in `edge` proxy runs strictly namespace-scoped using Traefik's File Provider — zero cluster-wide RBAC and zero CRDs.
- `networkPolicy.enabled` (default `true`) applies default-deny ingress and allows only exact internal/edge flows (including automatic TCP SSH routing on port `2222`). Native Actors never receive Kabiro ServiceAccount, OpenBao root credentials, or a host Docker socket.
- Kabiro's Router client certificate/key bundle (`/run/kabiro/substrate-control/credential-bundle.pem`) is mounted read-only into Kabiro Pod only and rotated automatically by kubelet.
- Secrets for Project Environments, Model connections, and SSO are encrypted in OpenBao.

## Install

Create the namespace, label it for Substrate API access, and install with your `values.yaml`:

```sh
mise exec -- kubectl create namespace kabiro
mise exec -- kubectl label namespace kabiro ate.dev/api-access=true
mise exec -- helm install kabiro ./deploy/helm/kabiro \
  --namespace kabiro --values private-values.yaml \
  --wait --timeout 10m
mise exec -- helm test kabiro --namespace kabiro
```

### Production example (provider-agnostic — AKS, EKS, GKE, Hetzner, bare metal)

```yaml
image: "myregistry.azurecr.io/kabiro@sha256:..."
domain: "factory.example.com"
tls:
  mode: acme
  acme:
    email: "ops@example.com"
    dnsProvider: "azuredns"        # or cloudflare, hetzner, route53, gcloud, ...
    credentialsSecret: "dns-creds" # omit when using Workload Identity via edge.serviceAccountAnnotations
edge:
  serviceType: LoadBalancer        # single LoadBalancer for HTTP (80), HTTPS (443), and SSH (2222)
substrate:
  workspaceConfigurationSecret: "kabiro-native-configuration"
  provisionerTokenSecret: "kabiro-native-provisioner"
```

With `tls.mode: acme`, Traefik issues and renews public Let's Encrypt wildcard certificates (`<domain>`, `git.<domain>`, `*.runtime.<domain>`) automatically via DNS-01 and no custom `kabiro-ca.pem` is required (omit `kabiroCAFile` in `configuration.json`).

### Azure AKS checklist

1. Provision AKS with **Kubernetes >= 1.37** (GA/LTS with native `PodCertificateRequest` and `ClusterTrustBundle`) and Azure CNI Powered by Cilium (for `NetworkPolicy` enforcement).
2. Create two Linux node pools: a system/control pool for Kabiro + data services, and a dedicated **microVM** runtime worker pool on KVM-enabled VMs with local NVMe (e.g. `Standard_D8ds_v5` or `Standard_D16ds_v5`, tainted `kabiro.dev/role=runtime:NoSchedule`, local NVMe mounted at `/var/lib/ate/snapshots`, `deploy/substrate/worker-pool.yaml`).
3. Install Vanilla Substrate v1.0.1 (`kubectl-ate install`), apply `deploy/substrate/worker-pool.yaml`, and commission Kabiro's SPIFFE identity on `atenet-router`.
4. Install Kabiro with `domain`, `tls.mode: acme`, and `edge.serviceType: LoadBalancer`, then point `<domain>`, `git.<domain>`, and `*.runtime.<domain>` at `kubectl -n kabiro get svc kabiro-edge`.

### Key Helm values

| Value | Default / Purpose |
| --- | --- |
| `image` | Required immutable `@sha256` Kabiro application image. |
| `domain` | Single source of truth deriving `https://<domain>`, `https://git.<domain>`, `*.runtime.<domain>`, and SSH `<domain>:2222`. |
| `publicURL` / `forgejoPublicURL` | Optional explicit origin overrides (derived automatically from `domain` when omitted). |
| `edge.enabled` / `edge.serviceType` | Built-in Traefik v3 edge proxy (`true`, `LoadBalancer` for cloud; `ClusterIP` + `edge.hostPorts=true` for Kind). |
| `tls.mode` | `local` (installation CA + auto-renewal), `acme` (public Let's Encrypt DNS-01 wildcard), or `secret` (operator TLS Secret). |
| `tls.acme.{email,dnsProvider,credentialsSecret}` | Provider-agnostic Let's Encrypt DNS-01 settings (all `lego` providers supported). |
| `ssh.enabled` / `ssh.port` | Native TCP SSH gateway (default `true`, port `2222`, automatically fronted by `edge` on the same LoadBalancer). |
| `substrate.workspaceConfigurationSecret` | Secret holding Substrate API/Atespace configuration. |
| `substrate.provisionerTokenSecret` | Secret holding the separately rotated global Owner token. |
| `starterImages.{platform,development,postgres}` | Optional digest-pinned starter image overrides (`linux/arm64` or `linux/amd64`). |
| `postgres.enabled=false` + `externalDatabase.existingSecret` | Point at managed PostgreSQL. |
| `objectStorage.enabled=false` + `externalObjectStorage.*` | Point at managed S3 instead of bundled Garage. |
| `nodeSelector` / `tolerations` / `podDisruptionBudget.enabled` | Pin control-plane pods off runtime worker nodes and enable multi-node PDBs. |
| `metrics.serviceMonitor.enabled` | Render a Prometheus Operator `ServiceMonitor` scraping `<release>-internal:3000/metrics`. |
| `maintenance.fenceOnUpgrade` | Default `false`. Set `true` for strict maintenance-fenced upgrades. |
| `voice.enabled` | Built-in cluster Speech-to-Text (`kabiro-voice`) for offline browser voice dictation. |

## Local development

For daily local Kubernetes iteration, use the root `package.json` commands:

```sh
mise exec -- bun run status   # Live Helm revision, pods, /health/ready, DB & metrics
mise exec -- bun run deploy   # BuildKit cached build + fast Recreate deploy (~10–15s)
mise exec -- bun run upgrade  # Build + helm upgrade --reset-then-reuse-values + helm test
mise exec -- bun run reset    # Fresh Greenfield PVC reset (keeps voice cache & TLS/Substrate Secrets)
mise exec -- bun run connect  # Loopback port-forwards for development=true local Helm installs
```

## Upgrades & Observability

- **RWO-safe upgrades**: `deploy/kabiro` uses `Recreate` with a `preStop` readiness drain (`rm -f /tmp/kabiro-ready.json && sleep 3`) so the old Pod releases the ReadWriteOnce `kabiro-state` claim before the replacement attaches it, avoiding multi-node Multi-Attach deadlocks.
- **Forward database migrations**: Fresh databases initialize from `packages/db/migrations/0001_baseline.sql`. Existing installations automatically apply sequential forward migrations (`0002_*.sql` ff.) transactionally under a PostgreSQL advisory lock with SHA-256 verification. Chart rollback is not a database rollback.
- **Prometheus metrics**: Served on `GET /metrics` only on internal/cluster/loopback hosts (`404` on public Edge).

## Backups & Restore

`backup.enabled` (default `true`) provisions `<release>-backup` (`backup.schedule`, default `17 2 * * *`), a retained 40 GiB PVC (`backup.size`) held by `<release>-backup-store`, and `backup.retention` (default `7` complete sets).

Trigger an on-demand backup:

```sh
kubectl -n kabiro create job "manual-backup-$(date +%s)" --from=cronjob/kabiro-backup
```

Each run holds a nonblocking lock at `/backup/.lock` and captures all five components in order before writing `COMPLETE` and running optional offsite `rclone` sync:

| Step | Artifact in `<timestamp>/` | Method |
| --- | --- | --- |
| PostgreSQL | `postgres.dump` | `pg_dump --format=custom` verified with `pg_restore --list` |
| Forgejo | `forgejo.tar.gz`, `forgejo.dump` | `forgejo dump` of repos, data, and `app.ini` + PostgreSQL `forgejo` database `pg_dump --format=custom` verified with `pg_restore --list` |
| Objects | `objects/` | `rclone sync` of Garage bucket (`objects-changed/<timestamp>/` for prior versions) |
| OpenBao | `openbao.snap` | `bao operator raft snapshot save` via `kabiro-backup` AppRole |
| State | `state.tar.gz` | Read-only tar of Kabiro state claim |

- Failed steps write `<step>.failed`; `COMPLETE`, pruning, and offsite copy run only when every step succeeds.
- `backup.execTimeoutSeconds` (default `1800`) bounds each `kubectl exec` attempt so stalled streams cannot hang or forge completion.
- Validate a backup archive with `mise exec -- bun scripts/kubernetes/restore-check.ts <backup-dir>`.

## Operating Kabiro

- **Workspace persistence**: After first Source admission, the native Actor owns canonical files. Pause calls `SuspendActor` (`DURABILITY_MODE_ASYNCHRONOUS` for fast pauses/idle-preempt, `DURABILITY_MODE_SYNCHRONOUS` when publishing a shared project base tag, `MEMORY` preferred, `ROOTFS` cold fallback); Resume wakes the original Actor without copying Source or starting AI inference.
- **Coding Stop & Delivery**: Stopping active Coding confirms cancellation across the session tree before snapshotting. Verification and independent review bind to the exact commit before human Delivery approval or eligible explicit delegation.
- **Uninstall**: `helm uninstall` retains PVCs and Secrets by design so project source and credentials are never silently destroyed.
