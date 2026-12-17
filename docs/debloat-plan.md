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

## Live Progress Scoreboard

- **DB Locks (`hygiene.ts`):** `FOR UPDATE 18 → 2`, `FOR SHARE 4 → 0`, `pg_advisory_*lock 4 → 1` (migration-only)
- **Solid 2.0 Effects (`hygiene.ts`):** `createEffect 11 → 10`, `createChangeEffect 41 → 39`
- **Net LOC Removed So Far:** **~9,100 LOC** across **10 green commits on `main`**

---

## Wave Roadmap (Bottom-Up Dependency Order)

### [x] Wave 0 — Unblock & Dead Ballast Drop (−6,072 LOC)
- [x] Delete dead `deploy/opencode-server/install-skills.mjs` (+ `.d.mts`, Dockerfile copy, image-proof check, dead JS installer test).
- [x] Delete legacy `stateStorage: pvc` / `own-state` Dual-Mode from `deploy/helm/kabiro/`.
- [x] Purge zombie `"mastra"` / `"mastra-provider"` engine discriminators across schema, domain, server, i18n, and tests.
- [x] Delete dead upstream-OpenCode Docker harness (`pinned-opencode.ts`, `opencode-process.mjs`, 5 upstream-OpenCode tests), single-consumer `native-process-protocol.ts`, fake-E2E `substrate-factory-e2e.test.ts`, unrun `openbao.test.ts`/`openbao.ts`, and brittle script mock tests (`starter-image-proof.test.ts`, `installation.test.ts`, `connect.test.ts`).

### [~] Wave 1 — Foundation, Data Model & RPC Root
- [x] **Wave 1A — DB Locks Eradication:** Eliminated 23 DB locks (`FOR UPDATE 18→2`, `FOR SHARE 4→0`, `advisory 4→1` incl. global `'kabiro-execution-capacity'`); locked `hygiene.ts` ratchets.
- [x] **Wave 1B — Server Infrastructure Diet (−398 LOC):** Stripped in-memory RBAC mirror from `invalidation-hub.ts`, dropped 30s full-table `revocation.ts` sweeper, simplified `maintenance.ts` cache.
- [x] **Wave 1C — Metadata CAS & Zero-Consumer Domain Prune (−103 LOC):** Dropped `expectedVersion` CAS ceremony on library covers & wiki icons/moves; deleted dead `validateMCPSelection`, `decodeUTF8Text`, `UTF8TextPageError`, `libraryCoverState`.
- [ ] **Wave 1D — 5-Layer RPC & Wiring Collapse:** Delete remaining thin `create*Service` pass-through wrappers, drop remaining Output-DTO Zod `.parse()` calls, collapse `wiring-runtime.ts`/`wiring-services.ts` + `WiringRefs` cycle hacks, move single-consumer prompts/scanners out of `packages/domain`.
- [ ] **Wave 1E — Usage Crawler & Auth Diet:** Replace `usage/journal.ts` WeakMap OpenCode tree crawler with direct `modelRelay` usage recording; collapse dual OAuth provider & 4× fresh-auth helpers; eliminate hidden JSONB state-machine blobs (`project.setupReadiness`, `project.releaseGrants` 6× CAS, `ticket_conversation.contexts[]` full-JSONB CAS).

### [~] Wave 2 — Runtime, Substrate & Go Connector Root
- [x] **Wave 2A — Go Git/Framing/mTLS/Pool Cut (−672 Go LOC):** Deleted 371-LOC `parent_git_native.go` bare-repo pack-pipe cache, deduplicated `vnc_relay.go` binary WS framing onto `internal/protocol`, stripped per-click PID1/UID0 checks in `native_browser_observation_linux.go`, simplified `substrate-control/pool.go` & `native_skills_linux.go`.
- [x] **Wave 2B — Go `workspacefiles`/Language/Commands Cut (−376 Go LOC):** Simplified `workspacefiles` onto `os.Root` + unified regex search, deduplicated `commands`/`terminal` view/LRU tracking, dropped runtime `bun --version` libc probing in `native_language.go`.
- [ ] **Wave 2C — 1 Substrate Actor Lifecycle (`coding/runtime/`):** Collapse `substrate.ts`, `substrate-workspaces.ts`, `substrate-isolated.ts`, `substrate-verification.ts`, `substrate-browser.ts`, and 7 SQL auth guards in `substrate-configuration.ts` into one stateless Actor primitive + 1 canonical `spec` JSONB + 1 WS tunnel in `hub-streams.ts`; drop `GetActor` per status callback; simplify `runtime-workspace-preview.tsx` & `review/media.ts` (preserving Auto-Zoom Camera 100 %).
- [ ] **Wave 2D — Single-Hop SSH (`internal/sshgateway` + `internal/sshserver`):** Keep Remote SSH 100 % functional while eliminating redundant inner SSH double-termination over WSS.

