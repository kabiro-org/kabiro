<p align="center">
  <a href="https://kabiro.org">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="assets/brand/kabiro-banner-dark.jpg" />
      <img src="assets/brand/kabiro-banner-light.jpg" alt="Kabiro — The Sovereign Open Software Factory" width="100%" />
    </picture>
  </a>
</p>

<p align="center">
  <a href="LICENSE"><img alt="License: Apache-2.0" src="https://img.shields.io/badge/License-Apache_2.0-2d4c51.svg" /></a>
  <a href="https://github.com/kabiro-org/kabiro/releases"><img alt="Releases" src="https://img.shields.io/github/v/release/kabiro-org/kabiro?include_prereleases&color=2d4c51" /></a>
  <a href="https://github.com/kabiro-org/kabiro/discussions"><img alt="Discussions" src="https://img.shields.io/badge/Community-Discussions-2d4c51.svg" /></a>
  <a href="https://kabiro.org"><img alt="Website" src="https://img.shields.io/badge/Website-kabiro.org-18211e.svg" /></a>
</p>

# Kabiro — The Sovereign Open Software Factory

**Self-hosted, requirements-first software engineering with autonomous coding agents, isolated Kubernetes Workspaces, independent verification, and DORA-ready provenance.**

Import any private or public Git repository, approve exact requirement revisions, and let coding agents implement changes inside isolated Kubernetes Workspaces powered by **pinned official Substrate** (`microVM` / `gVisor`, Linux `arm64` & `amd64`). Independent sandbox verification, visual Evidence Decks, and configurable approval policies gate every delivery before merge. **Apache-2.0. Zero telemetry.**

