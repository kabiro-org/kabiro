# Working in Kabiro

These instructions govern Kabiro development (admitted Project agents use `deploy/opencode-server/config/AGENTS.md`).

## Product & runtime invariants

- **Software Factory boundary**: Kabiro owns planning, authoring, verification, review, and immutable release artifacts — never production hosting, custom production domains/TLS, production DB provisioning, or high-volume APM/log storage. Bounded OpenTelemetry OTLP/HTTP-JSON intake via `monitoring/` feeds incident diagnosis and agent evals.
- **Workspace lifecycle**: After first Source admission, the native Substrate Actor owns canonical files. Pause = synchronous durable Suspend (`MEMORY` preferred, `ROOTFS` cold fallback; never promise RAM continuity without restore evidence); Resume wakes the original Actor without copying Source or starting AI inference. File access may wake paused compute, never inference; App health must not gate Source or UI interaction.
- **Product authority**: Contributors define requirements/research; Developers also use source, Workspaces, and Coding; Project management is separate from Developer status; Administrators manage the installation. Requirements are manual by default (reading/saving never starts inference); Implement approves the exact saved revision; exact-commit Verification and independent review precede Delivery approval. Background work never inherits personal configuration.
- **Durability & UX**: Persist intent before external creates with deterministic identity and idempotency. Explain user actions and errors in plain language without exposing internal runtime jargon, keep Settings scopes distinct, and never present unknown outcomes as success. Never add a competing inline AI builder prompt box inside Agents Studio (hand off custom tool/workflow edits to Kabiro's Orchestrator).

## Workflow & verification

- Preserve unrelated work and keep reference checkouts read-only.
- Run commands via `mise exec --`. Verify with `mise exec -- bun run check` before claiming completion; inspect screenshots for UI changes.
- Add new tests to existing domain/integration suites using parameterized `test.each` tables instead of spawning one-off per-PR test files.
