# Working in Factory

These instructions govern development of Factory itself. Admitted Project agents follow the
separate [runtime coding policy](deploy/opencode-server/config/AGENTS.md).

## Scope and workflow

- Implement the requested scope without speculative APIs or unrelated redesigns. Read existing
  code and tests before changing behavior.
- Use `README.md` for orientation, commands and test lanes, and `deploy/helm/kabiro/README.md`
  for installation and operation. Update existing documentation owners instead of creating
  parallel descriptions; generated evidence belongs under `.kabiro/test-results/`.
- Preserve unrelated work and keep reference checkouts read-only. Perform authorized inspection,
  fixes, configured paid-model calls and owned test setup/cleanup without repeated confirmation.
  Commit and push when authorized; never force-push shared history or publish secrets.
- Respect explicit budgets, platform approvals and product authorization. Coordinate heavy builds
  and live tests against measured host capacity.

## Architecture and product boundaries

- **Runtime**: Factory owns product authority and execution intent; pinned official Substrate owns
  Actor lifecycle and snapshots. Use native ActorTemplates, direct Project containers and the
  Factory Runtime Connector. Prefer native `MEMORY` snapshots with `ROOTFS` cold fallback; never
  promise RAM continuity without restore evidence.
- **Workspace lifecycle**: A Workspace retains its native Actor and canonical files after first
  Source admission. Pause is native durable Suspend; continuing uses native Resume. Do not copy or
  transfer canonical Source on normal Pause/Resume or delete the Actor as a routine Stop.
  Destructive removal and Coding cancellation are separate explicit operations. File access may
  wake paused compute, never inference; App health must not gate Source or UI interaction.
- **Stack**: Greenfield development — remove obsolete paths instead of adding compatibility layers.
  Keep vendor/framework types behind Factory adapters and out of domain modules. Use Solid 2,
  OpenCode 2 via `@opencode/client`, Zero for planning mutations/cached reads, and authenticated
  server commands for runtime lifecycle and decisions.
- **Durability**: Persist intent before external creates with deterministic identity, idempotency
  and recovery. Preserve TLS, egress, writer ownership, external-effect safeguards and real user
  data. Keep logs, heartbeats and resource samples ephemeral.

## Product authority and interface

- Contributors define requirements and research; Developers also use source, Workspaces and Coding.
  Project management controls access/defaults separately from Developer status. Administrators
  manage the installation.
- Requirements are manual by default; reading/saving never starts inference. Implement approves
  saved requirements. Exact-commit Verification and independent review precede human Delivery
  approval or eligible explicit delegation. Background work never inherits personal configuration.
- Explain user actions in plain language without exposing internal runtime jargon. Keep Settings
  scopes distinct, show saved progress, and never present unknown outcomes as success.
- Preserve existing design tokens, public-domain art, Sansita/Inter typography, contrast/material
  rules, accessibility and OS preferences. Use `WorkspaceActionBar` and shared controls from
  `ui/controls.css` (loaded once by `style.css`); feature CSS owns layout and genuine variations.

## Verification

- Always use `mise exec --` and README test lanes. Run affected checks first, then the relevant
  regression suite on the final candidate. Reuse owned test installations; fresh installs qualify
  installation changes and release candidates.
- Docs: `bun run check:docs`. Connector: `bun run connector:check`. UI changes: affected browser
  checks + actually inspected screenshots (plus `test/browser/ui-controls.spec.ts` for shared
  controls across desktop, narrow, keyboard and touch).
- Runtime changes require native proof; keep paid calls in explicit live lanes. Measure before
  optimizing. Clean up only owned resources; never reset a retained installation to pass a test.
