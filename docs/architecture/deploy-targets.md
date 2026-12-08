# ADR: System Topology Canvas & Deploy Targets

- **Status:** Accepted
- **Date:** 2026-12-06
- **Scope:** Kabiro Software Factory (`apps/kabiro`, `packages/domain`, `packages/db`, `deploy/`)

## Context

Kabiro owns the full software delivery lifecycle up to immutable releases (`apps/kabiro/src/coding/releases/`) and bounded OpenTelemetry intake (`apps/kabiro/src/integrations/monitoring/`), plus native Apache-2.0 Agents Studio (`apps/kabiro/src/agents/project-agents/`). Across both application projects and AI agent projects, teams hit the same last-mile gap between an immutable Release and a running production system — while needing a single visual mental model of what exists in an environment, what a release will change, and how it is behaving in production.

## Decisions

### 1. Preserve the Software Factory boundary
- Kabiro **never** hosts customer production traffic, manages 24/7 production SLAs, or stores high-volume APM log lakes.
- If Kabiro is stopped or restarted, every deployed production application and agent keeps running undisturbed in the customer's own cloud or cluster.

### 2. One unified model for apps, serverless functions, datastores, and AI agents
- Web services, serverless functions (AWS Lambda, Cloudflare Workers), databases, queues, Mastra agents, workflows, and chat/voice channels are modeled uniformly as components of the same project system.
- There is no separate "agent-only" deployment runtime inside Kabiro.

### 3. Git as the single source of truth + thin `graph / plan / apply` contract
- Infrastructure definitions live as typed code in the project repository — never locked inside a proprietary GUI database.
- Kabiro speaks a small, engine-agnostic JSON contract (`graph`, `plan`, `apply`), with **Pulumi TypeScript** as the first concrete driver (supporting containers, serverless, managed databases, Kubernetes, AWS, GCP, Azure, Cloudflare, and Hetzner).
- Visual edits on the canvas hand off cleanly to Kabiro's Orchestrator with structured context so coding agents author reviewable IaC diffs rather than maintaining bespoke cloud resource forms.

### 4. Single modern connection path: Direct Cloud Connect
- Because Kabiro runs self-hosted inside the customer's own Kubernetes cluster, targets use one consistent **Direct Cloud Connect** path (no hybrid multi-mode confusion):
  - **AWS / GCP / Azure:** short-lived **OIDC** federation (connect once via Role ARN; every job mints temporary tokens automatically).
  - **Cloudflare / Hetzner / Kubernetes:** connect once via a scoped API token / kubeconfig stored in an isolated OpenBao namespace (`deploy-targets/<project>/<target>`).
- Target credentials and optional write-only target runtime secrets are **strictly invisible** to Coding Workspaces, AI coding agents, and development/staging preview environments.
- Enterprise teams may reference existing external secret stores (`secretRef`) under collapsed **Advanced** settings.

### 5. Opinionated zero-jargon state and state-of-the-art safety
- **Default state storage:** Encrypted inside Kabiro's built-in Garage object store (included automatically in Kabiro's 5-component backup routine), requiring zero manual bucket setup. Enterprise operators may optionally configure an external S3/GCS/Azure Blob backend under **Advanced**.
- **Drift & concurrency:** Every `Plan` performs a pre-plan `refresh` against live cloud state to surface manual remote changes honestly, uses distributed state locking, and freezes a `plan_hash` for the exact approved Release commit.
- **Failure & rollback:** Interrupted or ambiguous applies transition to `uncertain` (never presented as success) with a 1-click `Refresh / Plan` reconciliation path and no blind auto-rollback. Rollback is promoting the previous immutable Release (`vX.Y.Z`) through the same `Plan -> Approve -> Apply` flow.

### 6. Shared `System` topology canvas for Brownfield and Greenfield
- A top-level **`System`** workspace in the project dock renders a flat, Railway/Dash0-inspired 2D architecture canvas in two modes on the same surface:
  - **Observed (Brownfield — Stage 1):** Works immediately for any project with zero cloud credentials by synthesizing repository structure (services, datastores, Mastra agents & workflows), connected MCPs, latest confirmed releases, and live OpenTelemetry (`service.name`, `service.version`, `deployment.environment.name`, error rates, latencies, and incidents).
  - **Managed (Greenfield / Pulumi — Stage 2):** Overlays structured `+ / ~ / -` `Plan` diffs, approval gates, `Apply` status, and live URLs onto the exact same canvas, and automatically wires `KABIRO_OTEL_ENDPOINT`, `service.version`, and `deployment.environment.name` into deployed production targets so app errors feed `monitoring/` and `gen_ai.*` traces feed Agents Studio.

### 7. Role boundaries
- **Contributor:** No access to the `System` canvas, infrastructure targets, or deployments (same boundary as IDE and Environments).
- **Developer:** May inspect the `System` canvas, evolve IaC via the Orchestrator, run `Plan`, and apply non-production targets (`development` / `staging`).
- **Project Manager:** Configures Deploy Targets in streamlined Project Settings and holds the mandatory approval gate for `production` applies.

## Phased Rollout

- **Stage 0 (this ADR):** Record boundaries, security invariants, and contract.
- **Stage 1:** Extract `service.version` on non-GenAI OTLP spans, streamline Project Settings navigation, and ship the live **Observed** `System` topology canvas in the project dock.
- **Stage 2:** Persist `deploy_target` and `release_promotion`, open the `deploy-targets/<project>/<target>` OpenBao namespace, and ship the first end-to-end **Managed** Pulumi TypeScript `refresh -> plan -> approve -> apply` slice.
- **Stage 3:** Run real Pulumi TypeScript `refresh -> preview` and `up` inside hardened, ephemeral zero-privilege Kubernetes Pods (`automountServiceAccountToken: false` with scoped projected OIDC tokens only when requested, automatic encrypted Kabiro Garage S3 state backend with per-target HMAC passphrase, automatic `KABIRO_OTEL_ENDPOINT` injection, strict log secret-scrubbing, honest `uncertain` recovery, and 1-click starter scaffolding into Forgejo).
- **Stage 4:** Unify **Topology**, **Releases & Rollback**, **Signals & Incidents**, and **Targets** inside the top-level **System & Delivery Studio** (decluttering Project Settings), expose Kabiro's signed RS256 OIDC Discovery & JWKS endpoints (`/api/deploy-oidc/.well-known/openid-configuration` & `/api/deploy-oidc/jwks.json`) for AWS/GCP/Azure workload identity with provider-guided setup snippets and live **Test connection** checks, parse `infra/*.ts` Pulumi resources & `dependsOn` edges directly into the Topology Canvas, and add Component Starter handoffs, live node plan-diff badges (`+ / ~ / ↻ / -`), and persisted Drag-to-Arrange canvas layouts.
