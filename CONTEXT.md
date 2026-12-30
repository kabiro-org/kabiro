# Kabiro Interaction & Workspace Model

Kabiro's unified conversational and workspace surface spanning project planning, Tickets, Wiki, System Studio, Review, and hands-on coding.

## Language

### Companion & Form Factors

**Companion**:
The single AI interaction surface across Kabiro, presented either compactly as an Island or docked as a Sidebar.
_Avoid_: Assistant Panel, Leitstand, IDE Agent Sidebar

**Island**:
The floating form factor of the Companion used over planning, document, and overview spaces.
_Avoid_: Capsule, Floating Chat, Command Bar

**Live Activity**:
The compact status strip integrated into the Island when background work is running or a Thread requires human attention.
_Avoid_: Island Notification, Pulse, Status Banner

**Sidebar**:
The docked side-column form factor of the Companion used for sustained work and as a first-class column inside the ADE.
_Avoid_: Agent Panel, Chat Pane, Coding Drawer

**Composer**:
The unified message-input surface used by the Companion across all Thread types, exposing extra controls only when the active Thread supports them.
_Avoid_: Chat Input, Prompt Box, Agent Composer

### Threads & Context

**Thread**:
A single AI conversation history inside the Companion, typed as an Orchestrator Thread, Ticket Thread, or Coding Thread.
_Avoid_: Session, Chat

**Orchestrator Thread**:
A project-level Thread for planning, architecture, Wiki, and System Studio coordination handled by Kabiro's Orchestrator.
_Avoid_: Project Chat, Main Session

**Ticket Thread**:
A Thread owned by a specific Ticket across clarification, specification, implementation, and review.
_Avoid_: Build Chat, Ticket Conversation

**Coding Thread**:
A Thread bound to a Workspace where a coding agent plans, edits files, runs commands, and prepares changes for review.
_Avoid_: Personal Coding Session, IDE Chat

**Context Chip**:
A standalone, removable floating bubble rendered directly above the Composer — passive from the current view (omitted for empty unsaved drafts) or explicitly pinned — representing a Ticket, Draft, Epic, Wiki page, System Studio node, Release, Incident, or Workspace file.
_Avoid_: StudioFocus, ActiveFile, Focus Pill

### Workspaces & Feedback

**ADE**:
Agentic Development Environment — the Workspace surface combining the Companion with code editing, diffs, terminal, and live preview, both embedded and in a standalone browser tab.
_Avoid_: Developer IDE, Code Tab

**Artifact Feedback**:
Human review feedback anchored directly to a code diff line, visual preview region, or evidence screenshot region, distinct from Companion Threads.
_Avoid_: Review Chat

**Steering Note**:
A mid-run guidance message injected into an active Thread without aborting execution, refining implementation details without silently altering approved requirements.
_Avoid_: Nudge, Interruption, Mid-run Override

**Checkpoint**:
A turn boundary in a Thread and its matching Workspace state that a developer can rewind to linearly within the same Ticket and branch.
_Avoid_: Ticket Fork, Branch Fork, Savepoint

**Handover**:
The transfer of Workspace write control between an autonomous Ticket agent and a human developer in the ADE or via Remote-SSH, preserving separate Git commit attribution on return.
_Avoid_: Manual Mode, Takeover Lock, Lockout

### Review & Delivery

**Evidence Deck**:
The screenshot-first review surface presenting a Ticket Change's verification scenarios, expected versus observed outcomes, thumbnail filmstrip, and live preview toggle.
_Avoid_: QA Video Player, Recording Stage, Test Gallery

**Safety Proof**:
The single core invariant that makes a Ticket Change safe to ship, paired with an honest proof level from 1 (claimed) to 5 (reproduced in the live app) and concrete `file:line` risks.
_Avoid_: Blast Radius Score, Risk Rating, File Count

**Run Receipt**:
The quiet single-line summary of estimated model cost and elapsed execution duration for a Ticket Change.
_Avoid_: Usage Dashboard, Cost Widget, Telemetry Bar

**Carried Approval**:
Human delivery approval attached to minor review feedback that automatically ships the fixed commit when checks pass and safety invariants remain intact.
_Avoid_: Auto-Merge Nit, Sticky Approval

### Parallel Delivery & Execution

**Merge Queue**:
A project's serial FIFO queue of approved Changes awaiting automatic integration onto the default branch, re-verification, and fast-forward merge.
_Avoid_: Delivery Train, Promotion Queue

**Wave**:
A set of Tickets within an Epic whose prerequisites are all delivered and that are eligible for parallel implementation.
_Avoid_: Sprint Batch, Execution Tier, Phase

**Epic Run**:
An explicitly authorized, wave-by-wave execution of an Epic following its Ticket dependency graph.
_Avoid_: Auto-Sprint, Swarm, Batch Job

**Scope Overlap**:
An observed intersection of changed files or blast radius between parallel, unmerged Changes within the same project.
_Avoid_: File Lock, Conflict Alert, Collision

### Provenance & Policies

**Delivery Record**:
The immutable provenance snapshot frozen when a Ticket is delivered, recording requirement approval, execution model and skills, independent verification, and delivery sign-off.
_Avoid_: Audit Log, Change Receipt, Compliance Ticket

**Provenance Bundle**:
The exportable, immutable JSON evidence package for a Release combining release metadata, artifact digests, and every Delivery Record included in that Release.
_Avoid_: Compliance Export, Audit Dump, SBOM

**Delivery Policy**:
The installation-level approval rule (tightenable per Project) governing whether verified low-risk Changes may auto-queue (`Standard`), require human sign-off (`Human approval`), or enforce separation of duties (`Four-eyes`).
_Avoid_: Governance Mode, Autonomy Level, Approval Matrix
