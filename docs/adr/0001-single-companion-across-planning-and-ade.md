# Single Companion Across Planning and ADE

Status: accepted

Kabiro runs two distinct AI execution engines — Kabiro's Orchestrator (for project planning, Wiki, System Studio, and Ticket clarification/coordination) and OpenCode inside Substrate Workspaces (for hands-on Personal Coding) — yet presents **one single Companion** across the entire application, including the standalone pop-out ADE tab (`/projects/$projectId/ide`). We never render two AI sidebars side-by-side and never float an Island over the ADE editor/terminal; instead, one unified Thread Switcher exposes Needs You updates, Orchestrator Threads, Ticket Threads, and Coding Threads inside the same Companion surface, while the shared Composer adapts its controls to the active Thread's capabilities (`Plan/Build`, `Reasoning`, and change receipts only appear on Coding Threads).

## Considered Options

- **Separate IDE coding sidebar alongside the Orchestrator**: Rejected because it split drafts, triggers (`@`/`/`), question cards, and attention notifications into competing worlds and allowed two AI sidebars to appear simultaneously.
- **Floating Island inside the ADE**: Rejected because a bottom-centered floating bar collides with the Monaco editor, terminal, and status bar during hands-on coding.

## Consequences

- The Companion renders as the exact same visual Sidebar pane (left-docked by default, unified `42px` chrome, flat non-stacked Composer) both in the Kabiro desktop shell — staying anchored in place when switching between planning spaces and the ADE — and inside `StandaloneIDEShell` (pop-out ADE tab), reading both Workspace coding state and project-level Orchestrator/Attention state.
- `Cmd+J` always toggles the single Companion regardless of space, and closing the Companion inside the ADE collapses it into a single status pill with live activity and attention count.
