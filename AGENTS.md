# Working in Kabiro

These instructions govern Kabiro development (admitted Project agents use `deploy/opencode-server/config/AGENTS.md`).

## Product & architecture principles

- **Software Factory & GitOps boundary**: Kabiro owns planning, authoring, verification, review, and immutable Release artifacts — never production hosting, custom production domains/TLS, production DB provisioning, or high-volume APM/log storage. System Studio models observed topology, local/staging Substrate execution (`.kabiro/system.json`, `.kabiro/actor-template.json`), bounded OTLP/HTTP-JSON signals via `monitoring/`, and immutable Releases — handing off production IaC + CI/CD workflow authoring (GitOps handover) to Kabiro's Orchestrator. Kabiro never executes production cloud applies, holds production cloud credentials, or hosts a cloud deploy OIDC issuer.
- **Workspaces & Developer IDE**: Native Substrate Actors own workspace files and use memory suspend/resume for Pause/Resume. Developer IDE runs as a shared stateless Deployment (never per-user K8s pods). Opening files or resuming compute never starts AI inference; App health never blocks Source or UI interaction.
- **Roles & flows**: Contributors work on planning/Wiki/review; Developers also use source, Workspaces, and Coding; Administrators manage the installation. Editing Tickets/Wiki never triggers unsolicited inference; Verification and Review precede Delivery; background work never inherits personal configuration.
- **Clean data model & UX**: Keep the Drizzle + PostgreSQL schema lean (no 1:1 satellite sprawl, no bloated multi-phase governance triggers, minimal native SQL). Explain actions and errors in plain language, keep Settings scopes clear, and hand off custom agent/workflow and GitOps IaC/CI edits to Kabiro's Orchestrator rather than adding competing inline AI boxes in Studios.

## Anti-bloat & trust-boundary rules

- **Trust internal mTLS control planes**: Trust Substrate, OpenBao, and Forgejo over internal mTLS — never add Byzantine re-hashing, URI-suffix checks, `attemptedAt`/`rejected` journals, or verification TTL caches; authorize once at the command boundary.
- **Table-drop rule**: Never replace a dropped table with a JSONB history array (`revisions[]`, `stagingPromotions[]`) or synthetic `snake_case` mirror; use flat columns or a single current object.
- **Single primitives**: Use `createLiveQuery` + SSE for client reads (no manual HTTP polling or mutation retry loops), `attachPcmWorkletCapture` for voice, `shared/run-bounded.ts` for concurrency, and `createForgeTransport` for Forgejo.
- **Deletion discipline**: Removing or replacing a feature must pass `knip --production`, delete orphaned tests/fixtures/CSS/i18n keys, and tighten `scripts/testing/hygiene.ts` ratchets in the same change.

## Workflow & verification

- Preserve unrelated work and keep reference checkouts read-only.
- Run commands via `mise exec --`. Verify with `mise exec -- bun run check` before claiming completion; inspect screenshots for UI changes.
- Add new tests to existing domain/integration suites using parameterized `test.each` tables instead of spawning one-off per-PR test files.
