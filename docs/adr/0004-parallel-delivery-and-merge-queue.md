# Parallel Delivery, Merge Queue, Epic Runs, and Scope Overlap

Status: accepted

Kabiro removes its single-in-flight delivery bottleneck and evolves into a high-throughput, single-repository Software Factory by unifying four existing primitives instead of adding parallel subsystems: a persistent **serial FIFO Merge Queue** built directly on `git-prepare-integration` and flat `ticket` columns, **Epic Runs** that execute dependency-ordered **Waves** automatically once explicitly started, one **consolidated Delivery Gate** powered solely by ADR-0002 **Blast Radius** + ADR-0006 Governance (retiring the overlapping `reviewDelivery` flag), and passive **Scope Overlap** early warnings derived from Forgejo PR diffs. Delivery, queueing, conflict detection, and dependency waves remain strictly **single-repository per Project**; `companionRepos` stay read-only context and Verification mounts.

## Decision

1. **Persistent Serial FIFO Merge Queue (replaces single-slot delivery lock)**:
   - Remove the hard concurrency rejection in `apps/kabiro/src/coding/delivery/promotion.ts` (*"Another Change is currently delivering..."*) and persist queue admission directly on `kabiro.ticket` (via `deliveryApproval` / flat queue timestamp column — no satellite queue table and no JSONB history array).
   - Multiple `ready` Changes in a Project can be queued at any time. Exactly one Change — the FIFO queue head — is actively integrated and merged at a time per Project, reusing the existing `createKeyedQueue()` serialization in `apps/kabiro/src/coding/delivery/controller.ts`.
   - **Git mechanics**: Keep the existing `git-prepare-integration` two-parent merge commit (`apps/kabiro/src/coding/delivery/integration.ts`, `"Integrate current main"`) followed by `forge.mergeFastForward` (`Do: "fast-forward-only"`). Do not introduce `git rebase` force-pushes that destabilize workspace checkouts, diff anchors, or `MERGE_HEAD` conflict recovery.
   - **Re-Verification scope**: When the queue head advances onto a newer `main` **without conflicts**, run fresh **Verification (CI) only** on the integrated commit while preserving the existing Human Approval and independent AI Candidate Review. Never force N² human re-approvals or redundant AI reviews on clean integrations.
   - **Conflict / CI-failure eviction + 1× AI self-healing**: If integration onto `main` hits a Git conflict or the post-integration Verification fails, **immediately evict** the Change from the Merge Queue so position #2 advances without stalling throughput. Automatically trigger one bounded repair turn using the existing `MERGE_HEAD` conflict-repair / verification-repair path; because code changed after approval, the repaired Change **must return to Human Review** and can never auto-merge blindly.

2. **Consolidated Delivery Gate (Blast Radius replaces `reviewDelivery` + Enterprise Governance override)**:
   - Retire the overlapping `reviewDelivery` field (`"ordinary" | "human-required" | "unverified"` in `packages/domain/src/review.ts`) and fold its risk criteria (migrations, auth/permissions, CI/infra, dependencies, weakened checks, architectural shifts) into **ADR-0002 Blast Radius** (`low | medium | high`) as Kabiro's **single risk primitive** across Review UI, Scope Overlap, and Delivery — no duplicate risk labels and no separate auto-triage vs. auto-merge vs. review rule engines.
   - **Deterministic by default**: Blast Radius is computed deterministically from the Change's actual file paths, sensitive surfaces, and diff spread (and may only be elevated, never downgraded, by the independent reviewer). As a result, `unverified` Blast Radius virtually never occurs.
   - **Opinionated default (Factory flow)**: A Change enters the **Merge Queue** automatically only when **all** of the following hold:
     1. Verification (CI) succeeded on the current head commit;
     2. Independent Candidate Review passed (`verdict === "passed"`);
     3. ADR-0002 Blast Radius is `low` (scoped, verified app/test code touching none of the high-risk surfaces);
     4. Zero open Artifact Feedback threads exist;
     5. The commit was not produced by post-eviction conflict repair; and
     6. Project/Enterprise Governance policy (ADR-0006) permits auto-queueing.
   - Any `medium` or `high` Blast Radius, post-conflict repair, or Enterprise Governance lock (e.g., mandatory four-eyes / 100% human approval) stops at Human Review for explicit 1-click Merge Queue admission.

3. **Unified Spec Readiness & Epic Runs across Dependency Waves**:
   - **No artificial UX wall between Ticket and Epic**: Unify requirement readiness across single Tickets and Epics. When a Ticket's title/description (authored by a human or drafted by the Orchestrator when splitting an initiative into an Epic) is already clear and specific, Kabiro synthesizes a concise, verifiable Spec (summary + 1–3 acceptance criteria satisfying `isCompleteRequirement`) directly without forcing a multi-turn interview; targeted clarifying questions appear only when genuine ambiguity remains.
   - **Orchestrator dependency authoring**: Extend `apps/kabiro/src/agents/orchestrator/tools.ts` to link `ticket_dependency` edges (reusing existing cycle detection in `packages/domain/src/ticket.ts`) so the Orchestrator can propose an Epic's Tickets, lightweight Specs, and dependency DAG in one coherent planning pass.
   - **Explicit Epic Run execution (zero unsolicited inference)**: Planning or editing Tickets/Epics never triggers background coding. A Developer explicitly starts or pauses an **Epic Run** from the Epic header (bounded by a configurable per-Project build concurrency cap, default `3`).
   - **Automatic Wave progression**: On `finishDeliveredTicket` (`apps/kabiro/src/coding/delivery/promotion.ts`), Kabiro inspects `ticket_dependency` for newly unblocked Tickets belonging to an active **Epic Run** and automatically admits the next **Wave** up to the Project's concurrency cap (preserving `requireDeliveredPrerequisites` as the single invariant). For Epics without an active Epic Run, unblocked Tickets surface calmly via Inbox / Needs You with a 1-click launch action.

