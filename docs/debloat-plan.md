# Kabiro Greenfield Root-Debloat Plan

Living architectural checklist for eliminating structural bloat across Kabiro (~296k LOC baseline → **−24 % to −34 %** / ~70k–100k LOC removed while keeping 100 % of real product value).

## Core Principles (Non-Negotiable)

1. **Greenfield Repository — Never Used in Production:** Zero backwards-compatibility shims, zero legacy migration bridges, zero dual-mode flags. Clean the Drizzle schema directly and regenerate `packages/db/migrations/0001_baseline.sql` cleanly.
2. **Tests & Custom Linters Follow Architecture (Not Vice Versa):** If a test, fixture, mock harness, or custom AST rule protects an obsolete smell or blocks tearing out a broken abstraction, delete or rewrite it in the same commit.
3. **Root-Cause Surgery ("Entwurzelung"):** Fix every structural smell at its root — regardless of how many files need to be touched. No band-aids, no pass-through wrappers, no duplicated engines.
4. **Direct on `main`, Wave by Wave:** Small, clean, compiling commits directly on `main`. `mise exec -- bun run check` must stay green after every wave, and `scripts/testing/hygiene.ts` ratchets tighten immediately to the new clean floor.
5. **Protected Core Product Features (Never Remove):**
   - **Remote SSH** (`sshgateway` + `sshserver`) — keep 100 % functional, simplify internal double-hop termination.
   - **Theia Developer IDE** (`deploy/theia-ide/`) — keep Theia, surgically debloat (single edge auth, single SSE, `list-files` instead of 400-POST browser BFS).
   - **Focus Review Auto-Zoom Camera** (`coding/review/camera.ts`, `recording-stage.tsx`, `recording_cues.go`) — keep auto-zoom cinematography, pixel-diff cues, scenario seeks, frame capture, and pin comments 100 % intact.

## Target Architectural Floor

- **DB Locks:** `0 FOR SHARE` (was 4), `1 pg_advisory_*lock` for migrations only (was 4), `≤ 3 FOR UPDATE` (was 18).
- **Solid 2.0 Reactivity:** `≤ 4 createEffect` (was 11), `≤ 10 createChangeEffect` (was 41), real TanStack Solid Start routes + loaders (no hollow stubs or phantom `WorkspaceTab[]`).
- **Trust Internal mTLS:** Authorize once at the command boundary; no per-click/per-tool-call re-verification against Substrate, OpenCode, or Forgejo.
- **Single Primitives:** 1 Substrate Actor lifecycle, 1 OpenCode session/stream core, 1 LLM SDK stack, 1 Chat thread/composer/queue, 1 Repo scanner, 1 Subprocess/Docker test helper, 0 pass-through `create*Service` layers, 0 Output-DTO Zod re-parsing on DB reads.

---

## Wave Roadmap (Bottom-Up Dependency Order)

### [x] Wave 0 — Unblock & Dead Ballast Drop (~5–6k LOC)
- [x] Delete dead `deploy/opencode-server/install-skills.mjs` (+ `.d.mts`, Dockerfile copy, image-proof check, dead JS installer test).
- [x] Delete legacy `stateStorage: pvc` / `own-state` Dual-Mode from `deploy/helm/kabiro/`.
- [x] Purge zombie `"mastra"` / `"mastra-provider"` engine discriminators across schema, domain, server, i18n, and tests.
- [x] Delete dead upstream-OpenCode Docker harness (`pinned-opencode.ts`, `opencode-process.mjs`, 5 upstream-OpenCode tests), single-consumer `native-process-protocol.ts`, fake-E2E `substrate-factory-e2e.test.ts`, unrun `openbao.test.ts`/`openbao.ts`, and brittle script mock tests (`starter-image-proof.test.ts`, `installation.test.ts`, `connect.test.ts`).
- [x] Pass `mise exec -- bun run check` and commit Wave 0 on `main`.