### [ ] Wave 3 — Agentic Core Root (`agents/`, Personal Coding, Setup)
- [ ] **Turn-Authority & Candidate Review:** Collapse 5-phase Turn-Authority lease FSM (drop `dispatching`, `ownerToken` 10s heartbeats, 232-LOC `recoverExternal`, `decodeOpenCodeAdmission`, per-call `authorizeBrowserLease`) to 4 states + authorize-once; delete 437-LOC Forgejo RAM grep `candidate-review-tools.ts` and simplify `candidate-review.ts` to 1 `submit_review_report` tool.
- [ ] **Single OpenCode Core & Single LLM SDK:** Put Personal Coding (`coding/workspace/personal-coding*.ts`) onto the shared OpenCode core + 1 workspace git helper; unify the LLM execution & probe stack onto one SDK; unify the 4 streaming/reconnect engines.
- [ ] **`learning/` & `studio/` & `platform/setup/`:** Strip `learning/` 12-table ETL, custom HTTP MCP callback server, 2s polling/nudge loop, and 4-CTE BI warehouse; standardize `studio/` onto OpenAI-compatible HTTP; delete `setup/readiness.ts` 7-step JSONB workflow & deduplicate the 3 repo scanners.

### [~] Wave 4 — Planning, Delivery & Integrations Root
- [x] **Wave 4A — Monitoring/Inbox/MCP/DTO Cut (−424 LOC):** Deleted 299-LOC hand-rolled OTLP Protobuf decoder (`otlp-protobuf.ts`), dead monitoring `ownerToken`/double-`monitoringAuthorityIn`, Inbox `validateReceiptItem` re-query & `responsibilityEvent` replay, dead MCP `_version`/`_expectedVersion` params, and Output-DTO Zod parses.
- [x] **Wave 4B — Wiki Proxy & Voice Relay Cut (−350 LOC):** Deleted prototype-patching `retryRateLimited` proxy (+ `provider-retry.test.ts`) and simplified `integrations/voice/live.ts` WebSocket relay.
- [ ] **Wave 4C — Attachments, Wiki, MCP & Delivery Deep Cut:** Collapse 4-TX attachment upload lease to single-POST / single-TX upload + drop JSONB context freezer; drop Wiki BigInt JSONB queue & 16-MiB RAM markdown scraper; stop snapshotting MCP tool schemas into `agent_turn.meta`; unify Delivery queries + server-computed `ticketPhase`/`allowedActions` + shared Ticket/Wiki versioned-draft hook; simplify `planning/editor/` dual-stack custom blocks & popovers.

### [~] Wave 5 — Frontend Root: Real TanStack Solid Start + Idiomatic Solid 2.0 + UI/CSS
- [x] **Wave 5A — `tokens.css` `light-dark()` & Effects Cut (−194 LOC):** Collapsed light/dark tokens via `light-dark()`, deleted 4s `MutationObserver` in `workspace-navigation.tsx`, removed card-flash & keydown effects in `ticket-board-cards.tsx`, removed `system-studio-workspace.tsx` debounce timer & redundant `review/panel.tsx` `resetScope` effect (`createEffect 11→10`, `createChangeEffect 41→39`).
- [ ] **Wave 5B — Real TanStack Router & Dissolve `DesktopWorkspaceContext`:** Replace 11 hollow route stubs with real routes + loaders; delete `app/navigation/*`, `bootstrap/service.ts` pathname regex, and phantom `WorkspaceTab[]`; collapse 11 horizontally-sliced `kabiro*.ts` files and 4-file split-pane machine into a tiny layout store + feature-owned state.
- [ ] **Wave 5C — Unify Chat, `createLiveQuery`, `@ui-sdk/solid` & CSS:** 1 controlled `ChatThread` + `ChatComposer` + 1 prompt queue; 1 `createLiveQuery` dialect without `.subscribe()` or dual effects; adopt `@ui-sdk/solid/{tooltip,resizable,popover}`; delete `surfaces.css` & `controls.css` overlap & reverse-translation maps.

### [ ] Wave 6 — Surgical Theia IDE Debloat (`deploy/theia-ide/` + `coding/workspace/developer-ide-*`)
- [ ] Keep Theia IDE 100 % functional; replace 400-POST browser BFS file crawl with a single `list-files` endpoint; unify `kabiro-runtime-context`, `kabiro-writer`, and `kabiro-compute-status` onto 1 SSE stream; authorize once at the IDE edge boundary; replace 11-tuple `createChangeEffect` in `developer-ide-workspace.tsx`.

### [~] Wave 7 — Final Test & Script Consolidation + Hygiene Lock-In
- [x] **Wave 7A — Scripts, Hygiene & Fixture Cut (−372 LOC):** Trimmed 6 brittle scar rules from `hygiene-ast.ts`/`hygiene.ts`, simplified `connect.ts`, `connector-linux.ts`, `chart.test.ts`, and `kabiro-fixture.ts`, deduplicated RS256 OIDC IdP fixture.
- [ ] **Wave 7B — Test Suite Consolidation:** Shrink 951-LOC fake Substrate simulator to ~120-LOC RPC stub; delete `test/fixtures/server-functions.ts` regex scraper/CORS proxy & embedded Vite hydration server; merge split integration suites (`attachments`, `identity`, `mcp`, `substrate-browser`); unify remaining subprocess & Docker test fixtures; lock final ratchets.
