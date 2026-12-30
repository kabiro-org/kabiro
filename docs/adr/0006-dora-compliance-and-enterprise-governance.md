# DORA Provenance, Model Connection Allowlists, Budget Caps, and Delivery Policies

Status: accepted

Kabiro adds enterprise auditability, provider/region routing, runaway-cost protection, and separation of duties without introducing an audit-event database, a multi-tier data-classification engine, or telemetry dashboard bloat. Instead, Kabiro freezes one immutable **Delivery Record** per delivered Ticket and exports a self-contained **Provenance Bundle** per Release, enforces fail-closed **Model Connection Allowlists** per Project directly inside the model relay and Orchestrator, builds hard monthly and per-run **Budget Caps** on top of ADR-0002's `models.dev` pricing catalog, fulfills ADR-0004's governance override through one 3-way **Delivery Policy**, and splits the crowded `Usage & Limits` settings screen into calm **`Usage`** and **`Limits & Policies`** pages strictly separated from System Studio (which remains reserved for the built App).

## Decision

1. **Automatic DORA Provenance (`Delivery Record` & `Provenance Bundle`, Zero History-Table Bloat)**:
   - Extend `kabiro.ticket` with minimal flat/single-object attribution fields (no append-only audit-event table and no JSONB revision arrays):
     - Persist `requirementApprovedBy` and `requirementDigest` (SHA-256 of the locked specification) alongside `requirementApprovedAt`.
     - Preserve the settled coding/repair admission metadata (`modelId`, `provider`, `connectionId`, `connectionLabel`, `skillRevisionIds`, `userId`, `kind`, bound to `commitSha`) in a single current execution snapshot on the Ticket when a candidate commit is produced — failed, stopped, or no-change runs never overwrite candidate authorship.
     - Freeze one immutable **Delivery Record** (`source: "frozen"`) on `kabiro.ticket` at `finishDeliveredTicket()` combining: requirement approval (`approvedBy`, `approvedAt`, `requirementDigest`), candidate-matched execution provenance (model, provider, connection, skill revisions, build initiator, and ADR-0005 human handover attribution), independent verification (`verification.actionRunId`, `commitSha`, independent review `reviewId`/`reviewState`, ADR-0002 `safetyProof.level`), and delivery sign-off (`deliveryApproval` and effective `deliveryPolicy`). Legacy delivered Tickets without a frozen snapshot export explicitly as `source: "reconstructed"` with unknown historical fields left `null` rather than inferred from present-day policy or content.
   - At Release publication (`apps/kabiro/src/coding/releases/controller.ts`), assemble and freeze an immutable **Provenance Bundle** (`.json`, in-toto/SLSA-aligned payload) on `project_release.provenance_bundle` containing the Release metadata, immutable artifact digests (`project_release.artifacts`), and every delivered **Delivery Record** in the linear default-branch commit range `(previousRelease.commitSha, release.commitSha]` anchored to `ticket.mergeSha` (never publication wall-clock timestamps). Release list and reconciliation projections deliberately omit `provenance_bundle` so it is transferred only on explicit export.
   - Expose provenance via two quiet 1-click file-export actions rather than a dedicated compliance console:
     - **Release details** (`apps/kabiro/src/coding/releases/settings.tsx`): **Export Provenance (.json)** downloading the Release's **Provenance Bundle** directly from PostgreSQL without depending on runtime compute health.
     - **Delivered Ticket header** (beside ADR-0002's Run Receipt): **Export Provenance (.json)** downloading that Ticket's **Delivery Record**.

2. **Fail-Closed Model Connection Allowlist (No Data-Class Taxonomy Overhead)**:
   - Avoid a multi-tier data-classification hierarchy (`public` / `internal` / `confidential`) and custom tag/chip policy matrices.
   - Add an optional human-readable label on `kabiro.model_connection` in `Settings → Models` (System scope, e.g., `EU-Only Azure`, `On-Prem vLLM`).
   - In `Settings → Models` (Project scope), allow System/Project Managers to restrict a Project via a plain checkbox allowlist of configured `model_connection` IDs (default: all configured connections permitted).
   - Enforce the allowlist **fail-closed at two boundaries**:
     1. **Selection & admission** (`apps/kabiro/src/agents/models/controller.ts`): Project and Personal overrides only expose and accept models backed by connections allowed for that Project — Personal overrides can never bypass Project restrictions.
     2. **Provider execution** (`apps/kabiro/src/agents/models/relay.ts` and Orchestrator): Re-verify that the resolved `connectionID` is permitted by the Project's current allowlist immediately before dispatching every upstream provider request, failing closed (`403`) if a connection was subsequently revoked from the Project.

3. **Hard Monthly & Per-Run Budget Caps (Reusing ADR-0002 `models.dev` Pricing)**:
   - Reuse ADR-0002's pricing pipeline directly (cached live `models.dev` refresh, bundled build-time snapshot fallback for air-gapped/sovereign installations, optional Admin overrides, and honest fallback — never `$0.00` — for unpriced custom/local models).
   - Extend `kabiro.usage_operation` (which already receives `ticket_id` and `duration_ms` from ADR-0002) with only two flat columns — zero duplicate attribution columns and zero parallel cost tables: `run_id` (coding admission or Orchestrator run identity) and `cost_micro_usd` (`bigint | null`, frozen at write time from the active pricing catalog, `null` when model pricing is unknown).
   - Extend `executionPolicy` (existing single JSONB policy object on `installation_setting` and `project`, where Project settings may only tighten Installation defaults) with optional hard limits alongside `monthlyTokens`:
     - `monthlyUsd` (Installation and Project monthly spend cap).
     - `perRunUsd` and `perRunTokens` (runaway-loop circuit breakers enforced per active run across `relay.ts` and the Orchestrator). Fresh installations default all caps to `null` (unlimited) and offer 1-click presets (such as `$2 / $5 / $15 / $50` per run) in Settings so large initial builds or local models are never surprised.
   - Hitting a cap fails closed **before every upstream provider call** (`HTTP 429` in `relay.ts` / clean Orchestrator halt between steps) with a plain-language notice while preserving all Workspace files and edits intact. Because LLM streaming completions settle exact token counts when the stream ends, caps act as strict pre-request circuit breakers (an already-admitted in-flight request or concurrent request may overshoot by up to one completion). Under USD-only caps (no companion token cap), unpriced models fail closed rather than silently counting as `$0`.

4. **Unified 3-Way Delivery Policy (ADR-0004 Governance Override & Four-Eyes)**:
   - Fulfill ADR-0004's Enterprise Governance hook via **one single 3-way Delivery Policy** field on `executionPolicy` (configured in Settings — never in Setup per ADR-0003 — with Project settings only able to tighten the Installation default):
     - **`Standard`** *(default, ADR-0004)*: Verified, review-passed `low` Blast Radius Changes with zero open Artifact Feedback may enter the Merge Queue automatically; `medium` and `high` Blast Radius require human approval.
     - **`Human approval`**: Disables auto-queueing (ADR-0004 override); every Delivery requires explicit human approval.
     - **`Four-eyes`**: Requires explicit human approval **and** technically enforces separation of duties inside `deliverApprovedTicket()` (`approvedBy` must differ from the user who initiated the last build/commit or submitted the personal-coding Change).

5. **Settings Navigation Split (`Usage` vs. `Limits & Policies`) & Calm CTO KPIs**:
   - Split the existing `Usage & Limits` entry under *AI & Agents* ([settings-workspace.tsx](../../apps/kabiro/src/app/desktop/settings-workspace.tsx)) into two focused pages so read-only reporting and administrative policies never crowd each other (and avoiding the overly broad label *Governance*, since Skills and MCP libraries also carry governance choices):
     - **`Settings → Usage`** (available to all users; scoped as *My usage* for non-managers; strictly separated from App Monitoring / System Studio): retains the calm monthly overview card and adds only the three missing CTO metrics beside total Tokens (+ Cache-Hit %): **Est. Spend (USD)**, **Cost / Delivered Ticket**, and **First-Pass Rate** (percentage of delivered Tickets whose first Verification succeeded without a repair loop), followed by quota progress, Active Workspaces, and the existing Model breakdown table — zero time-series charts or Datadog-style dashboards.
     - **`Settings → Limits & Policies`** (System and Project Managers only): Compute Tier & Sandboxes, Monthly & Per-Run Budget Caps, Egress Hosts, and the 3-way **Delivery Policy** selector.
   - Project **Model Connection Allowlists** remain directly alongside connections under **`Settings → Models`**.

6. **Explicit Non-Goal — Earned Autonomy (`Shadow → Live`)**:
   - Adaptive or shadow-mode "Earned Autonomy" frameworks are explicitly **out of scope**. ADR-0004 already provides deterministic low-risk auto-queueing via Blast Radius for ordinary teams, while DORA-regulated enterprises require deterministic, auditable human or four-eyes approval gates rather than probabilistic autonomy promotion.

## Considered Options

- **Append-only `audit_event` table with hash chain**: Rejected because it duplicates authoritative state already held on `ticket`, `verification`, and `project_release`, grows unboundedly, and violates Kabiro's lean schema and anti-bloat principles while still requiring bundle assembly for auditors.
- **3-tier Data-Class taxonomy (`public` / `internal` / `confidential`) or custom tag-expression routing rules**: Rejected as overengineered; direct per-Project `model_connection` allowlists paired with optional human-readable connection labels solve EU-only and on-prem routing with zero taxonomy maintenance and simpler fail-closed enforcement.
- **Putting Four-Eyes / Delivery Policy in initial Setup**: Rejected because ADR-0003 keeps onboarding frictionless and role-focused; enterprise approval policies belong in Installation/Project Settings alongside other tighten-only execution limits.
- **Keeping Usage KPIs, Budget Caps, Compute, Egress, and Delivery Policy on one combined `Usage & Limits` page**: Rejected because mixing read-only CTO reporting with administrative policy controls already forced non-managers past disabled forms and would crowd the screen into an admin wall.
- **Computing USD spend purely on the fly in the frontend without freezing `cost_micro_usd`**: Rejected because future `models.dev` catalog price updates would retroactively alter historical monthly totals and break deterministic `monthlyUsd` / `perRunUsd` enforcement.

## Consequences

- `kabiro.ticket`, `kabiro.usage_operation`, `kabiro.model_connection`, and `executionPolicy` gain only lightweight flat fields and single current snapshots — zero new satellite governance tables, zero JSONB history arrays, and zero duplication of ADR-0002's `ticket_id`/`duration_ms` attribution or `models.dev` pricing catalog.
- `apps/kabiro/src/agents/models/relay.ts` and the Orchestrator become the single fail-closed enforcement boundary for both Project `model_connection` allowlists and hard monthly/per-run budget caps.
- ADR-0004's Delivery Gate reads one unified `Delivery Policy` (`Standard` / `Human approval` / `Four-eyes`) from `executionPolicy`, eliminating any separate auto-merge or autonomy policy engine.
- System Studio stays strictly reserved for the built App (Topology, Releases, Signals), while Factory economics and compliance controls live calmly in `Settings → Usage`, `Settings → Limits & Policies`, `Settings → Models`, and 1-click `.json` provenance exports on Releases and delivered Tickets.