### [ ] Wave 1 — Foundation, Data Model & RPC Root (~9.5–12.5k LOC)
- [ ] **Schema (`packages/db`):** Drop 14 unreferenced SCIM/OAuth tables in `schema/auth.ts`; eliminate hidden JSONB state-machine/history blobs (`project.setupReadiness`, `project.releaseGrants` 6× CAS, `ticket_conversation.contexts[]` full-JSONB CAS, dead `change.meta` fields, redundant JSONB GINs); add direct `cpu_milli`/`memory_mib` columns on `runtime_attempt`; regenerate `0001_baseline.sql`.
- [x] **DB Locks:** Eliminate all 4 `FOR SHARE`, 3 non-migration `pg_advisory_*lock` (incl. global `'kabiro-execution-capacity'`), and ~14 redundant `FOR UPDATE` locks; tighten `hygiene.ts` ratchets (`18/4/4 → 2/0/1`).
- [ ] **5-Layer RPC Collapse:** Delete thin `create*Service` pass-through wrappers, stop Output-DTO Zod `.parse()` on trusted DB reads, replace `wiring-runtime.ts`/`wiring-services.ts` + `WiringRefs` cycle hacks with a clean lazy container.
- [ ] **`packages/domain` Diet:** Delete 28 zero-consumer exports, move single-consumer LLM prompts & repo scanners into their owning server modules, unify Skill/MCP types into `LibraryView<T>`.
- [ ] **Server & Auth Cleanup:** Shrink `invalidation-hub.ts` (drop in-memory RBAC mirror), replace `access/runtime.ts` grant cache & 30s `revocation.ts` sweeper, drop duplicate LISTEN-epoch caches, replace `usage/journal.ts` WeakMap OpenCode crawler with direct `modelRelay` usage recording, collapse dual OAuth provider & 4× fresh-auth helpers.

### [ ] Wave 2 — Runtime, Substrate & Go Connector Root (~9–12k LOC)
- [ ] **1 Substrate Actor Lifecycle (`coding/runtime/`):** Collapse `substrate.ts`, `substrate-workspaces.ts`, `substrate-isolated.ts`, `substrate-verification.ts`, `substrate-browser.ts`, and 7 SQL auth guards in `substrate-configuration.ts` into one stateless Actor primitive + 1 canonical `spec` JSONB + 1 WS tunnel in `hub-streams.ts`; drop `GetActor` per status callback; simplify `runtime-workspace-preview.tsx`.
- [ ] **Browser QA & Review (`internal/browser`, `coding/review/`):** Preserve Auto-Zoom Camera (`camera.ts`, `recording-stage.tsx`, `recording_cues.go`) 100 %; cut unused Linux Desktop Computer-Use (`agent-desktop`/`desktop_*`/`openbox`/`dbus`/`xdotool`), replace 48-KiB Base64 JSON-RPC video download with HTTP GET `.webm`, drop per-click `git status`/PID1/UID0 re-checks in `native_browser_observation_linux.go`, deduplicate `vnc_relay.go` binary WS codec, simplify `review/media.ts` to single-shot upload.
- [ ] **Go Connector & `substrate-control`:** Replace 397-LOC custom grep in `workspacefiles` with `git grep`/`rg`, remove 3-layer HTTP-over-Unix-socket proxy in favor of direct `os.Root`, delete 371-LOC `parent_git_native.go` pack-pipe cache, simplify SSH to Single-Hop (keeping Remote SSH 100 % functional), slim `internal/language` & merge `commands`/`terminal_command`, shrink `services/substrate-control/pool.go`.

### [ ] Wave 3 — Agentic Core Root (`agents/`, Personal Coding, Setup) (~10.5–14k LOC)
- [ ] **Turn-Authority & Candidate Review:** Collapse 5-phase Turn-Authority lease FSM (drop `dispatching`, `ownerToken` 10s heartbeats, 232-LOC `recoverExternal`, `decodeOpenCodeAdmission`, per-call `authorizeBrowserLease`) to 4 states + authorize-once; delete 437-LOC Forgejo RAM grep `candidate-review-tools.ts` and simplify `candidate-review.ts` to 1 `submit_review_report` tool.
- [ ] **Single OpenCode Core & Single LLM SDK:** Put Personal Coding (`coding/workspace/personal-coding*.ts`) onto the shared OpenCode core + 1 workspace git helper; unify the LLM execution & probe stack onto one SDK; unify the 4 streaming/reconnect engines.
- [ ] **`learning/` & `studio/` & `platform/setup/`:** Strip `learning/` 12-table ETL, custom HTTP MCP callback server, 2s polling/nudge loop, and 4-CTE BI warehouse (keep Repo Audit / Work Review → Proposals → Ticket/Dismiss); standardize `studio/` onto OpenAI-compatible HTTP; delete `setup/readiness.ts` 7-step JSONB workflow & deduplicate the 3 repo scanners.

