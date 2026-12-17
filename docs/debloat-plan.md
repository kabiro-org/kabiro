# Kabiro Greenfield Root-Debloat Plan

Living architectural record & checklist for the greenfield root-debloat executed across Kabiro.

## Core Principles (Non-Negotiable)

1. **Greenfield Repository — Never Used in Production:** Zero backwards-compatibility shims, zero legacy migration bridges, zero dual-mode flags.
2. **Tests & Custom Linters Follow Architecture (Not Vice Versa):** Obsolete tests, mock harnesses, and brittle AST scar rules are deleted or rewritten alongside root-cause surgery.
3. **Root-Cause Surgery ("Entwurzelung"):** Fix structural smells at the root across every vertical slice without fear of deleting or rewriting.
4. **Direct on `main`, Wave by Wave:** Atomic, compiling commits directly on `main` with full `mise exec -- bun run check` green after every wave and `scripts/testing/hygiene.ts` ratchets locked to zero headroom.
5. **Protected Core Product Features (100 % Preserved):**
   - **Remote SSH** (`sshgateway` + `sshserver`) — 100 % functional & verified with `-race`.
   - **Theia Developer IDE** (`deploy/theia-ide/`) — 100 % functional & surgically debloated (`112/112` tests green).
   - **Focus Review Auto-Zoom Camera** (`coding/review/camera.ts`, `recording-stage.tsx`, `recording_cues.go`) — 100 % intact.

## Locked Architectural Floor (`scripts/testing/hygiene.ts`)

| Metric | Before | After | Delta |
|---|---:|---:|---:|
| `FOR UPDATE` locks | 18 | **2** | **−89 %** |
| `FOR SHARE` locks | 4 | **0** | **−100 %** |
| `pg_advisory_*lock` | 4 | **1** *(migrate only)* | **−75 %** |
| `createEffect` | 11 | **4** | **−64 %** |
| `createChangeEffect` | 41 | **26** | **−37 %** |
| Owned TS modules (`architecture.ts`) | 658 | **648** | **−10 modules** |
| Deleted dead/redundant files | — | **48+ files deleted** | `fflate` out of prod deps |

---

## Completed Waves (`main`)

### [x] Wave 0 — Unblock & Dead Ballast Drop (−6,072 LOC)
- [x] Deleted dead `deploy/opencode-server/install-skills.mjs` (+ `.d.mts`, Dockerfile copy, image-proof check, JS installer test).
- [x] Deleted legacy `stateStorage: pvc` / `own-state` Dual-Mode from `deploy/helm/kabiro/`.
- [x] Purged zombie `"mastra"` / `"mastra-provider"` engine discriminators across schema, domain, server, i18n, and tests.
- [x] Deleted dead upstream-OpenCode Docker harness (`pinned-opencode.ts`, `opencode-process.mjs`, 5 upstream-OpenCode tests), `native-process-protocol.ts`, `substrate-factory-e2e.test.ts`, `openbao.test.ts`/`openbao.ts`, and brittle script mock tests (`starter-image-proof.test.ts`, `installation.test.ts`, `connect.test.ts`).

### [x] Wave 1 — Foundation, Data Model, Locks, Platform & Domain (−2,312 LOC)
- [x] **Wave 1A:** Eradicated 23 DB locks (`FOR UPDATE 18→2`, `FOR SHARE 4→0`, `advisory 4→1` incl. global `'kabiro-execution-capacity'`).
- [x] **Wave 1B (−398 LOC):** Stripped in-memory RBAC mirror from `invalidation-hub.ts`, dropped 30s full-table `revocation.ts` sweeper, simplified `maintenance.ts` cache.
- [x] **Wave 1C (−103 LOC):** Dropped `expectedVersion` CAS on library covers & wiki icons/moves; deleted dead `validateMCPSelection`, `decodeUTF8Text`, `UTF8TextPageError`, `libraryCoverState`.
- [x] **Wave 1D (−187 LOC):** Stripped 12 internal-mTLS Forgejo Zod schemas, per-frame `serveFrameSchema`/`frameInput` Zod parses, `ForgeTransportError`, and `setup`/`diagnostics` output parses.
- [x] **Wave 1E (−1,561 LOC):** Collapsed `platform/{server,access,usage}` (`static-assets.ts`, `lifecycle.ts`, `transport.ts`, `identity-configuration.ts`, `fresh-authentication.tsx` −1 `createChangeEffect`, `wiring-*`, `usage/journal.ts`), unified `packages/auth/src/adapter-bridge.ts`, and trimmed `packages/domain/src/`.

