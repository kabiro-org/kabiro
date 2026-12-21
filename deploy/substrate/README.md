# Substrate Operator Profile

Kabiro runs all Project Workspaces, Coding turns, Verification, Previews, and isolated Browsers on **pinned official Substrate v1.0.1** (`agent-substrate/substrate`, commit `20778a6dbb01f13024642851bb592bf67c9fec05`).

- **Recommended production runtime**: **Vanilla Substrate `microvm`** (`ateworker-microvm`, [worker-pool.yaml](worker-pool.yaml)) on KVM-enabled Linux nodes (e.g. Azure AKS `Standard_D8ds_v5` / `D16ds_v5` with local NVMe at `/var/lib/ate/snapshots`). Provides **`userfaultfd` demand-paged memory restore** (~1–3 s warm resume even on multi-GB monorepos) and **`virtio-fs` rootfs** (3–5× faster package install & Git I/O), out of the box with no custom worker image or flag wrapper.
- **Local / non-KVM clusters**: Use `gvisor` (`ateworker-gvisor`) in your `WorkerPool` when running on local Kind or nodes without `/dev/kvm`.

## Runtime responsibilities

- **Kabiro** owns product authority, approvals, execution intent, Workspace locks, and writer ownership.
- **Substrate** owns ActorTemplates, Actor lifecycle, sandbox isolation, egress policy, and durable snapshots.
- **Kabiro Runtime Connector** (`services/runtime-connector`) runs inside each Actor's `work` container as `native-project`, bridging Source, terminals, Git, and declared App previews over a single authenticated WebSocket.
- **Substrate Control Bridge** (`services/substrate-control`) multiplexes gRPC calls to the Substrate API over a persistent stdio daemon.

After first Source admission, the native Actor remains the canonical Source owner:
- **Pause** calls `SuspendActor` (`DURABILITY_MODE_ASYNCHRONOUS` for fast pauses) and verifies `durableSnapshot` with fidelity `MEMORY` or `ROOTFS` (never `VOLUMES`).
- **Resume** restores the original Actor without copying Source or starting AI inference (accepting `SNAPSHOT_STORAGE_STATE_PENDING` directly from the local node cache). `ROOTFS` fallback restarts processes/PTYs cleanly while preserving all files.
- **Warm-Fork Fast-Boot (opt-in for stateless `ROOTFS` templates)**: `seedWarmBase` provisions an isolated, secret-free `warm-base` Actor (`processes: []`, `envScope: null`, `SNAPSHOT_FIDELITY_ROOTFS`, no stateful sidecar `durableDir` volumes), suspends it synchronously, publishes a template-UID-scoped Atespace `Tag`, and deletes the temporary Actor. Subsequent Personal and Ticket Workspaces in that Project automatically fork via `CreateActor(sourceTag)` (falling back cold if the tag is absent or `PENDING`), and the single `work` connector runs atomic `ReconcileForkedCheckout` before starting processes so no stale files, branches, or agent state carry over. User-touched Workspaces are never tagged.

## Qualification scope

- **Recommended production path**: Linux `amd64` or `arm64` Kubernetes cluster (`>= 1.37` on AKS) with official Substrate v1.0.1, **`microvm` (`ateworker-microvm`)** shared multi-replica WorkerPool on KVM + local NVMe nodes, and Kabiro's Helm chart.
- **Local / non-KVM verified path**: Linux `arm64`/`amd64` Kind or non-KVM cluster with official Substrate v1.0.1, **`gvisor`** WorkerPool, and Kabiro's Helm chart.
- **Component & packaging checks**: `bun run connector:check` (host + Linux `-race`), `bun run substrate:check` (`-race`), `bun run test:unit`, and `bun run test:controllers` qualify adapters, charts, and controller invariants without requiring a live cluster.
- **Live native & paid lanes**: Explicitly opt-in via `bun run test:native` and `bun run test:live` using separately owned cluster fixtures; never part of default unit tests.

