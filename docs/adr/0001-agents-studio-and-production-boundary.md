# ADR 0001: Kabiro-Native Agents Studio & Production Runtime Boundary

- **Status:** Accepted
- **Date:** 2026-12-04

## Context

Enterprise teams adopting Kabiro face two simultaneous pressures:

1. **Sovereign Enterprise Agent Platforms:** Business units ask to purchase multi-million-euro "AI Operating Systems" (such as Wonderful AI) to build internal employee assistants, document/process workflows, and customer-facing bot endpoints (such as ADAC Astro). Teams want Contributors (non-technical domain experts) to design, test, and refine agents quickly, while Developers and governance control tools, quality checks, and releases.
2. **Heterogeneous Production Environments:** Real enterprise production landscapes span many runtimes and operational models (Azure AKS, Azure Container Apps, ArgoCD GitOps clusters, DMZ ingress/WAF, managed cloud databases like Azure PostgreSQL Flexible Server, Redis, SAP/ERP systems, and strict 24/7 SLAs).

We evaluated expanding Kabiro itself into a Vercel-like production hosting platform (managing production namespaces, custom domains, `cert-manager` TLS, managed databases, and an embedded OTLP observability backend). While attractive for simple stateless apps, hosting production workloads inside Kabiro creates severe operational coupling, cannot cover the heterogeneity of enterprise production infrastructure, and blurs SLA ownership between the Software Factory and production Operations teams.

## Decision

### 1. Keep Kabiro strictly a Software Factory (no production hosting)

Kabiro remains focused on the engineering, authoring, verification, and release-artifact lifecycle (**Plan → Build → Verify → Review → Release**):

- Kabiro **does not** host production workloads, route end-user production traffic, manage production custom domains/TLS, provision production databases (`Postgres`/`pgvector`/Redis), or run a production OTLP/log ingestion backend.
- Every project continues to publish immutable, digest-verified `@sha256` container images and OCI Helm charts through Kabiro's existing isolated `kabiro-publication` runner and Forgejo registry ([Project release recipe](../../templates/release/README.md)).
- Production deployment, scaling, WAF/custom domains, persistent databases, SLAs, and long-term telemetry remain owned by the organization's existing production platform (e.g., ArgoCD/AKS, Azure Container Apps, Azure Monitor/Grafana).

### 2. Build a 100% Kabiro-native Agents Studio (Apache-2.0, `@mastra/core`)

Instead of embedding or patching upstream Mastra Studio (whose visual Agent Builder is EE-licensed), Kabiro ships a native Solid 2 **Agents Studio** per project, powered directly by `@mastra/core` and `@mastra/pg`:

- **Structured Studio Sidebar:** `Agents · Workflows · Tools · MCPs · Skills · Evals · Traces`.
- **Two-speed authoring (Contributors + Developers):**
  - Creating or editing an agent (`project_agent`) takes 0 seconds (stored in Kabiro Postgres) and is immediately testable in a split-view **Playground Chat** using the project's configured model, attached **Project MCP servers**, callable **Sub-Agents**, modular **Skills**, and **bounded Knowledge files** (`.md`, `.txt`, `.pdf`, `.docx`, `.csv`, `.json` converted to clean text via Kabiro's document converter — explicitly separated from the Project Wiki).
  - Automated **Evals** (`project_agent_eval` via `@mastra/core/evals`) and test **Traces** (`project_agent_run`) run inside Kabiro so Contributors and Developers verify behavior before opening a change.
  - **One AI builder chat rule:** The Agents Studio never adds a competing AI builder prompt box; building custom TypeScript tools or multi-step workflows hands off cleanly to Kabiro's single Orchestrator (`⌘J`).