### [x] Wave 2 — Runtime, Substrate & Go Connector Root (−2,353 LOC)
- [x] **Wave 2A (−672 Go LOC):** Deleted 371-LOC `parent_git_native.go` bare-repo pack-pipe cache, deduplicated `vnc_relay.go` binary WS framing onto `internal/protocol`, stripped per-click PID1/UID0 checks in `native_browser_observation_linux.go`, simplified `substrate-control/pool.go` & `native_skills_linux.go`.
- [x] **Wave 2B (−376 Go LOC):** Simplified `workspacefiles` onto `os.Root` + unified regex search, deduplicated `commands`/`terminal` view/LRU tracking, dropped runtime `bun --version` libc probing in `native_language.go`.
- [x] **Wave 2C (−389 LOC):** Merged `SocketStream`/`AppStream` into `WsTunnel`, dropped `GetActor` gRPC round-trip per status callback, deduplicated 7 SQL authority queries in `substrate-configuration.ts`, simplified `review/media.ts` & `runtime-workspace-preview.tsx`.
- [x] **Wave 2D (−412 LOC):** Collapsed `substrate-verification.ts` into `substrate-isolated.ts`, removed 14-callback `startOwnedSubstrateAttempt` & `classifyWorkspaceProvisionPhase`, dropped redundant `policyIn` resume query, deduplicated `deleteBoundActor` onto `deleteNativeResource`.
- [x] **Wave 2E (−504 Go LOC):** Simplified `sshgateway`, `sshserver`, `processes`, and `control` onto idiomatic Go stdlib (`context.AfterFunc`, `sync.OnceFunc`, `WaitGroup.Go`, `protocol.WriteChunks`, `ssh.DiscardRequests`) with Remote SSH 100 % green.

### [x] Wave 3 — Agentic Core Root (`agents/` & Personal Coding) (−2,056 LOC)
- [x] **Wave 3A (−239 LOC):** Dropped 15s `startLeaseRenewal` heartbeat, `ownerToken` lease matching & `serializeLearningProject` ceremony in `agents/learning/`; collapsed 3-query JS wiki join into 1 SQL query.
- [x] **Wave 3B (−328 LOC):** Removed redundant 10s `browser.renewTurn` heartbeat, per-call SHA-256 `ownerIdentity`, Byzantine 4-field `structuredContent` re-checks, `decodeOpenCodeAdmission`, raw SQL `WITH observation AS MATERIALIZED` CTE, and double MCP Zod validation in `browser-endpoint.ts`.
- [x] **Wave 3C (−1,489 LOC):** Deleted 123 LOC of manual store getter/setter wrappers in `studio/agent-detail-workbench-state.ts`, replaced `agents-workspace.tsx` `createChangeEffect` with pure `createMemo`, replaced 6-iteration CAS retry loop in `models/connections.ts` with 1 atomic JSONB update, replaced full-JSONB byte-equality CAS in `conversations/store.ts`, eliminated double auth & O(N) lookup in `personal-git.ts`, collapsed `relay.ts` & `personal-coding-form-card.tsx`.

