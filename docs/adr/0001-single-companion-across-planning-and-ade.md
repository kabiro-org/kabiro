# Single Companion Across Planning and ADE

Status: accepted

Kabiro runs two distinct AI execution engines — Kabiro's Orchestrator (for project planning, Wiki, System Studio, and Ticket clarification/coordination) and OpenCode inside Substrate Workspaces (for hands-on Personal Coding) — yet presents **one single Companion** across the entire application, including the standalone pop-out ADE tab (`/projects/$projectId/ide`). We never render two AI sidebars side-by-side and never float an Island over the ADE editor/terminal; instead, one unified Thread Switcher exposes Needs You updates, Orchestrator Threads, Ticket Threads, and Coding Threads inside the same Companion surface, while the shared Composer adapts its controls to the active Thread's capabilities (`Plan/Build`, `Reasoning`, and change receipts only appear on Coding Threads).

## Three-Layer Companion Model & Notification Boundary

Both modes of the single Companion — the floating **Island** (on planning spaces) and the left-docked **Sidebar** (in planning spaces and the ADE) — share the exact same three-layer anatomy and state primitives:

1. **Composer + compact inline Context-Chips**: The input capsule owns prompt composition and renders active prompt attachments (pinned/passive Tickets, files, Wiki pages, images) as a single compact inline strip directly inside the Composer so the Island never jumps vertically when context changes and both modes stay visually identical.
2. **Thread Surface (Peek Drawer / Sidebar Thread)**: Displays the active Orchestrator, Ticket, or Coding thread, interview questions, and Thread Switcher. In floating mode it expands smoothly upward inside the Island (`peek`); in docked mode it occupies the Sidebar body.
3. **Deterministic Companion Tray Stack (state-driven Live Activities, P1–P4)**: A single typed `CompanionTrayItem[]` list shared by both modes renders as a floating Sonner-style stacked deck above the Island (and compactly above the Sidebar Composer when docked) with strict deterministic priority:
   - **P1 · Action Required (`question`)**: Active agent clarification waiting on the user.
   - **P2 · Live Execution (`live`)**: Running AI turn, active Factory auto-setup, or Kaniko work-image build.
   - **P3 · Attention / Readiness (`readiness`)**: Missing `.env` secrets, setup errors, or unconfigured Factory files.
   - **P4 · Ambient Guide (`onboarding`)**: Role-specific, auto-detecting, permanently dismissible Getting Started checklist (Admin, Developer incl. MCP/SSH quick-connect, Product Contributor).
   - When multiple items are active, the stack shows the highest-priority front card with subtle scaled card edges behind it and expands upward on click/hover; while the Peek Drawer is open, it stays compact.

**Strict Ephemeral Toast Boundary**: Transient action confirmations, errors (such as incomplete spec warnings), and cross-project inbox pings belong exclusively in `KabiroToastHost` (top-right auto-dismissing toast stack). The Companion Tray Stack carries zero timer-driven notifications (`islandNotification` is removed) so transient alerts never fight or overwrite live state.

## Considered Options

- **Separate IDE coding sidebar alongside the Orchestrator**: Rejected because it split drafts, triggers (`@`/`/`), question cards, and attention notifications into competing worlds and allowed two AI sidebars to appear simultaneously.
- **Floating Island inside the ADE**: Rejected because a bottom-centered floating bar collides with the Monaco editor, terminal, and status bar during hands-on coding.
- **Single `if/else` activity strip mixed with ad-hoc Island notifications and board banners**: Rejected because simultaneous states silently hid each other, un-timed notifications stuck open, and onboarding banners cluttered project boards.

## Consequences

- The Companion renders as the exact same visual Sidebar pane (left-docked by default, unified `42px` chrome, flat non-stacked Composer) both in the Kabiro desktop shell — staying anchored in place when switching between planning spaces and the ADE — and inside `StandaloneIDEShell` (pop-out ADE tab), reading both Workspace coding state and project-level Orchestrator/Attention state.
- `Cmd+J` always toggles the single Companion regardless of space, and closing the Companion inside the ADE collapses it into a single status pill with live activity and attention count.
- Both the Floating Island and Docked Sidebar consume one deterministic `useCompanionTrayItems` source for Live Activities, Factory Readiness, and role-based Onboarding, while all ephemeral alerts route uniformly through `KabiroToastHost`.
