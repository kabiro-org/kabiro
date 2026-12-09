<p align="center">
  <a href="https://kabiro.org">
    <img src="assets/brand/kabiro-banner.png" alt="Kabiro — The Sovereign Open Software Factory" width="100%" />
  </a>
</p>

<p align="center">
  <a href="LICENSE"><img alt="License: Apache-2.0" src="https://img.shields.io/badge/License-Apache_2.0-3f5e63.svg" /></a>
  <a href="https://github.com/kabiro-org/kabiro/releases"><img alt="Releases" src="https://img.shields.io/github/v/release/kabiro-org/kabiro?include_prereleases&color=3f5e63" /></a>
  <a href="https://github.com/kabiro-org/kabiro/discussions"><img alt="Discussions" src="https://img.shields.io/badge/Community-Discussions-3f5e63.svg" /></a>
  <a href="https://kabiro.org"><img alt="Website" src="https://img.shields.io/badge/Website-kabiro.org-1d211d.svg" /></a>
</p>

# Kabiro — The Sovereign Open Software Factory

**Self-hosted, requirements-first software development with autonomous coding agents.**
Import your repository with a native `.kabiro/actor-template.json`, define and approve requirements, and let coding agents implement changes inside isolated Kubernetes Workspaces. Exact-commit verification and independent QA review gate every change before you explicitly approve delivery.