### [x] Wave 4 — Planning, Delivery & Integrations Root (−2,275 LOC)
- [x] **Wave 4A (−424 LOC):** Deleted 299-LOC hand-rolled OTLP Protobuf decoder (`otlp-protobuf.ts`), dead monitoring `ownerToken`/double-`monitoringAuthorityIn`, Inbox `validateReceiptItem` re-query & `responsibilityEvent` replay, dead MCP `_version`/`_expectedVersion` params, and Output-DTO Zod parses.
- [x] **Wave 4B (−350 LOC):** Deleted prototype-patching `retryRateLimited` proxy (+ `provider-retry.test.ts`) and simplified `integrations/voice/live.ts`.
- [x] **Wave 4C (−254 LOC):** Removed 16-MiB Forgejo RAM markdown scraper, whole-table Wiki snapshot retry, `fflate` DOCX XML rejection gauntlet (moved `fflate` out of prod deps), attachment output DTO parse & 2 editor `createChangeEffect` loops.
- [x] **Wave 4D (−1,247 LOC, 9 files deleted):** Replaced 6-iteration full-JSONB CAS loop in `releases/access-grants.ts`, removed `deliveryViewSchema.parse` & `ticketDetailSchema.parse`, replaced 60s `Bun.sleep` drain loop in `delivery/controller.ts`, deleted 9 internal-only wrapper files across `change/`, `delivery/`, `mcp/`, `board/`, and `inbox/`, and eliminated 3 more `createChangeEffect` loops (`mcp/library.tsx`, `ticket-board-cards.tsx`, `inbox/workspace.tsx`).

### [x] Wave 5 — Frontend Solid 2.0, Realtime, Desktop, UI & CSS (−1,436 LOC)
- [x] **Wave 5A (−199 LOC):** Collapsed `tokens.css` via `light-dark()`, deleted 4s `MutationObserver` in `workspace-navigation.tsx`, removed card-flash/keydown/debounce/resetScope effects.
- [x] **Wave 5B (−155 LOC):** Collapsed `reads.tsx` cache/observer boilerplate, flattened 3-stage runtime picker projection, removed `kabiro.tsx` localStorage `createChangeEffect` & `chat-primitives.tsx` nonce `createEffect`.
- [x] **Wave 5C-1 (−37 LOC):** Eliminated 3 more `createEffect` loops (`page-tree.tsx`, `mentions.tsx`, `kabiro-window-state.ts` focus `MutationObserver` + `deferEffect`).
- [x] **Wave 5C-2/5D (−1,047 LOC):** Unified 4 chat thread row variants into `ChatThreadRow`, collapsed split-pane/desktop/chat/UI/CSS duplication across 48 files, and eliminated 5 more reactive effects (`createEffect → 4`, `createChangeEffect → 26`).

### [x] Wave 6 — Surgical Theia IDE Debloat (−104 LOC)
- [x] Kept Theia IDE 100 % functional (`112/112` tests green); eliminated the 11-element tuple `createChangeEffect` (`3 → 1` in `developer-ide-workspace.tsx`), collapsed 2–4× redundant DB auth queries to single-pass workspace auth across `developer-ide-runtime`/`source-controller`/`compute-access`, and cleaned `AbortController` lifecycles in `deploy/theia-ide/`.

### [x] Wave 7 — Test & Script Consolidation + Hygiene Lock-In (−5,929 LOC)
- [x] **Wave 7A (−372 LOC):** Trimmed 6 brittle scar rules from `hygiene-ast.ts`/`hygiene.ts`, simplified `connect.ts`, `connector-linux.ts`, `chart.test.ts`, and `kabiro-fixture.ts`, deduplicated RS256 OIDC IdP fixture.
- [x] **Wave 7B-1 (−297 LOC):** Deleted embedded Vite dev server fixture inside Playwright (`ticket-hydration-fixture.ts` + `kabiroFixtureStart`).
- [x] **Wave 7B-2 (−5,260 LOC, 19 files deleted):** Deleted/consolidated 19 redundant & split integration test suites (all 10 consolidated suites verified passing against real PostgreSQL), shrunk `test/fixtures/`, and cleaned `scripts/testing/lanes.ts`.

---

## Locked Root-Demolition Plan (`arch/root-reset` — Blocks 0–6)

Full-codebase audit after Wave 7 identified **~77k–95k LOC (~28%–34% of 277k LOC)** of deep structural bloat across vertical slices. Executed on branch `arch/root-reset` with `mise exec -- bun run check` green after every block.

