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
Human review feedback anchored directly to a code diff line, visual preview region, or recording timestamp, distinct from Companion Threads.
_Avoid_: Review Chat
