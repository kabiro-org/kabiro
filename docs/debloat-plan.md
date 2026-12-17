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
- **Solid 2.0 Effects (`hygiene.ts`):** `createEffect 11 → 9`, `createChangeEffect 41 → 34`
- **Production Deps:** `fflate` removed from production dependencies
- **Net LOC Removed So Far:** **~11,000+ LOC** across **19 green commits on `main`**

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
- [x] **Wave 1D — Setup, Forge & Runtime-K8s Zod/DTO Cut (−187 LOC):** Stripped 12 internal-mTLS Forgejo Zod schemas, per-frame `serveFrameSchema`/`frameInput` Zod parses, `ForgeTransportError`, and `projectSetupView`/`setupInspectionView`/`verificationReceiptInput` output parses.
- [ ] **Wave 1E — 5-Layer RPC & Wiring Collapse:** Delete remaining thin `create*Service` pass-through wrappers, collapse `wiring-runtime.ts`/`wiring-services.ts` + `WiringRefs` cycle hacks, move single-consumer prompts/scanners out of `packages/domain`.
- [ ] **Wave 1F — Usage Crawler & Auth Diet:** Replace `usage/journal.ts` WeakMap OpenCode tree crawler with direct `modelRelay` usage recording; collapse dual OAuth provider & 4× fresh-auth helpers.

### [~] Wave 2 — Runtime, Substrate & Go Connector Root
- [x] **Wave 2A — Go Git/Framing/mTLS/Pool Cut (−672 Go LOC):** Deleted 371-LOC `parent_git_native.go` bare-repo pack-pipe cache, deduplicated `vnc_relay.go` binary WS framing onto `internal/protocol`, stripped per-click PID1/UID0 checks in `native_browser_observation_linux.go`, simplified `substrate-control/pool.go` & `native_skills_linux.go`.
- [x] **Wave 2B — Go `workspacefiles`/Language/Commands Cut (−376 Go LOC):** Simplified `workspacefiles` onto `os.Root` + unified regex search, deduplicated `commands`/`terminal` view/LRU tracking, dropped runtime `bun --version` libc probing in `native_language.go`.
- [x] **Wave 2C — Runtime & Review Media Structural Collapse (−389 LOC):** Merged `SocketStream`/`AppStream` into `WsTunnel`, dropped `GetActor` gRPC round-trip per status callback, deduplicated 7 SQL authority queries in `substrate-configuration.ts`, simplified `review/media.ts` & `runtime-workspace-preview.tsx` (preserving Auto-Zoom Camera 100 %).
- [ ] **Wave 2D — 1 Substrate Actor Lifecycle (`coding/runtime/`):** Collapse `substrate.ts`, `substrate-workspaces.ts`, `substrate-isolated.ts`, `substrate-verification.ts`, and `substrate-browser.ts` into one stateless Actor primitive + 1 canonical `spec` JSONB.
- [ ] **Wave 2E — Single-Hop SSH (`internal/sshgateway` + `internal/sshserver`):** Keep Remote SSH 100 % functional while eliminating redundant inner SSH double-termination over WSS.

### [~] Wave 3 — Agentic Core Root (`agents/`, Personal Coding, Setup)
- [x] **Wave 3A — Learning Lease & Query Diet (−239 LOC):** Dropped 15s `startLeaseRenewal` heartbeat, `ownerToken` lease matching & `serializeLearningProject` ceremony; collapsed 3-query JS wiki join into 1 SQL query & deduplicated UI primitives.
- [x] **Wave 3B — Browser Authority, OpenCode Adapter & Monitor Cut (−328 LOC):** Removed redundant 10s `browser.renewTurn` heartbeat, per-call SHA-256 `ownerIdentity` hashing, Byzantine 4-field `structuredContent` re-checks, `decodeOpenCodeAdmission` field re-checks, raw SQL `WITH observation AS MATERIALIZED` CTE, and double MCP Zod validation in `browser-endpoint.ts`.
- [ ] **Wave 3C — Turn-Authority 4-State, Candidate-Review, OpenCode Core & Studio/Setup:** Collapse 5-phase Turn-Authority lease FSM to 4 states; delete 437-LOC Forgejo RAM grep `candidate-review-tools.ts`; put Personal Coding onto shared OpenCode core; unify LLM execution & probe stack; standardize `studio/` onto OpenAI-compatible HTTP.