## Commission Kabiro Router identity

Kabiro connects to the in-cluster Substrate Router (`wss://atenet-router.ate-system.svc`) via mutual TLS using its Pod-projected SPIFFE bundle at `/run/kabiro/substrate-control/credential-bundle.pem` and CA at `/run/kabiro/substrate-control/ca.pem`.

1. Allow only Kabiro Pod's exact SPIFFE identity on the Router:
   `spiffe://cluster.local/ns/<namespace>/sa/<service-account>`
2. Never admit Project/Workspace identities or borrow `ate-system/atenet-client` credentials.
3. Keep kubelet's whole-volume read-only mount (no `subPath` copies) so certificate rotation applies automatically.

## Project images and native preparation

- Every Project defines its direct containers and commands in `.kabiro/actor-template.json` (no nested Docker or Dev Containers).
- Starter projects use digest-pinned `starter-work` and `starter-postgres` images (`templates/starter-app/.kabiro/images/`).
- Imported projects supply their own immutable `@sha256` image references in `.kabiro/actor-template.json`. Private registries require operator-configured worker image-pull credentials; missing trust or auth fails closed without public fallback.
- Default Actor resource reservation is `1000m` CPU / `1536 MiB` RAM (Small Workspace tier, overridable in installation config, frozen per Actor at creation). Pod-owned Substrate bridge, projected CA/token, service-account principal, database, and `runtime-host` artifact defaults are derived automatically when omitted from `configuration.json`.

## Multi-node topology and performance tuning

Use **shared, multi-replica WorkerPools** rather than one WorkerPool per Project (see [worker-pool.yaml](worker-pool.yaml)):

- **Auto-detected multi-replica pools**: Omit `kubernetes.io/hostname` from `spec.template.nodeSelector` and size worker pods above half a node's allocatable RAM (`requests == limits`) backed by Cluster Autoscaler / HPA.
- **Isolate control planes**: Install Substrate with `--cordon-system-infra-components` (`ate.dev/workloadType=ate-system-infra` / `ate-postgres`) and keep Kabiro's control plane and data services off Actor worker nodes.
- **Dedicated local NVMe for snapshots**: Mount local SSD/NVMe at `/var/lib/ate/snapshots` on worker nodes and tune `--sandbox-asset-cache-max-bytes` on `atelet`.
- **Sandbox classes**: Supports both `gvisor` and `microvm` (`ateworker-microvm` on KVM nodes with `userfaultfd` demand-paged memory restore and `virtio-fs` rootfs).
- **High-density node tuning**: Configure `atenet-router --parked-request-budget`, keep `--ateapi-postgres-pool-max-conns` below Postgres `max_connections`, reserve kubelet CPU/memory, and raise `net.ipv4.neigh.default.gc_thresh1/2/3`.

## Pins and build

- [pins.json](pins.json) pins the official Substrate v1.0.1 release/commit and the `ateworker-microvm` and `ateworker-gvisor` multi-arch image digests.
- **Production (`microvm`)**: Use `ghcr.io/agent-substrate/substrate/ateworker-microvm@sha256:c424bf0ca945bf0b4328d40b2709030f56195e90d7a7599a92b74423769111ab` directly ([worker-pool.yaml](worker-pool.yaml)) — vanilla Substrate out of the box, no custom worker image build required.
- **Fallback (`gvisor` on non-KVM / local Kind)**: Use `ghcr.io/agent-substrate/substrate/ateworker-gvisor@sha256:fd0c6a46d6c69d485856171e632906e774594bea9d00011a4d7038be3e084a2a` directly with `sandboxClasses: [{ name: "gvisor" }]` — no custom worker image build required.

Build the unified Actor runtime image (`runtime-host`) with [deploy/runtime-host/Dockerfile](../runtime-host/Dockerfile) (`--target runtime-host`).
