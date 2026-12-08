# Substrate Operator Profile

Kabiro runs all Project Workspaces, Coding turns, Verification, Previews, and isolated Browsers on **pinned official Substrate v1.0.1** (`agent-substrate/substrate`, commit `20778a6dbb01f13024642851bb592bf67c9fec05`) using gVisor (`runsc`) or Cloud Hypervisor microVM workers.

## Runtime responsibilities

- **Kabiro** owns product authority, approvals, execution intent, Workspace locks, and writer ownership.
- **Substrate** owns ActorTemplates, Actor lifecycle, sandbox isolation, egress policy, and durable snapshots.
- **Kabiro Runtime Connector** (`services/runtime-connector`) runs inside each Actor as `native-parent` / `child`, bridging Source, terminals, and declared App previews over authenticated WebSockets.
- **Substrate Control Bridge** (`services/substrate-control`) multiplexes gRPC calls to the Substrate API over a persistent stdio daemon.

After first Source admission, the native Actor remains the canonical Source owner:
- **Pause** calls synchronous `SuspendActor` (`DURABILITY_MODE_SYNCHRONOUS`) and verifies `durableSnapshot.state=COMPLETED` with fidelity `MEMORY` or `ROOTFS` (never `VOLUMES`).
- **Resume** restores the original Actor without copying Source or starting AI inference. `ROOTFS` fallback restarts processes/PTYs cleanly while preserving all files.

## Qualification scope

- **Primary verified product path**: Linux `arm64` Kubernetes cluster with official Substrate v1.0.1, gVisor worker profile, shared multi-replica WorkerPool, and Kabiro's Helm chart.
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
- Default Actor resource reservation is `1500m` CPU / `3072 MiB` RAM (overridable in installation config, frozen per Actor at creation).

## Multi-node topology and performance tuning

Use **shared, multi-replica WorkerPools** rather than one WorkerPool per Project (see [worker-pool.yaml](worker-pool.yaml)):

- **Auto-detected multi-replica pools**: Omit `kubernetes.io/hostname` from `spec.template.nodeSelector` and size worker pods above half a node's allocatable RAM (`requests == limits`) backed by Cluster Autoscaler / HPA.
- **Isolate control planes**: Install Substrate with `--cordon-system-infra-components` (`ate.dev/workloadType=ate-system-infra` / `ate-postgres`) and keep Kabiro's control plane and data services off Actor worker nodes.
- **Dedicated local NVMe for snapshots**: Mount local SSD/NVMe at `/var/lib/ate/snapshots` on worker nodes and tune `--sandbox-asset-cache-max-bytes` on `atelet`.
- **Sandbox classes**: Supports both `gvisor` and `microvm` (`ateworker-microvm` on KVM nodes with `userfaultfd` demand-paged memory restore and `virtio-fs` rootfs).
- **High-density node tuning**: Configure `atenet-router --parked-request-budget`, keep `--ateapi-postgres-pool-max-conns` below Postgres `max_connections`, reserve kubelet CPU/memory, and raise `net.ipv4.neigh.default.gc_thresh1/2/3`.

## Pins and build

- [pins.json](pins.json) pins the official Substrate v1.0.1 commit, Worker/CLI checksums, and gVisor nightly archive SHA256/SHA512 checksums.
- [internal_flags.json](internal_flags.json) is embedded in `Worker.Dockerfile` (`--tar-timestamp-resolution=nanoseconds` is required for reliable incremental snapshots).

Build and push the pinned worker image for your target architecture (`arm64` or `amd64`):

```sh
mise exec -- bun --no-env-file scripts/runtime/substrate-profile-command.ts assets "$OUT" "$ARCH"
mise exec -- bun --no-env-file scripts/runtime/substrate-profile-command.ts verify-assets "$OUT/gvisor.tar.zstd" "$ARCH"
docker build --platform "linux/$ARCH" -f deploy/substrate/Worker.Dockerfile -t "$REGISTRY/worker:rootfs-ns" .
docker push "$REGISTRY/worker:rootfs-ns"
```

Build the unified Actor runtime image (`runtime-host`) with [deploy/runtime-host/Dockerfile](../runtime-host/Dockerfile) (`--target runtime-host`).