### [~] Wave 4 — Planning, Delivery & Integrations Root
- [x] **Wave 4A — Monitoring/Inbox/MCP/DTO Cut (−424 LOC):** Deleted 299-LOC hand-rolled OTLP Protobuf decoder (`otlp-protobuf.ts`), dead monitoring `ownerToken`/double-`monitoringAuthorityIn`, Inbox `validateReceiptItem` re-query & `responsibilityEvent` replay, dead MCP `_version`/`_expectedVersion` params, and Output-DTO Zod parses.
- [x] **Wave 4B — Wiki Proxy & Voice Relay Cut (−350 LOC):** Deleted prototype-patching `retryRateLimited` proxy (+ `provider-retry.test.ts`) and simplified `integrations/voice/live.ts` WebSocket relay.
- [x] **Wave 4C — Wiki, Attachments & Editor Cut (−254 LOC):** Removed 16-MiB Forgejo RAM markdown scraper, whole-table Wiki snapshot retry, `fflate` DOCX XML rejection gauntlet (removed `fflate` from prod deps!), attachment output DTO parse & 2 editor `createChangeEffect` loops.
- [ ] **Wave 4D — Attachments 1-TX Upload, MCP & Delivery Deep Cut:** Collapse 4-TX attachment upload lease to single-POST / single-TX upload + drop JSONB context freezer; stop snapshotting MCP tool schemas into `agent_turn.meta`; unify Delivery queries + server-computed `ticketPhase`/`allowedActions` + shared Ticket/Wiki versioned-draft hook.

### [~] Wave 5 — Frontend Root: Real TanStack Solid Start + Idiomatic Solid 2.0 + UI/CSS
- [x] **Wave 5A — `tokens.css` `light-dark()` & Effects Cut (−194 LOC):** Collapsed light/dark tokens via `light-dark()`, deleted 4s `MutationObserver` in `workspace-navigation.tsx`, removed card-flash & keydown effects in `ticket-board-cards.tsx`, removed `system-studio-workspace.tsx` debounce timer & redundant `review/panel.tsx` `resetScope` effect (`createEffect 11→10`, `createChangeEffect 41→39`).
- [x] **Wave 5B — Realtime, Runtime Picker, Persistence & CSS Cut (−153 LOC):** Collapsed `reads.tsx` cache/observer boilerplate, flattened 3-stage runtime context picker projection, removed `kabiro.tsx` localStorage `createChangeEffect` & `chat-primitives.tsx` nonce `createEffect` (`createEffect 10→9`, `createChangeEffect 39→36`), consolidated `materials.css`/`surfaces.css`.
- [ ] **Wave 5C — Real TanStack Router & Dissolve `DesktopWorkspaceContext`:** Replace 11 hollow route stubs with real routes + loaders; delete `app/navigation/*`, `bootstrap/service.ts` pathname regex, and phantom `WorkspaceTab[]`; collapse 11 horizontally-sliced `kabiro*.ts` files and 4-file split-pane machine into a tiny layout store + feature-owned state.
- [ ] **Wave 5D — Unify Chat & Adopt `@ui-sdk/solid`:** 1 controlled `ChatThread` + `ChatComposer` + 1 prompt queue; adopt `@ui-sdk/solid/{tooltip,resizable,popover}`; delete remaining `controls.css` overlap & reverse-translation maps.

### [x] Wave 6 — Surgical Theia IDE Debloat (`deploy/theia-ide/` + `coding/workspace/developer-ide-*`) (−105 LOC)
- [x] Kept Theia IDE 100 % functional (`112/112` tests passing); eliminated the 11-element tuple `createChangeEffect` (`3 → 1` in `developer-ide-workspace.tsx`), collapsed 2–4× redundant DB auth queries to single-pass workspace auth across `developer-ide-runtime`/`source-controller`/`compute-access`, and cleaned `AbortController` lifecycles & duplicate mirrors in `deploy/theia-ide/`.

### [~] Wave 7 — Final Test & Script Consolidation + Hygiene Lock-In
- [x] **Wave 7A — Scripts, Hygiene & Fixture Cut (−372 LOC):** Trimmed 6 brittle scar rules from `hygiene-ast.ts`/`hygiene.ts`, simplified `connect.ts`, `connector-linux.ts`, `chart.test.ts`, and `kabiro-fixture.ts`, deduplicated RS256 OIDC IdP fixture.
- [x] **Wave 7B-1 — Delete Embedded Vite Server in Playwright (−297 LOC):** Deleted `ticket-hydration-fixture.ts` and `kabiroFixtureStart`.
- [ ] **Wave 7B-2 — Test Suite Consolidation:** Shrink 951-LOC fake Substrate simulator to ~120-LOC RPC stub; slim `test/fixtures/server-functions.ts`; merge split integration suites (`attachments`, `identity`, `mcp`, `substrate-browser`); unify remaining subprocess & Docker test fixtures; lock final ratchets.
