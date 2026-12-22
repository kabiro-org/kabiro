# Working in Kabiro

These instructions govern Kabiro development (admitted Project agents use `deploy/opencode-server/config/AGENTS.md`).

## Product & architecture principles

- **Software Factory & GitOps boundary**: Kabiro owns planning, authoring, verification, review, and immutable Release artifacts — never production hosting, custom production domains/TLS, production DB provisioning, or high-volume APM/log storage. System Studio models observed topology, local/staging Substrate execution (`.kabiro/system.json`, `.kabiro/actor-template.json`), bounded OTLP/HTTP-JSON signals via `monitoring/`, and immutable Releases — handing off production IaC + CI/CD workflow authoring (GitOps handover) to Kabiro's Orchestrator. Kabiro never executes production cloud applies, holds production cloud credentials, or hosts a cloud deploy OIDC issuer.
- **Workspaces & Developer IDE**: Native Substrate Actors own workspace files and use memory suspend/resume for Pause/Resume. Developer IDE runs as a browser-only static bundle served directly by Kabiro (never per-user K8s pods). Opening files or resuming compute never starts AI inference; App health never blocks Source or UI interaction.
- **Roles & flows**: Contributors work on planning/Wiki/review; Developers also use source, Workspaces, and Coding; Administrators manage the installation. Editing Tickets/Wiki never triggers unsolicited inference; Verification and Review precede Delivery; background work never inherits personal configuration.
- **Clean data model & UX**: Keep the Drizzle + PostgreSQL schema lean (no 1:1 satellite sprawl, no bloated multi-phase governance triggers, minimal native SQL). Explain actions and errors in plain language, keep Settings scopes clear, and hand off GitOps IaC/CI and architecture edits to OpenCode (Personal Coding) or Kabiro's Orchestrator rather than adding competing inline AI boxes.

## Anti-bloat & trust-boundary rules

- **Trust internal mTLS control planes**: Trust Substrate, OpenBao, and Forgejo over internal mTLS — never add Byzantine re-hashing, URI-suffix checks, `attemptedAt`/`rejected` journals, or verification TTL caches; authorize once at the command boundary.
- **Table-drop rule**: Never replace a dropped table with a JSONB history array (`revisions[]`, `stagingPromotions[]`) or synthetic `snake_case` mirror; use flat columns or a single current object.
- **Single primitives**: Use `createAsyncRead` + SSE for client reads (no manual HTTP polling or mutation retry loops), `shared/run-bounded.ts` for concurrency, and `createForgeTransport` for Forgejo.
- **Substrate images, volumes & startup**: Follow Substrate's official Actor model — pre-bake project dependencies/toolchains in the `work` container image (or mount read-only OCI image volumes via `volumes[].image.reference`), never run uncached `npm ci` / package downloads on cold Actor boot, and keep build/bundler caches in `/tmp` rather than `durableDir` (which is serialized into Suspend/Restore snapshots). Keep heavy optional workspace processes (such as OpenCode `agent`) lazy (`autoStart: false`) and keep `runtime-artifacts.json` decoupled from the `kabiro` image build via Helm ConfigMap.
- **Deletion discipline**: Removing or replacing a feature must pass `knip --production`, delete orphaned tests/fixtures/CSS/i18n keys, and keep `scripts/testing/hygiene.ts` invariants strict (prefer binary bans over brittle count ratchets).

## Solid 2.0 & TanStack Solid Router (SPA + Bun AOT RPC)

- **SPA & typed RPC**: `apps/kabiro` runs as a static Vite SPA using `@tanstack/solid-router` (`@tanstack/router-plugin/vite`) and calls the Bun AOT backend via `rpc` from `apps/kabiro/src/platform/rpc/client.ts` (type-only import of server procedures in `apps/kabiro/src/platform/rpc/procedures*.ts`, served on `/_rpc/<name>` with exact-origin CSRF checks, auth-by-default, Zod validation, and NDJSON streaming). Never import server modules into browser code or call `fetch("/_rpc/...")` directly. (`templates/starter-app` keeps its own TanStack Solid Start SSR setup.)
- **Solid 2.0 reactivity & UI**: Import DOM helpers from `@solidjs/web` and core/store APIs from `solid-js` (never removed 1.x subpaths `solid-js/{web,store,h,html,universal}` or removed exports `onMount`, `Suspense`, `ErrorBoundary`, `Index`, `mergeProps`, `splitProps`). Prefer `onSettled` (returning cleanup) over one-shot `createEffect`, `createChangeEffect` for value-transition reactions, pure compute functions (never mutate/fire side-effects inside `createMemo`/`createStore` derives), default-less `createContext<T>()` for mandatory contexts, `<Loading>` and `<Errored fallback={(err, retry) => ...}>` reading `err()` as an accessor, and `<Repeat>` or keyed `<For>` for lists.

## Workflow & verification

- Preserve unrelated work and keep reference checkouts read-only.
- Run commands via `mise exec --`. Verify with `mise exec -- bun run check` before claiming completion; for UI/flow changes also run the affected browser journey (`mise exec -- bun run test:browser -- test/browser/<journey>.spec.ts`) and inspect screenshots when visual layout changes.
- Add new unit/integration tests to existing domain suites using parameterized `test.each` tables instead of spawning one-off per-PR test files.
- Keep full-stack browser E2E tests in the numbered journeys under `test/browser/` (`01` auth/SSH/PAT→MCP, `02` project setup/Wiki, `03` tickets/autosave/Inbox, `04a/b` Orchestrator/models/i18n/voice, `05` native Solid 2 IDE via `test/fixtures/local-runtime-bridge.ts` & Personal Coding, `06` Code/Visual Review, `07` System Studio/Signals/Releases). Adapt the matching journey when changing a feature, always import `test` from `../fixtures/browser-test` (auto-enforcing `pageerror` + Solid 2.0 diagnostics), and never mock away the live IDE or introduce `waitForTimeout` / `test.skip`.