4. **Passive Scope Overlap Early Warning (linked to ADR-0002 Blast Radius)**:
   - Detect **Scope Overlap** passively per Project by comparing changed file paths across active, unmerged Change PRs via the existing `forge.listPullRequestFiles(..., { includePatches: false })` primitive, enriched with ADR-0002 Blast Radius signals.
   - Never poll live Substrate Workspaces or wake suspended Actors for uncommitted file scanning.
   - Feed Scope Overlap signals into two places: calm inline hints on overlapping Tickets/Reviews, and Orchestrator context during Epic planning so likely overlapping work is suggested as sequential dependency Waves rather than parallel collisions.

5. **Calm Board Representation (no Flow Bar, no separate Queue Dashboard)**:
   - Keep parallel execution visible inline inside the existing Board and Ticket/Epic surfaces: a compact `Start / Pause Epic Run` control and light **Wave** grouping in the Epic view, plus low-noise status pills on Ticket cards (`Queue #2`, `Waiting on #A`, `Scope Overlap`). Never add a top-level flow strip over the Board or a separate merge-queue admin screen.

6. **Strict Single-Repository Delivery Boundary (`companion-repositories.ts`)**:
   - Merge Queue, Epic Runs, Dependency Waves, and Scope Overlap operate strictly within **one Project / one repository**.
   - `apps/kabiro/src/coding/runtime/companion-repositories.ts` remains exclusively a read-only context and Verification mount for `.kabiro/system.json` `companionRepos`. Kabiro deliberately does **not** support distributed multi-repo Changesets or cross-repo merge trains.

## Considered Options

- **True `git rebase` instead of `git-prepare-integration` two-parent merge**: Rejected because rewriting branch commits forces history resets on active Substrate Workspaces, invalidates code-review line anchors, and throws away the already-implemented `MERGE_HEAD` AI conflict-resolution workflow in `integration.ts`.
- **Speculative Merge Train (parallel pre-testing of queue positions #2..#N on unmerged predecessors)**: Rejected for V1 because cascading invalidations on head failures multiply Verification Actor cost and state-machine complexity; serial FIFO eliminates the human approval bottleneck cleanly with flat `ticket` columns and leaves room for speculative batching only if real throughput telemetry later demands it.
- **Re-running independent AI Candidate Review after every clean queue integration**: Rejected because a conflict-free `main` merge with green CI does not alter approved Ticket intent; re-running LLM QA review per queue hop adds latency, cost, and flake risk without proportional safety gain.
- **Real-time Substrate Workspace scanning for uncommitted file conflicts**: Rejected because waking or polling suspended Substrate Actors violates Kabiro's suspend/resume efficiency model and creates noisy false positives on exploratory edits before commit.
- **Optional/spec-less builds without acceptance criteria**: Rejected because independent Candidate Review (`packages/domain/src/review.ts`) verifies each acceptance criterion directly; auto-synthesizing concise specs when input is already clear gives the same frictionless UX without degrading QA verification quality.
- **Keeping both `reviewDelivery` (`ordinary` / `human-required` / `unverified`) and ADR-0002 Blast Radius as separate gate checks**: Rejected because both classify the exact same change-risk dimension (localized safe app code vs. sensitive migrations, auth, infra, or architectural shifts); retiring `reviewDelivery` into Blast Radius leaves one canonical risk primitive across Review, Scope Overlap, and the Merge Queue.
- **Cross-repository atomic merge trains across `companionRepos`**: Rejected because distributed multi-repo transactions introduce partial-failure states, cross-project lock contention, and broken rollback semantics far beyond Kabiro's lean single-project model.

## Consequences

- **Pull-by-the-roots simplification**: The single-in-flight delivery rejection in `promotion.ts` disappears, `integration.ts` becomes the single integration engine for both pre-approval sync and Merge Queue advancement, and the legacy `reviewDelivery` enum in `packages/domain/src/review.ts` is retired so **ADR-0002 Blast Radius** + **ADR-0006 Governance** form one single delivery gate instead of overlapping risk flags.
- **Lean schema impact**: `kabiro.ticket` gains only minimal flat queue ordering/state metadata (and `kabiro.epic` an explicit `Epic Run` active/paused flag) — zero new queue tables, zero JSONB revision histories.
- **Governance safety**: Enterprise installations governed by ADR-0006 can enforce 100% human approval with a single policy flag overriding the default auto-queue behavior, while ordinary teams get a fluid, opinionated Software Factory out of the box.
- **Clear cross-ADR contracts**: ADR-0002 supplies the Blast Radius classification consumed by the Delivery Gate and Scope Overlap hints; ADR-0006 supplies the Enterprise Governance override that can disable auto-queueing per organization or project.