[Quickstart](#quickstart) · [Product Tour](#product-tour) · [Capabilities](#capabilities) · [MCP & SSH](#local-agents--ides-via-mcp-and-ssh) · [Architecture](#architecture) · [Contributing](CONTRIBUTING.md)

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/screens/board-dark.jpg" />
  <img alt="Kabiro project board with Ideas, Specs, Building, Review, and Completed lanes alongside the floating Single Companion and Liquid Glass Satellite Pill" src="assets/screens/board-light.jpg" width="100%" />
</picture>

## Quickstart

### Deploy on Kubernetes (Production Appliance)

Install [official Substrate v1.0.1](deploy/substrate/README.md) on a dedicated `microVM` or `gVisor` worker node pool ([worker-pool.yaml](deploy/substrate/worker-pool.yaml); on Azure AKS use Kubernetes >= 1.37), then deploy Kabiro as one self-contained appliance:

```sh
mise exec -- kubectl create namespace kabiro
mise exec -- kubectl label namespace kabiro ate.dev/api-access=true
mise exec -- helm install kabiro ./deploy/helm/kabiro \
  --namespace kabiro --values private-values.yaml \
  --wait --timeout 10m
```

The Helm chart bundles PostgreSQL, Forgejo, OpenBao, Garage S3, offline Voice, and a namespace-scoped **Traefik v3** edge proxy exposing HTTPS, wildcard `*.runtime.<domain>` App Previews, and TCP Workspace SSH (`2222`) over a **single LoadBalancer** — with built-in Let's Encrypt DNS-01 wildcard TLS (`tls.mode=acme`), no extra Ingress Controller or `cert-manager`, and optional overrides for managed PostgreSQL and S3. See the [Helm chart guide](deploy/helm/kabiro/README.md) for AKS, production values, backups, and upgrades.

### Point your coding agent here (Local Dev & Evaluation)

Paste this into your coding agent (OpenCode, Claude Code, Codex, Cursor, etc.) from a clone of this repository:

```text
Set up Kabiro locally with mise: run `mise install` and `mise exec -- bun install --frozen-lockfile`,
then read `CONTRIBUTING.md` and `deploy/helm/kabiro/README.md`. Inspect the local Kubernetes cluster
with `mise exec -- bun run status`, deploy with `mise exec -- bun run deploy`, and verify `/health/ready`.
```

**First run:** Sign in to import any private Git repository from GitHub, GitLab, Azure DevOps, Bitbucket, or self-hosted Git with a single URL + scoped PAT deep-link (zero OAuth-app setup), or launch **My Sandbox** — a live full-stack starter app pre-seeded with three buildable tickets.

## Product Tour

### 1. Evidence Deck, Independent Safety Proof & Run Receipt

Every candidate commit runs exact-commit CI and an **independent Review Agent** inside an ephemeral Verification Sandbox (no git push credentials, no production secrets). Reviewers scan a screenshot-first **Evidence Deck** (`Expected` vs. `Observed` filmstrip + click-to-pin feedback), an honest **Blast-Radius Safety Proof (Level 1–5)**, and a quiet **Run Receipt** (`~$0.47 · 3m 15s`) — then ship with 1-click **Publish** or **Fix & auto-deliver** (Carried Approval).

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/screens/review-dark.jpg" />
  <img alt="Kabiro Review Evidence Deck with CI verification, screenshot filmstrip, Expected vs Observed evidence, Run Receipt, and Publish approval chrome" src="assets/screens/review-light.jpg" width="100%" />
</picture>

### 2. Isolated Kubernetes Workspaces, Native Browser IDE & Live Steering

Open any Project or Ticket Workspace in the browser-only **Solid 2 + Monaco + LSP + xterm.js IDE** (zero per-user IDE pods) with live App Previews (`*.runtime.<domain>`) and durable **Memory Suspend / Resume**. The left-docked **Single Companion** binds directly to the active Workspace: inject **Live Steering** notes without hard aborts, rewind linearly to any checkpoint without force-pushes, or **Take over** / **Hand back** with clean per-author `git blame` attribution.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/screens/ide-dark.jpg" />
  <img alt="Kabiro native Solid 2 browser IDE with Monaco LSP editor, file explorer, live services, and left-docked Single Companion" src="assets/screens/ide-light.jpg" width="100%" />
</picture>

### 3. FinOps, Budget Caps & DORA Enterprise Governance

Track observed spend, **Cost / delivered ticket**, **First-pass rate**, cache-hit efficiency, and live compute sandboxes per Project or across the installation. Enforce **hard monthly and per-run USD/token circuit breakers**, fail-closed **Model Connection Allowlists** (e.g. EU-only Azure or on-prem vLLM), a 3-way **Delivery Policy** (`Standard`, `Human approval`, or technical **Four-eyes** separation of duties), and 1-click **SLSA / in-toto Provenance Bundles (`.json`)** per Release and delivered Ticket.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/screens/governance-dark.jpg" />
  <img alt="Kabiro Usage and FinOps governance view showing Est. spend, Cost per delivered ticket, First-pass rate, active sandboxes, and model breakdown" src="assets/screens/governance-light.jpg" width="100%" />
</picture>

## Capabilities

| Pillar | What Kabiro provides |
| --- | --- |
| **Requirements-First Planning & Single Companion** | Manual-first Tickets, Specs, and Wiki — reading or saving never triggers unsolicited inference. One unified Companion follows you from Board to IDE with a deterministic attention & live-activity Satellite Pill (P1–P4). |
| **Isolated Substrate Workspaces & Auto-Setup** | Native containers defined in `.kabiro/system.json` (or instant default fallback), automatic Factory Readiness onboarding, digest-pinned **Kaniko Work-Image Builder** into internal Forgejo OCI registry, and durable Suspend/Resume. |
| **Parallel Delivery & Merge Queue** | Persistent serial **FIFO Merge Queue** (clean integrations re-verify CI without redundant human re-approval; conflicts evict cleanly with 1x repair), dependency-ordered **Epic Runs** in Waves, and passive **Scope Overlap** warnings. |
| **Independent Verification & Visual Review** | Exact-commit CI, ephemeral Verification Sandbox with Blast-Radius **Safety Proof (Levels 1–5)**, screenshot-first **Evidence Deck** + Live Preview Demo-Login, Carried Approval, and quiet Run Receipts. |
| **Enterprise Security & DORA Compliance** | `microVM` / `gVisor` isolation, restricted TLS egress, OpenBao secret encryption, fail-closed **Model Connection Allowlists**, hard monthly & per-run **Budget Caps**, **Four-eyes Delivery Policy**, immutable **Delivery Records**, and **Provenance Bundles**. |

## Local agents & IDEs via MCP and SSH

Connect VS Code, Cursor, Zed, Neovim, or local coding agents (`opencode`, Claude Code, Codex) directly to Kabiro's requirements, Wiki, Verification, Review, and isolated Substrate compute. Authentication uses OAuth PKCE, PATs, or registered SSH public keys — source trees, browser sessions, and secrets stay inside your cluster.

```sh
# Connect your local coding agent via remote MCP (OAuth PKCE or PAT)
opencode mcp add kabiro --url https://YOUR_KABIRO/api/mcp
```

- **Read-only factory context & Workspace control**: `listTickets`, `getTicket`, `listWikiPages`, `searchWiki`, `getChangeDelivery`, and `getWorkspaceSsh` never wake paused compute or start inference. Workspace lifecycle, file tools, SHA-256 transfers (up to 128 MiB), and persistent remote terminals wake paused compute on demand.
- **Native Remote-SSH gateway (`:2222`)**: Direct OpenSSH access fronted by the built-in Traefik LoadBalancer tunnels into an embedded pure-Go SSH server in `runtime-connector` (no `sshd` in Project images, loopback-only forwarding, zero listening TCP port inside the sandbox).

## Architecture

Kabiro owns product authority, approvals, governance, and execution intent; pinned official **Substrate** owns Actor lifecycle and snapshots through Kabiro's adapters. See [qualification scope](deploy/substrate/README.md#qualification-scope) for runtime profiles and native preparation.

| Path | Responsibility |
| --- | --- |
| `apps/kabiro/` | Static Solid 2 + TanStack Router SPA, typed Bun AOT RPC (`/_rpc/*`) with SSE live reads, Orchestrator, native browser IDE, System Studio, and domain slices. |
| `packages/` | Pure domain rules (`domain`), Drizzle PostgreSQL schema & sealed baseline (`db`), Better Auth + SSO (`auth`), and Forgejo adapter (`forge`). |
| `services/` | Static Go runtime binaries (`CGO_ENABLED=0`): `runtime-connector` (in-Actor connector & SSH gateway), `substrate-control` (Substrate router bridge), and `doc-convert`. |
| `deploy/` | Self-contained [Helm chart](deploy/helm/kabiro/README.md), [Substrate operator profile](deploy/substrate/README.md), and pinned container images. |
| `test/` | Full-stack Playwright journeys (`test/browser/`), controller/database/native integration suites (`test/integration/`), and shared fixtures. |
| `docs/adr/` | Accepted Architecture Decision Records covering the core design contracts below. |

### Architecture Decision Records

- [ADR-0001](docs/adr/0001-single-companion-across-planning-and-ade.md) — Single Companion across Planning and ADE (Three-Layer Model & Satellite Pill)
- [ADR-0002](docs/adr/0002-review-evidence-deck-and-safety-proof.md) — Review Evidence Deck, Independent Safety Proof (L1–5), Carried Approval & Run Receipt
- [ADR-0003](docs/adr/0003-onboarding-and-distribution-model.md) — Self-Hosted Onboarding, Personal Sandbox (`My Sandbox`), Repo Import & Kaniko Work-Image Builder
- [ADR-0004](docs/adr/0004-parallel-delivery-and-merge-queue.md) — Parallel Delivery, Serial FIFO Merge Queue, Epic Runs & Scope Overlap
- [ADR-0005](docs/adr/0005-live-steering-and-human-handover.md) — Live Steering, Linear Checkpoints & Zero-Friction Human Handover
- [ADR-0006](docs/adr/0006-dora-compliance-and-enterprise-governance.md) — DORA Provenance Bundles, Model Connection Allowlists, Budget Caps & Delivery Policies

---

*Named after **Kabeirô** and the **Kabeiroi** of Greek antiquity — divine master smiths and protectors of seafarers: disciplined craft inside isolated build environments, safe navigation through clear governance.*

Built with Solid 2, TanStack Router, Bun, PostgreSQL, Go, Substrate, Forgejo, and OpenBao.  
[Contributing & Test Lanes](CONTRIBUTING.md) · [Agent Policy](AGENTS.md) · [Governance](GOVERNANCE.md) · [Security](SECURITY.md) · [License](LICENSE)