### Locked Scope Decisions
- **`agents/learning/`**: Delete ETL (`sources.ts`), lease worker (`worker.ts`), 4-CTE analytics (`view-query.ts`), 2nd OpenCode runner + MCP server (`runner.ts`), and Proposals/Settings UI — keep only lean **on-demand repo audit** via the primary OpenCode runner.
- **Enterprise IAM**: Delete `freshWriteMiddleware` (5-min re-auth), 7 SCIM tables, and hot-swappable OpenBao BetterAuth proxy; configure OIDC cleanly via env/Helm; unify 6 authz modules into 1 `platform/access/authz.ts`.
- **Bilingual `app/i18n/`**: Keep DE + EN, flatten to JSON dictionaries + typed action/inbox/error codes (delete 2,665-key TS AST union & English reverse-lookup regexes).
- **Frontend Shell**: Replace hollow routes + 5-pane tiling Desktop OS with real nested TanStack Start routes, loaders, `head()`, and URL search-param drawers for Chat/IDE/Preview.
- **Agent Core (2 modes, 1 SDK)**: Keep in-process Planning/Project Agent (`orchestrator/`) + Wiki/Monitoring on **`@opencode/ai`** (drop 4× `@ai-sdk/*` + 438-LOC `runAiSdkLoop` + forced-JSON streaming hacks); unify Sandbox Agents (Build, Review, Personal Coding, On-Demand Audit) on **1** OpenCode SSE runner (`agent_turn` 4-state).

### Target Data Model Contract (`0001_baseline.sql` Reset)
- **Drop ~11–12 tables**: 7× SCIM (`scimConnectionBinding`, `scimGroup`, `scimGroupMember`, `scimUser`, `scimIdentityTombstone`, `scimProjectionGrant`, `scimSubject`), `ssoProvider` (static env/Helm OIDC), `learningCase`/`learningReview`/`learningProposal`, `attachmentReference`.
- **Replace `inboxReceipt` + 15 raw SQL queries** with 1 write-time `inbox_item` table.
- **Column & JSONB purge**: drop `ownerToken`/`ownerExpiresAt` everywhere, `change.sessionState` + 7 `meta.session*` flags, `commandId`/`version` everywhere except concurrent prose (`ticket` body, `knowledge_page` body), `project.setupReadiness`/`knowledgeState` Lamport queue, `monitoringHook.policyId`/`policySnapshot`, `libraryItem` revisions/`credentialEpoch`/covers, `attachment.uploadToken`/`uploadExpiresAt`, `ticketConversation.contexts[]` transcripts, triple `runtimeAttempt` intents, and redundant composite-FK unique indexes.