- **Agent-IDE for Workflows & Tools (no low-code drag-and-drop):** AI/Developers author typed Mastra code (`createWorkflow`, `createStep`, `createTool`) in `src/mastra/`. Kabiro statically parses the repository for instant interactive **DAG graph visualization** with click-to-inspect node code.
- **Fast-Path Git publishing:** Clicking **Publish to repo** writes standard Mastra file-based agent files (`src/mastra/agents/<slug>/config.ts`, `instructions.md`, `skills/*/SKILL.md`, `knowledge/*.md`, `evals.json`) directly onto branch `kabiro/agent-<slug>` and opens a reviewed Forgejo Pull Request.

### 3. Solve the "Enterprise Agent Platform" need via an official Starter Template

Rather than turning Kabiro into a production runtime, enterprises deploy a sovereign **Mastra Agent Platform** (or dedicated bot service such as ADAC Astro) on their own existing Kubernetes/cloud runtime using an official Kabiro **Mastra Agent-Platform Starter Template**:

- Contains a runnable Mastra HTTP/chat API server (`src/mastra/index.ts`), automatic file-based agent + `knowledge/*.md` loader, sample workflow and custom tool, `evals.json` verification check, `Dockerfile`, `.kabiro/release.json`, OCI Helm chart, and `argocd-application.yaml`.
- Ops deploys the target runtime **once** (with corporate WAF, custom domains, Azure Postgres, and 24/7 SLAs); teams then iterate on agents daily in Kabiro's Agents Studio and ship via PR → Verification/Eval Gate → Release → ArgoCD/CI.

## Non-Goals

- No production workload hosting, custom domain DNS/TLS management, or HPA reconciliation inside Kabiro.
- No database provisioning (`managed-postgres`, `pgvector`, Redis) for production apps inside Kabiro.
- No embedded OTLP/telemetry ingestion or log storage backend inside Kabiro.
- No drag-and-drop low-code workflow editor.
- No embedded/patched Mastra Studio iframe (`deploy/agent-workbench/` removed) and no Mastra EE dependencies.

## Implementation Slice Plan

### Slice 1 — Native Agents Studio v1 *(Completed)*
- Replaced external runtime/watchdog tables and Mastra Studio patcher with native `project_agent`, `project_agent_eval`, and `project_agent_run` schema (`packages/db/src/schema/agents.ts`).
- Implemented `@mastra/core` live Playground Chat (MCP tools, Sub-Agents, Skills, converted Knowledge files), `@mastra/core/evals` rubric grading, Traces viewer, static Mastra repo parser (`parseMastraRepoFiles`), interactive Workflow DAG & node code inspector, and Fast-Path Forgejo PR publishing.

### Slice 2 — Agents Studio Ergonomics & Depth
- Persist Playground chat threads per agent (reload-safe conversation history + thread switcher).
- Add real token-by-token response streaming in Playground Chat.
- Make Tool & Sub-Agent call badges directly expandable inside Chat turns (showing arguments, output, and duration inline).
- Add lightweight Prompt revision snapshots and Eval run history so teams can compare pass rates across prompt iterations.
- Allow opening and testing repository-defined agents (`src/mastra/agents/`) directly inside the Playground.

### Slice 3 — Official Mastra Agent-Platform Starter Template
- Add `templates/starter-agent-platform/` with a runnable Mastra server (`src/mastra/index.ts`) that loads file-based agents and sibling `knowledge/*.md` files automatically, plus a sample workflow, custom tool, and web chat/API endpoint.
- Wire `evals.json` execution into `.forgejo/workflows/kabiro-verification.yml` as an automated exact-commit verification gate.
- Include production-ready `Dockerfile`, `.kabiro/release.json`, `.forgejo/workflows/kabiro-release.yml`, Helm chart, and ArgoCD example so teams can publish immutable `@sha256` releases directly to enterprise Kubernetes / Azure Container Apps.
- Expose the template as a selectable starter when creating a new Kabiro project.

### Slice 4 — Live Preview Workflow Runner & Human-in-the-Loop
- Execute repository workflows live against the project's Preview runtime directly from the **Workflows** DAG view.
- Highlight live step states (`running`, `completed`, `suspended`, `failed`) on graph nodes with per-step input/output inspection and interactive Suspend/Resume approval controls.
