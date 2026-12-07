# Working in Kabiro

These instructions govern Kabiro development (admitted Project agents use `deploy/opencode-server/config/AGENTS.md`).

## Product & architecture principles

- **Software Factory boundary**: Kabiro owns planning, authoring, verification, review, and release artifacts — never production hosting, custom production domains/TLS, production DB provisioning, or high-volume APM/log storage. Bounded OTLP/HTTP-JSON intake via `monitoring/` feeds incident diagnosis and agent evals.
- **Workspaces**: Native Substrate Actors own workspace files and use memory suspend/resume for Pause/Resume. Opening files or resuming compute never starts AI inference; App health never blocks Source or UI interaction.
- **Roles & flows**: Contributors work on planning/Wiki/review; Developers also use source, Workspaces, and Coding; Administrators manage the installation. Editing Tickets/Wiki never triggers unsolicited inference; Verification and Review precede Delivery; background work never inherits personal configuration.
- **Clean data model & UX**: Keep the Drizzle + PostgreSQL + Zero schema lean (no 1:1 satellite sprawl, no bloated multi-phase governance triggers, minimal native SQL). Explain actions and errors in plain language, keep Settings scopes clear, and hand off custom agent/workflow edits to Kabiro's Orchestrator rather than adding competing inline AI boxes in Agents Studio.

## Workflow & verification

- Preserve unrelated work and keep reference checkouts read-only.
- Run commands via `mise exec --`. Verify with `mise exec -- bun run check` before claiming completion; inspect screenshots for UI changes.
- Add new tests to existing domain/integration suites using parameterized `test.each` tables instead of spawning one-off per-PR test files.