Built on Kubernetes for Linux `arm64` and `amd64`, using **pinned official Substrate** (gVisor + native ActorTemplates) as its sole execution runtime. See [qualification scope](deploy/substrate/README.md#qualification-scope) for the live ARM product path versus component and packaging checks. **Apache-2.0. No telemetry.**

> **Why “Kabiro”?** Named after *Kabeirô* (sea nymph and consort of Hephaestus, god of the forge) and the *Kabeiroi* of Greek antiquity — divine master smiths and protectors of seafarers. Kabiro unites both principles for software engineering: **disciplined craft** inside isolated build environments and **safe navigation** through clear governance and human approval gates.

[Quickstart](#quickstart) · [Features](#features) · [Local agents & IDEs via MCP and SSH](#local-agents--ides-via-mcp-and-ssh) · [Architecture](#architecture) · [Commands and test lanes](#commands-and-test-lanes) · [Install](#install)

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/lifecycle-dark.svg">
  <img alt="Idea, Interview, Requirements, Design, Build, Review, Deliver and Learn. People approve requirements and delivery." src="assets/lifecycle-light.svg" width="100%">
</picture>

## Quickstart

### Point your coding agent here

Paste this into your coding agent (OpenCode, Claude Code, Codex, Cursor, etc.) from a clone of this repo:

> Set up Kabiro locally using [mise](https://mise.jdx.dev): run `mise install` and `mise exec -- bun install --frozen-lockfile`, then check `README.md` and `deploy/helm/kabiro/README.md`. Inspect the local cluster with `mise exec -- bun run status` (or connect to a Helm installation with `mise exec -- bun run connect`), deploy changes with `mise exec -- bun run deploy`, and verify `/health/ready`.

### Run it yourself

**Prerequisites:** [mise](https://mise.jdx.dev) (installs pinned Bun, Node, Go, Python, `kubectl`, `helm`, `kubeconform`, `mkcert`), Docker/OrbStack, and a Kubernetes cluster with official Substrate commissioned (see [deploy/helm/kabiro/README.md](deploy/helm/kabiro/README.md) and [deploy/substrate/worker-pool.yaml](deploy/substrate/worker-pool.yaml)).

```sh
# 1. Install pinned toolchain and dependencies
mise install
mise exec -- bun install --frozen-lockfile

# 2. Check live cluster health, pods, DB migrations & metrics
mise exec -- bun run status

# 3. Build & fast Recreate deploy to your local Kubernetes cluster
mise exec -- bun run deploy

# 4. Run a full Helm upgrade + helm test, or reset to a clean Greenfield DB
mise exec -- bun run upgrade
mise exec -- bun run reset
```

Need loopback port-forwards for a `development=true` Helm release without the built-in edge? Run `mise exec -- bun run connect`. For production deployment (including Azure AKS, built-in Traefik v3 edge, public Let's Encrypt DNS-01 wildcard TLS, external Postgres/S3 overrides, backups, and operations), see the [Helm chart guide](deploy/helm/kabiro/README.md).

## Features

| Capability | What Kabiro does |
| --- | --- |
| **Requirements-first Tickets** | Manual editing by default — reading or saving never starts inference. Request an optional AI Interview or technical design when needed. Full revision history; **Implement** pins and approves the exact saved revision. |
| **Isolated Substrate Workspaces & IDE** | Direct native Project containers defined in `.kabiro/actor-template.json` (no nested Docker or Dev Containers). Browser Theia IDE, live App Previews (`*.runtime.<domain>`), durable **Suspend / Resume** (native `MEMORY` preferred with `ROOTFS` cold fallback; retained Actor and canonical files stay authoritative), and Yjs real-time Workspace sharing. |
| **Autonomous Coding, Verification & Review** | Coding agents implement approved specs in isolated Workspaces. Exact-commit verification and independent review (with an App QA recording) run on the same commit before explicit human Delivery approval (or eligible delegation) promotes to Staging. |
| **Wiki, Skills, MCP & Operations** | Self-updating Project Wiki with revisions and human edits; scoped Skills (private personal library or manager-pinned Project/System versions); external MCP servers + remote `/api/mcp`; OpenBao Environments; Releases; System & Deploy Targets; Monitoring; Learning proposals; and Inbox. |
| **Enterprise Security Boundaries** | gVisor sandbox isolation and restricted TLS egress, OpenBao secret encryption, fail-closed private OCI image pull trust, private-by-default Workspaces, and strict role separation across Contributors, Developers, Project Managers, and Administrators. |

### From requirements to verified delivery

<details open>
<summary><strong>1. Project Board &amp; Orchestrator</strong> — govern Epics, Tickets, dependencies, and attention queues across humans and AI</summary>
<br>
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/screens/board-dark.jpg">
  <img alt="Kabiro Liquid Glass project board with Epics, Tickets, and attention indicators" src="assets/screens/board-light.jpg" width="100%">
</picture>
</details>

<details>
<summary><strong>2. Requirements, Spec Approval &amp; Technical Design</strong> — manual-first authoring with optional AI refinement before implementation</summary>
<br>
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/screens/spec-dark.jpg">
  <img alt="Kabiro specification, acceptance criteria, and technical design awaiting build approval" src="assets/screens/spec-light.jpg" width="100%">
</picture>
</details>

<details>
<summary><strong>3. Isolated Workspace, Browser Theia IDE &amp; Services</strong> — inspect code, manage live services, collaborate via Yjs, and pause/resume durably</summary>
<br>
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/screens/ide-dark.jpg">
  <img alt="Kabiro isolated Kubernetes Workspace with browser Theia IDE, terminal, and running services" src="assets/screens/ide-light.jpg" width="100%">
</picture>
</details>

<details>
<summary><strong>4. Exact-commit Verification, QA Recording &amp; Delivery</strong> — inspect checks, live preview, and App QA recording before publishing</summary>
<br>
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/screens/review-dark.jpg">
  <img alt="Kabiro review screen with passed CI checks and live preview before publishing" src="assets/screens/review-light.jpg" width="100%">
</picture>
</details>

<details>
<summary><strong>5. Agents Studio &amp; Horizontal Workflow Canvas</strong> — author Mastra agents, run branching workflows with interactive Suspend / Resume, and replay production OTel traces</summary>
<br>
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/screens/agents-workflow-dark.jpg">
  <img alt="Kabiro Agents Studio horizontal workflow canvas with live execution and approval gate" src="assets/screens/agents-workflow-light.jpg" width="100%">
</picture>
<br><br>
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/screens/agents-studio-dark.jpg">
  <img alt="Kabiro Agents Studio two-column agent document editor and live test chat" src="assets/screens/agents-studio-light.jpg" width="100%">
</picture>
</details>

## Local agents & IDEs via MCP and SSH

Use your own local IDE (VS Code, Cursor, Zed, Neovim) or coding agent (`t3code`, OpenCode, Claude Code, Codex) directly against Kabiro's Requirements, Wiki, Verification, Review, and isolated Substrate compute. Kabiro authenticates clients via user OAuth with PKCE or your registered SSH public keys and never copies source files, browser sessions, or secrets to your laptop.

```sh
# Connect your local coding agent via MCP (other MCP clients use the same URL and OAuth PKCE flow)
opencode mcp add kabiro --url https://YOUR_KABIRO/api/mcp
# Then sign in via /mcps
# To open a Workspace in VS Code, Cursor, or Zed over SSH, add your SSH public key in Security
# settings and copy the generated Remote-SSH config from the Workspace "Connect Local IDE" dialog.
```

- **Factory context & feedback**: `listTickets`, `getTicket` (approved spec revisions, technical design, active Change), `listWikiPages`, `readWikiPage`, `searchWiki`, `getChangeDelivery` (exact-commit Verification, independent Review findings, App QA evidence, PR status), and `getWorkspaceSsh` — all read-only without waking compute or starting inference.
- **Workspace lifecycle**: `listProjects`, `listWorkspaces`, `listTicketWorkspaces`, `openWorkspace`, `startWorkspace`, `pauseWorkspace`. Commands, container-file access, and SSH tunnels wake paused compute automatically without restarting explicitly stopped/failed compute or starting AI inference.
- **Native Remote-SSH gateway**: Direct OpenSSH access on TCP port `2222` (fronted automatically by the built-in Traefik edge LoadBalancer, no CLI required) authenticates via your registered SSH public keys and tunnels into an embedded pure-Go SSH server in `runtime-connector` (no `sshd` in Project images, loopback-only port forwarding, zero listening TCP port inside the sandbox).
- **Files, transfers & terminals**: Checkout-relative or absolute container file tools with optimistic version checks; `beginFileTransfer` / `commitFileTransfer` for SHA-256-verified binary transfers up to 128 MiB; remote commands survive laptop disconnects.
- **Collaboration & Ticket handoff**: `shareWorkspace` grants observation or collaboration on personal Workspaces; `readSharedDocument`, `editSharedDocument`, and `saveSharedDocument` edit live Yjs buffers under your authenticated identity; `takeOverTicketEditing` and `releaseTicketEditing` handle explicit writer handoff for Ticket Workspaces.

## Architecture

Kabiro owns product authority, approvals, and execution intent; pinned official **Substrate** owns Actor lifecycle and snapshots through Kabiro's adapters. See [deploy/substrate/README.md](deploy/substrate/README.md) for the runtime contract, gVisor profile, and [Project images and native preparation](deploy/substrate/README.md#project-images-and-native-preparation).

| Path | Responsibility |
| --- | --- |
| `apps/kabiro/` | Solid 2 + TanStack Start web application, authenticated server functions, SSE planning sync, Mastra orchestration, OpenCode V2 client, and feature controllers (`tickets`, `change`, `workspace`, `agent`, `delivery`, `knowledge`, `learning`, `environments`, `skills`, `mcp`, `releases`, `monitoring`, `inbox`). |
| `packages/` | Consolidated pure domain module (`domain`), Drizzle PostgreSQL schema & sealed baseline (`db`), Better Auth (`auth`), Forgejo adapter (`forge`), and Kubernetes/Substrate profile (`runtime-kubernetes`). |
| `services/` | Go runtime services: `runtime-connector` (in-Actor connector) and `substrate-control` (Substrate API/router bridge). |
| `deploy/` | Production [Helm chart](deploy/helm/kabiro/README.md) (with built-in Traefik v3 edge + public ACME DNS-01 TLS + TCP SSH), [Substrate operator profile](deploy/substrate/README.md), and container images (`kabiro`, `theia-ide`, `runtime-host`, `browser-tools`, `language-tools`, `opencode-server`). |
| `test/` | Playwright browser journeys (`test/browser/`), controller/database/native integration suites (`test/integration/`), and shared fixtures (`test/fixtures/`, `test/support/`). |
| `scripts/` & `templates/` | Local launcher, test lane runners, release qualification gates, and starter/release templates. |

## Commands and test lanes

Always invoke commands via `mise exec --` to use the pinned toolchain.

### Local lifecycle & schema checks

| Command | Purpose |
| --- | --- |
| `mise exec -- bun run deploy` | Build with BuildKit caches and fast `Recreate` deploy to the local Kubernetes cluster. |
| `mise exec -- bun run upgrade` | Build, run `helm upgrade --reset-then-reuse-values --wait` (with forward DB migrations), and execute `helm test`. |
| `mise exec -- bun run reset` | Reset stateful application PVCs for a fresh Greenfield install while preserving voice model cache and TLS/Substrate Secrets. |
| `mise exec -- bun run status` | Print live Helm revision, Pods, `/health/ready`, DB migration status, and internal `/metrics`. |
| `mise exec -- bun run connect` | Keep local port-forwards open to a `development=true` Helm-installed Kabiro without restarting it. |
| `mise exec -- bun run dev` / `build` | Run Vite dev server or build production client + SSR bundles. |
| `mise exec -- bun run check` | Fast full source gate: `check:docs`, `db:check`, `format:check`, `lint` (incl. architecture rules), `typecheck`, `test:unit`, `connector:check`, and `substrate:check`. |
| `mise exec -- bun run check:docs` | Validate Markdown fences, local images, links, and heading anchors across all docs. |
| `mise exec -- bun run db:check` / `db:generate` / `db:migration:new <name>` | Check/regenerate the sealed Drizzle + PostgreSQL baseline (`packages/db/`) or scaffold a transactional forward migration (`0002_*.sql` ff.). |
| `mise exec -- bun run connector:check` / `substrate:check` | Run Go race tests and `go vet` for `runtime-connector` (host + Linux) and `substrate-control`. |

### Test lanes & release qualification

| Command | Scope & notes |
| --- | --- |
| `mise exec -- bun run test:unit` | Fast unit and domain tests (no external services). |
| `mise exec -- bun run test:controllers [path]` | Database & controller integration tests. Pass an exact file/filter (e.g. `test/integration/inbox.test.ts`), or shard in parallel with `--shard=1/2` and `--shard=2/2`. |
| `mise exec -- bun run test:browser [spec]` | Playwright UI journeys against an owned fixture. Supports Playwright `--shard` args. |
| `mise exec -- bun run test:native [filter]` | Native service/runtime integration tests (`runtime:conformance` runs Substrate adapter & Workspace conformance). See [deploy/substrate/README.md](deploy/substrate/README.md). |
| `mise exec -- bun run check:integration` | Runs `check` plus the full controller suite. |

### Feature check index

Map user actions directly to their owning code and focused regression checks (controlled fixtures complement, but do not replace, native product acceptance):

| User action | Code owner | Focused check |
| --- | --- | --- |
| Manage access or register a Project | [Access](apps/kabiro/src/platform/access/controller.ts), [Projects](apps/kabiro/src/planning/projects/service.ts) | `bun run test:controllers project-registration-authority project-access` |
| Save requirements & Implement exact revision | [Ticket documents](apps/kabiro/src/coding/change/document.ts), [Change admission](apps/kabiro/src/coding/change/controller.ts) | `bun run test:controllers change-document-drizzle implementation-admission technical-planning` |
| Create Ticket, switch Projects, retain edits | [Desktop commands](apps/kabiro/src/app/desktop/kabiro-workspace-commands.ts), [Ticket editor](apps/kabiro/src/planning/tickets/ticket-workspace.tsx) | `bun run test:browser requirements-entry.spec.ts ticket-autosave-ack.spec.ts board-navigation.spec.ts` |
| Open Source, IDE, or shared Workspace | [Workspace](apps/kabiro/src/coding/workspace/service.ts) | `bun run test:controllers developer-ide workspace-sharing workspace-commands`; native profile in [deploy/substrate/README.md](deploy/substrate/README.md) |
| Start Coding or Stop admitted work | [Coding](apps/kabiro/src/agents/agent/controller.ts) | `bun run test:controllers implementation-admission`; `bun run test:native substrate-coding-stop` |
| Verify, review & deliver a candidate | [Delivery](apps/kabiro/src/coding/delivery/controller.ts), [Review](apps/kabiro/src/agents/agent/candidate-review.ts) | `bun run test:controllers candidate-review-delivery delivery-controller-drizzle parallel-delivery` |
| Generate or update the Wiki | [Knowledge](apps/kabiro/src/planning/knowledge/generation-workflow.ts) | `bun run test:unit plan-coverage generation-speed`; `bun run test:controllers wiki-generation wiki-authoring wiki-lifecycle` |
| Review completed work & Learning proposals | [Learning](apps/kabiro/src/agents/learning/service.ts) | `bun run test:unit apps/kabiro/src/agents/learning/`; `bun run test:browser learning.spec.ts` |
| Qualify installation, backup & isolation | [Chart](deploy/helm/kabiro/README.md), [Substrate](deploy/substrate/README.md) | `bun run test:unit scripts/kubernetes/`; `bun run connector:check` |

## Install

Install official Substrate v1.0.1 on a dedicated **gVisor** runtime worker node pool (see [deploy/substrate/worker-pool.yaml](deploy/substrate/worker-pool.yaml); on Azure AKS use **Kubernetes >= 1.37** for native `PodCertificateRequest` and `ClusterTrustBundle` APIs), then deploy Kabiro with a single `domain` and Substrate credentials in `private-values.yaml`:

```sh
mise exec -- kubectl create namespace kabiro
mise exec -- kubectl label namespace kabiro ate.dev/api-access=true
mise exec -- helm install kabiro ./deploy/helm/kabiro \
  --namespace kabiro --values private-values.yaml \
  --wait --timeout 10m
mise exec -- helm test kabiro --namespace kabiro
```

The chart ships as one self-contained, provider-agnostic appliance (PostgreSQL, Forgejo, OpenBao, Garage S3, Voice, and a namespace-scoped **Traefik v3** edge proxy) exposing HTTP (`80`), HTTPS + wildcard `*.runtime.<domain>` (`443`), and TCP Workspace SSH (`2222`) over a **single LoadBalancer** — with built-in Let's Encrypt DNS-01 wildcard TLS (`tls.mode=acme`, no separate Ingress Controller or `cert-manager` required), RWO-safe `Recreate` upgrades with transactional forward DB migrations, internal Prometheus `/metrics`, and optional overrides for managed PostgreSQL (`postgres.enabled=false`) and S3 (`objectStorage.enabled=false`). See [deploy/helm/kabiro/README.md](deploy/helm/kabiro/README.md) for the AKS checklist, Router identity commissioning, backups, and recovery.

---

Built with Solid 2, TanStack Start, Bun, PostgreSQL, Mastra, OpenCode V2, Forgejo, and OpenBao.
Contributor policy: [AGENTS.md](AGENTS.md) · Bugs: GitHub Issues · Security: [SECURITY.md](SECURITY.md) · License: [Apache-2.0](LICENSE)