### Execution Blocks (`arch/root-reset`)
- [ ] **Block 0 — Quick-Win Amputation & `AGENTS.md` Fixes (~8.5k–11k LOC):** Dead RC11 patch + `repair-framework-export.mjs`, `.dockerignore` 114k-LOC leak, `backup-cronjob.yaml` + `rclone`, `objects.ts` 412 S3 re-hash, `environments/runtime.ts` OpenBao URI check, `git-http.ts` `file://` CGI, dead PTY RPCs (TS `commands.ts` + Go `terminal_command.go`), `library-covers/`, `quality.test.ts`, `local-smoke.ts`, duplicate browser Postgres in `project-setup.ts`, retired-protocol negative tests, and `learning/` ETL/worker/analytics/UI cut (retaining lean on-demand audit).
- [ ] **Block 1 — Schema Reset, DB Client, IAM & Trust-Boundary (~12k–17k LOC):** Reset `0001_baseline.sql`, delete `drizzleTransaction()` WeakMap hack (`db.transaction()` everywhere), drop SCIM + `freshWriteMiddleware` + unify authz, strip internal-mTLS Zod response schemas (`packages/forge`, `substrate-control.ts`, `openbao.ts`), convert `packages/domain` output/internal Zod → TS types, collapse `setup/readiness.ts` & `usage/journal.ts`. Lock ratchets: `0` `drizzleTransaction`, `0` `ownerToken`, `0` mTLS-response-Zod.
- [ ] **Block 2 — Runtime, Go Connector & Theia Core (~12k–16k LOC):** Collapse 5-owner Substrate labyrinth + `substrate-browser.ts` → `substrate-actor.ts` + `substrate-config.ts`; unify 3 wake FSMs → `ensureWorkspaceReady()`; remove cold-boot `npm ci` from `bootstrap-proposal.ts`; remove Go `native-source` subprocess/Unix-socket self-auth, Browser Actor root/UID-1000 split + 2nd WS protocol + Cookie/CORS proxy + dead `browser-renew`, `child_http.go` localhost queue, `search_linux.go` → `git grep`, 3→1 git runner, add `cmd/kabiro-ssh-gateway` & decouple `runtime-artifacts.json` from Dockerfile; simplify Theia (`/writer` into `/runtime`, 4→1 singletons, Ctrl+P single `"files"` call, `ProtocolToMonacoConverter`, drop verification cache); shrink `test/fixtures/substrate.ts` (943→~150 LOC).
- [ ] **Block 3 — Agent Core (2 Modes, 1 SDK `@opencode/ai`) (~13k–17k LOC):** Migrate in-process Orchestrator/Wiki/Monitoring onto `@opencode/ai` (drop `@ai-sdk/*`, `runAiSdkLoop`, `structured-output.ts` + streaming JSON escape parser); unify Sandbox Agents onto 1 OpenCode SSE runner (`agent_turn` 4-state); delete `candidate-review-tools.ts`; flatten `models/` (drop 3-tier governance & mandatory live probes); standardize `studio/` on `/v1/chat/completions` + Orchestrator handoff; flatten `skills/` (drop GitHub tree scraper & log telemetry); trim `change-agent-turns.ts` & triple mocks.
- [ ] **Block 4 — Planning & Integrations Root Collapse (~12k–15k LOC):** 1-TX `POST /api/attachments` (drop `store-context.ts` JSONB chat freezer & DOM crawling); write-time `inbox_item` (drop 15 raw SQLs & 15s `MutationObserver`); simple Forgejo push webhook → 1-pass wiki updater (drop JSONB Lamport clock & 3-way char merge); Technical Design as Markdown (drop PlantUML subprocess & 8-field digest) + 1 normalized server ticket status DTO; standard Markdown + TipTap `BubbleMenu`; flat `mcp/`, `monitoring/`, `voice/`, `repository-mirrors/`, `environments/`, and non-camera `review/` (drop HTML brotli recompression).
- [ ] **Block 5 — Frontend Half-Restart (TanStack Start + Solid 2.0 + `@ui-sdk/solid` + Flat i18n) (~13k–17k LOC):** Real nested routes + loaders + `head()` + `validateSearch`; delete `app/navigation/`, `workspace-tabs.ts`, `DesktopWorkspaceContext`, `app/bootstrap/` URL regexes, all 14 `flush()` hacks, 5 render-null effect components & `onSettled` ratchet evasions; shrink `reads.tsx` (815→~150 LOC) + Solid 2.0 `createOptimistic`; 3→1 `<ChatPanel>`; migrate Tooltip/Resizable/Navigation onto `@ui-sdk/solid`; delete `surfaces.css` & CSS icons; flatten `app/i18n/` to JSON + typed codes. Lock ratchets: `MAX_CREATE_EFFECT = 1`, `MAX_CREATE_CHANGE_EFFECT = 8`, `0` reactive reads in `onSettled`, `0` browser `flush()`.
- [ ] **Block 6 — Tooling, Test Pyramid & Final Merge (~6k–10k LOC):** Slim `hygiene-ast.ts`/`hygiene.ts` onto high-value structural ratchets; simplify `lanes.ts`, `preflight.ts`, `chart.test.ts`, `openbao-bootstrap.ts`; dissolve `test/support/` (move Theia tests into `deploy/theia-ide/`); deduplicate CI workflows; full verification (`bun run check`, `test:controllers`, `test:browser`) + merge into `main`.