### [ ] Wave 4 — Planning, Delivery & Integrations Root (~10–13k LOC)
- [ ] **Attachments:** Collapse 4-TX upload lease into single-POST / single-TX multipart upload + direct `attachment_reference` reads.
- [ ] **Monitoring:** OTLP/HTTP-JSON only per `AGENTS.md` (delete 299-LOC hand-rolled Protobuf decoder), delete dead `ownerToken`/delegation/double-`monitoringAuthorityIn` ceremony.
- [ ] **Wiki (`planning/knowledge/`):** Linear generation job (drop whole-table snapshot retry, prototype-patching model proxy, BigInt JSONB queue, 16-MiB RAM Forgejo markdown scraper).
- [ ] **MCP (`integrations/mcp/`):** Delete dead `_version`/`credentialEpoch`/`policyVersion`, drop per-turn JSONB tool-schema snapshotting, call existing controllers directly.
- [ ] **Inbox, Board, Tickets, Delivery, Editor & Voice:** 1-row idempotent inbox receipt upsert, drop `expectedVersion` CAS on trivial metadata (icons/covers/assignee/epics), 1 unified Delivery query + server-computed `ticketPhase`/`allowedActions`, 1 shared Ticket/Wiki versioned-draft hook, simplify `planning/editor/` custom blocks/popovers & `integrations/voice/live.ts`.

### [ ] Wave 5 — Frontend Root: Real TanStack Solid Start + Idiomatic Solid 2.0 + UI/CSS (~8–11k LOC)
- [ ] **Real TanStack Router:** Replace 11 hollow route stubs with real routes + loaders; delete `app/navigation/*`, `bootstrap/service.ts` pathname regex, and phantom `WorkspaceTab[]`.
- [ ] **Dissolve `DesktopWorkspaceContext`:** Collapse 11 horizontally-sliced files and 4-file split-pane machine into a tiny layout store + feature-owned state; expose `createStore` directly without `[getter, setter]` wrappers or 45-prop drilling.
- [ ] **Unify Chat & `createLiveQuery`:** 1 controlled `ChatThread` + `ChatComposer` + 1 prompt queue across all surfaces; 1 `createLiveQuery` dialect without `.subscribe()` or dual effects.
- [ ] **`@ui-sdk/solid` & Single Styling System:** Replace hand-rolled tooltip/resizer/popover engines with `@ui-sdk/solid/*`; collapse `tokens.css` via `light-dark()`, delete `surfaces.css` & `controls.css` overlap & reverse-translation maps.

### [ ] Wave 6 — Surgical Theia IDE Debloat (`deploy/theia-ide/` + `coding/workspace/developer-ide-*`) (~2–3k LOC)
- [ ] Keep Theia IDE 100 % functional; replace 400-POST browser BFS file crawl with a single `list-files` endpoint; unify `kabiro-runtime-context`, `kabiro-writer`, and `kabiro-compute-status` onto 1 SSE stream; authorize once at the IDE edge boundary; replace 11-tuple `createChangeEffect` in `developer-ide-workspace.tsx`.

### [ ] Wave 7 — Final Test & Script Consolidation + Hygiene Lock-In (~14–20k LOC)
- [ ] Shrink 951-LOC fake Substrate simulator to ~120-LOC RPC stub; delete `test/fixtures/server-functions.ts` regex scraper/CORS proxy & embedded Vite hydration server; keep 8–10 real E2E Playwright journeys.
- [ ] Merge split integration suites (`attachments`, `identity`, `mcp`, `substrate-browser`), replace raw SQL JSONB hacks with API/seed helpers.
- [ ] Unify 5 subprocess wrappers → `scripts/shared/exec.ts` and 5 Docker fixtures → `test/fixtures/docker.ts`; collapse `hygiene-ast.ts` + `hygiene.ts` + `lanes.ts` to clean invariants and lock final ratchets.
