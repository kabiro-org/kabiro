# Contributing to Kabiro

Thank you for your interest in contributing to **Kabiro** — the sovereign software factory for enterprise teams.

## Developer Certificate of Origin (DCO)

All commits must include a `Signed-off-by` trailer certifying that you have the right to submit the work under the Apache-2.0 license:

```sh
git commit -s -m "Describe your change"
```

## Prerequisites & Local Setup

Kabiro uses [mise](https://mise.jdx.dev) for pinned toolchains (`bun`, `node`, `go`, `python`, `kubectl`, `helm`, `kubeconform`, `mkcert`). Always invoke commands via `mise exec --`.

```sh
# 1. Install pinned toolchain and dependencies
mise install
mise exec -- bun install --frozen-lockfile

# 2. Inspect local Kubernetes cluster health, pods, DB migrations & metrics
mise exec -- bun run status

# 3. Build with BuildKit caches & fast Recreate deploy to your local cluster
mise exec -- bun run deploy

# 4. Run a full Helm upgrade or reset to a clean Greenfield DB
mise exec -- bun run upgrade
mise exec -- bun run reset
```

See [deploy/helm/kabiro/README.md](deploy/helm/kabiro/README.md) and [deploy/substrate/README.md](deploy/substrate/README.md) for cluster commissioning, AKS setup, and runtime qualification details.

## Commands & Verification Gates

### Local lifecycle & source checks

| Command | Purpose |
| --- | --- |
| `mise exec -- bun run deploy` | Build with BuildKit caches and fast `Recreate` deploy to the local Kubernetes cluster. |
| `mise exec -- bun run upgrade` | Build, run `helm upgrade --reset-then-reuse-values --wait` (with forward DB migrations), and verify readiness. |
| `mise exec -- bun run reset` | Reset stateful application PVCs for a fresh Greenfield install while preserving voice model cache and TLS/Substrate Secrets. |
| `mise exec -- bun run status` | Print live Helm revision, Pods, `/health/ready`, DB migration status, and internal `/metrics`. |
| `mise exec -- bun run dev` / `build` | Run Vite dev server or build production static SPA assets. |
| `mise exec -- bun run check` | Fast full source gate: `check:docs`, `db:check`, `format:check`, `lint` (incl. `knip --production`, architecture & hygiene rules), `typecheck`, `test:unit`, `connector:check`, `substrate:check`, and `doc-convert:check`. |
| `mise exec -- bun run check:docs` | Validate Markdown fences, local images, links, and heading anchors across all docs. |
| `mise exec -- bun run db:check` / `db:generate` / `db:migrate` | Verify, regenerate, or apply the Drizzle + PostgreSQL baseline (`packages/db/`). |
| `mise exec -- bun run connector:check` / `substrate:check` / `doc-convert:check` | Run Go race tests, `go vet`, and `golangci-lint` for `runtime-connector` (host + Linux Docker), `substrate-control`, and `doc-convert`. |

### Test lanes & release qualification

| Command | Scope & notes |
| --- | --- |
| `mise exec -- bun run test:unit` | Fast unit and domain tests (no external services). |
| `mise exec -- bun run test:controllers [path]` | Database & controller integration tests. Pass an exact file/filter (e.g. `test/integration/tickets.test.ts`), or shard in parallel with `--shard=1/2` and `--shard=2/2`. |
| `mise exec -- bun run test:browser [spec]` | Playwright UI journeys against an owned fixture (real PostgreSQL, native Solid 2 IDE, and compiled Go connector). Supports Playwright `--shard` args. |
| `mise exec -- bun run test:native [filter]` | Native service/runtime integration tests (`runtime:conformance` runs Substrate adapter & Workspace conformance). See [deploy/substrate/README.md](deploy/substrate/README.md). |
| `mise exec -- bun run test:cluster` | Live-cluster installation smoke check against your selected Kubernetes cluster. |
| `mise exec -- bun run check:integration` | Runs `check` plus the full controller suite. |

## Feature Check Index

Map user actions directly to their owning code and focused regression checks:

| User action | Code owner | Focused check |
| --- | --- | --- |
| Manage access or create a Project | [Access](apps/kabiro/src/platform/access/authority.ts), [Projects](apps/kabiro/src/platform/setup/controller.ts) | `bun run test:controllers identity-and-access project-setup`; `bun run test:browser -- test/browser/01-auth-sso-security.spec.ts` |
| Save requirements & Implement exact revision | [Ticket service](apps/kabiro/src/planning/tickets/service.ts), [Delivery](apps/kabiro/src/coding/delivery/controller.ts) | `bun run test:controllers tickets technical-planning` |
| Create Ticket, switch Projects, retain edits | [Desktop commands](apps/kabiro/src/app/desktop/kabiro-workspace-commands.ts), [Ticket editor](apps/kabiro/src/planning/tickets/ticket-workspace.tsx) | `bun run test:browser -- test/browser/03-planning-tickets-inbox.spec.ts` |
| Open Source, IDE, or Workspace | [Workspace](apps/kabiro/src/coding/workspace/api.ts), [Substrate runtime](apps/kabiro/src/coding/runtime/substrate-template.ts) | `bun run test:controllers substrate-workspaces workspace-commands`; `bun run test:browser -- test/browser/05-ide-and-personal-coding.spec.ts` |
| Start Coding or Stop admitted work | [Coding](apps/kabiro/src/agents/agent/controller.ts) | `bun run test:controllers agent-outcomes project-agent-turns` |
| Verify, review & deliver a candidate | [Delivery](apps/kabiro/src/coding/delivery/controller.ts), [Review](apps/kabiro/src/agents/agent/candidate-review.ts), [Evidence Deck](apps/kabiro/src/coding/review/evidence-deck.tsx) | `bun run test:controllers candidate-review-delivery`; `bun run test:browser -- test/browser/06-coding-delivery-and-visual-review.spec.ts` |
| Author or edit the Wiki | [Knowledge](apps/kabiro/src/planning/knowledge/controller.ts) | `bun run test:controllers wiki`; `bun run test:browser -- test/browser/02-project-setup-and-wiki.spec.ts` |
| Qualify installation, backup & isolation | [Chart](deploy/helm/kabiro/README.md), [Substrate](deploy/substrate/README.md) | `bun run test:unit scripts/kubernetes/`; `bun run connector:check` |

See [AGENTS.md](AGENTS.md) for architecture boundaries, Solid 2.0 rules, and review expectations.
