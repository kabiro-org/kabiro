# Kabiro Radical Cleanup Log

Tracking log for eliminating structural bloat, double state machines, Byzantine internal-mTLS re-checks, copy-paste vertical slices, and hand-rolled mini-frameworks across Kabiro.

## Rules (Anti-Shell-Game)

1. **Delete complexity, never relocate it:** No moving deleted tables/state machines into JSONB mirrors, generic pass-through wrappers, or helper indirections. Every completed item logs concrete files removed/simplified and net LOC delta.
2. **Product features preserved 100%:** Remote SSH (`sshgateway` + `sshserver`), Theia Developer IDE, Focus Review Auto-Zoom Camera (`camera.ts` / `recording-stage.tsx`), two-mode agent architecture (in-process Orchestrator + Sandbox Coding/Review Agents), Attachments, Library Cover Selector, and fail-closed SSO (`@better-auth/sso`).
3. **Always green:** Every wave finishes with `mise exec -- bun run check` passing and a clean commit. Tests that only existed to assert deleted internal bloat are updated or deleted cleanly rather than preserving dead production code for them.
4. **Temporary log:** Delete `CLEANUP.md` in the final close-out commit once every wave is `[x]`.

## Baseline (`15c12c67`)

- **Production TS/TSX** (`apps/kabiro/src`, `packages`, `deploy/theia-ide/kabiro-ide-extension/src`): `156,618 LOC` (`582` owned Kabiro modules)
- **Test TS/TSX** (`apps/kabiro/src`, `packages`, `test`, `scripts`): `47,297 LOC`

---

## Wave 1 — Direct Violations, Single-RPC Quick Open & Dead Plumbing

- [x] **W1.1** Remove `5× sleepAbortable(3_000)` mutation retry loop in `apps/kabiro/src/app/desktop/kabiro.tsx` and cap stopped-workspace auto-wake to 1 in `personal-coding-panel.tsx`.
- [x] **W1.2** Replace 400-POST browser directory crawler (`MAX_WALK_DIRS = 400`) in Theia Quick Open with a single Go connector `files` RPC (`services/runtime-connector/workspacefiles`, `apps/kabiro/src/coding/workspace`, `deploy/theia-ide/kabiro-ide-extension`).
- [x] **W1.3** Eliminate duplicate DB query + `timingSafeEqual` in `apps/kabiro/src/integrations/monitoring/controller.ts` (`receive` / `receiveOtel` reuse `AuthenticatedHookPreview` from boundary `authenticate`).
- [x] **W1.4** Delete write-only `revisionIds[]` JSONB history array in `apps/kabiro/src/planning/knowledge/{publication,repository-source}.ts`.
- [x] **W1.5** Eliminate `JSON.stringify` in reactive memos in `apps/kabiro/src/app/realtime/reads.tsx` (`sameScope` + `readSourceKey`).
- [x] **W1.6** Remove trigger-era `SET LOCAL session_replication_role = replica` from `test/fixtures/change-agent-turns.ts`.

---

## Wave 2 — Kill Double State Machines & Internal mTLS Re-Auth (Agents + Runtime)

- [ ] **W2.1** **Build Agent Single State Machine:** Collapse `change.sessionState` + JSONB mirrors into `agent_turn` (`pending → running → completed|failed|stopped`) + `change.activeTurnId`; remove Byzantine internal-mTLS re-checks (`assertOpenCodeSessionMatches`, 30s `ensureOpenCodeMessageBoundary` polling, post-admission `assertCommitAuthority` re-queries, `turn-store.ts` in-memory `claimedPending` + per-tool `validateExecution`, background `session-archive.ts` sweeper).
- [ ] **W2.2** **Browser & Candidate Review Simplification:** Replace per-click 25s browser leases + 2-tx DB re-auth with single mTLS/turn-token auth + binary WebM stream; dissolve `scenarios[]` 64-entry JSONB state machine and redundant Forgejo search cache where sandbox checkout suffices.
- [ ] **W2.3** **Substrate Single Flat Runtime:** Dissolve 4-layer factory cathedral (`createRuntimeController` → `ProjectOwners` → `createSubstrateOwner` → `createSubstrateExecution`); delete `meta.bindingIntent` dual JSONB mirror (keep single `provision_intent`); remove duplicate `substrateWorkspaceGrantIn` & `authorizeConnector` Postgres re-queries (trust `hub.allow()` + boundary auth).
- [ ] **W2.4** **Delivery & Change Reconciler:** Unify 3× duplicated lateral-join JSONB queries (`loadDeliveryState`, `getDeliveryView`, `changeViewQuery`); remove `retryTimers` map, `authorizeIntegration` `meta->'bindingIntent'` re-auth, and pass-through `*Service` wrappers.

---

## Wave 3 — Dissolve Copy-Paste Vertical Slices & Fake In-Process Frameworks

- [ ] **W3.1** **Direct Zod Orchestrator Tools (Kill Fake In-Process MCP):** Dissolve `apps/kabiro/src/integrations/mcp/kabiro.ts` (`close: async () => {}`) and 3× schema roundtrip (`z.toJSONSchema` → `z.fromJSONSchema` → `z.toJSONSchema`); define Orchestrator tools directly on domain services; unify 4× project search implementations.
- [ ] **W3.2** **Orchestrator Pipeline Collapse:** Condense 7-file orchestrator pipeline (`adapter`, `controller`, `turn-admission`, `epic-confirmation`, `turn-publication`, `turn-execution`, `response-stream`, `structured-output`) down to direct in-process streaming without manual JSON-escape partial parsing/diffing.
- [ ] **W3.3** **Unified `<ScopedLibraryShell>`:** Merge copy-pasted Skills Library (`agents/skills/library*`) and MCP Library (`integrations/mcp/library*`) into one generic library shell + shared backend helper; delete pass-through `createSkillService`/`createMCPService`.
- [ ] **W3.4** **Agents Studio & Monitoring Cleanup:** Merge duplicated Eval UI (`studio-activity-view.tsx` vs `agent-studio-evals-pane.tsx`), flatten 37-prop `AgentStudioDetailProps`, reuse `agents/models` & `#forge/repository` in `agent-workspace-exec.ts`/`repo-sync.ts`, remove `DELETE ... OFFSET 500` APM work from OTLP POST handler.

---

## Wave 4 — Platform, Setup, DB & ServerFn Plumbing

- [ ] **W4.1** **Kill `setup_readiness` 7-Task JSONB Queue:** Dissolve `apps/kabiro/src/platform/setup/readiness.ts` CAS job queue and raw `setup_readiness->'configuration'->>'state'` SQL fragments across callers (preserving guarded `/tmp`-cached prep & opt-in work-image Dockerfile for heterogeneous repos).
- [ ] **W4.2** **ServerFn Builders & Server Wiring:** Replace repetitive ServerFn stubs with thin `readFn`/`writeFn` builders; collapse `wiring-runtime.ts` + `wiring-services.ts` mutable `*Ref` wiring and pass-through `*Service` wrappers; remove `createStartupDispatchGate` self-HTTP loop & 32-entry LRU for 1 origin.
- [ ] **W4.3** **DB & Auth Simplification:** Simplify `packages/db` custom migration runner & `library-item.ts` `NIL_UUID` mini-ORM; shrink `invalidation-hub.ts` extra-SELECT `pg_notify` layer; remove duplicate `@better-auth/oauth-provider` init, dead `mcpConsent()`, `AsyncLocalStorage` `deferSessionAccessCheck`, and internal Forgejo secret SHA-256 re-hashing.

---

## Wave 5 — True Solid 2.0 Desktop, Planning & Editor Radical Cleanup

- [ ] **W5.1** **Desktop State Store & Kill Client Command Journal:** Use `createStore` directly in `kabiro-workspace-state.ts` (delete 20+ manual signal/setter wrappers with `untrack()`), break up God Context, delete ~450-LOC client command journal (`createAgentCommandIds` / `acknowledgeCommand` / `runIdempotent`), remove two-way router↔tab URL sync duplication.
- [ ] **W5.2** **Unify 3 Chat Composers & Use `@ui-sdk/solid`:** Merge `OrchestratorComposerBody`, `PersonalCodingComposerBody`, and `HomeBrainDump` into one controlled composer; collapse 3 prompt queues & 4 ticket/thread scorers; replace hand-rolled `SmartTooltipHost`, `TiledDesktopSplit`, and popover positioning with `@ui-sdk/solid`.
- [ ] **W5.3** **Planning, Wiki & Editor:** Collapse 3× custom Markdown block implementations (`SpecBlock`/`Callout`/`Toggle`) and 4 `Marked` instances; delete custom char-by-char 3-way diff (`diffChars`) and unify 3 draft engines; remove English-error→i18n reverse string maps; unify 5× Ticket DTO types & 6 client ticket-status state machines; kill `forge-source.ts` `WeakMap` side-channel & `configDigest` webhook digest.
- [ ] **W5.4** **Review & IDE Polish (100% Feature-Preserving):** Simplify `preview-bridge.ts` (stop `.toString()` function serialization) and `review/media.ts` while keeping Focus Review Auto-Zoom Camera (`camera.ts` / `recording-stage.tsx`) 100% intact; remove legacy per-user-pod `/editor/:userID/1/` epoch routing & synthetic `developer-ide-controller.ts`.

---

## Wave 6 — Kill Test/Script Hacks & Close Out

- [ ] **W6.1** **Kill `file://` Git-CGI Production Backdoor:** Remove `serveFileGitCgi` / `file://` branches from `apps/kabiro/src/coding/runtime/{git-http,controller-views,substrate-workspaces}.ts` and migrate or trim affected test harnesses.
- [ ] **W6.2** **Condense Hygiene, Fixtures & Scripts:** Move Biome-expressible lint rules from `scripts/testing/{hygiene,hygiene-ast,architecture}.ts` into `biome.json` + lean guard script; delete `PgDialect`/OID fake-DB test hacks and TS-compiler grep tests; unify duplicate subprocess helpers & local-K8s workflows.
- [ ] **W6.3** **Final Audit & Delete `CLEANUP.md`:** Run full `mise exec -- bun run check` + `bash scripts/kubernetes/lint-chart.sh`, record final net LOC delta in commit message, and delete `CLEANUP.md`.

---

## Completed Wave Log

- **Wave 1 (`W1.1`–`W1.6`):** Removed 5× `sleepAbortable(3_000)` mutation retry loop in `kabiro.tsx` + double auto-wake in `personal-coding-panel.tsx`; replaced 400-POST Theia Quick Open directory walker with single Go connector `files` RPC; removed duplicate DB query + `timingSafeEqual` in `integrations/monitoring/controller.ts`; deleted write-only `revisionIds[]` JSONB array in `planning/knowledge`; replaced `JSON.stringify` reactive memos in `app/realtime/reads.tsx`; removed trigger-era `SET LOCAL session_replication_role = replica` from `test/fixtures/change-agent-turns.ts`. Prod TS/TSX: `156,618 → 156,610 LOC` (`-8`, plus Go `files` RPC replacing 400 browser POSTs). Verified with full `mise exec -- bun run check` (PASS). Commit `1c9ad806`.
- **Wave 2A+2B (`W2.1`–`W2.4` internal-mTLS & sweeper cuts):** Deleted `assertOpenCodeSessionMatches` and 30s `ensureOpenCodeMessageBoundary` polling loop; replaced `session-archive.ts` DB-scanning `savePending()` background sweeper + `recoverRuntimeWork` with direct single-turn `snapshotTurn()`; deleted post-admission `assertCommitAuthority` 4-table re-check and `createAgentCommitTransport` wrapper; removed `claimedPending` in-memory Set (`claimPending`/`releasePending`) from `turn-store.ts`; deleted redundant per-call `authorizeBrowserLease` DB transaction; deleted `authorizeConnector` Postgres + 4-layer Substrate hydration from connector WS upgrades (trusting `runtimeHub.authorize`); deleted 4-query Byzantine `authorizeIntegration` re-check in `coding/delivery/integration.ts`. Prod TS/TSX: `156,610 → 156,326 LOC` (`-284`). Verified with `format`, `typecheck`, `lint` (`knip --production`, architecture, hygiene), `test:unit` (82/82 PASS). Commit `7afefd57`.
- **Wave 3A+5A (`W3.1` direct Zod tools + `W5.1` kill Client Command Journal + dead domain helper):** Replaced fake async `connectKabiroMCP` (`close: async () => {}`) with synchronous `createKabiroTools` preserving native `zodSchema` on `MCPSourceTool` (eliminating `z.toJSONSchema` → `z.fromJSONSchema` roundtrips in `orchestrator/adapter.ts`); deleted dead `verificationReviewReasons` + orphaned `verificationReceipt` fixture; deleted entire client-side 50-item command journal (`createAgentCommandIds`, `acknowledgeCommand`, `acknowledgeConversation`, `runIdempotent`, `pendingInterviewAnswers`, `pendingCodingReasonings`, `restoredMessageScope`, `initialAnswer`, and 2 orphaned i18n keys in EN/DE). Prod TS/TSX: `156,326 → 156,063 LOC` (`-263`, cumulative `-555`). Verified with `format`, `typecheck`, `lint` (`knip --production`, architecture, hygiene), `test:unit` (82/82 PASS). Commit `cf6997da`.
- **Wave 4C (`W3.3` + `W4.2` + `W4.3` auth/server/service cleanup):** Deleted dead `mcpConsent()` in `packages/auth/src/oidc-mcp.ts`; replaced 32-entry `parsedOriginCache` LRU in `platform/server/http.ts` with single last-origin cache; dissolved pass-through `createMCPService` and `createMonitoringService` wrappers (removing double Zod parsing on every MCP/Monitoring ServerFn); unified cloned `capabilitiesIn`/`skillCapabilitiesIn` into shared `libraryCapabilitiesIn` in `platform/access/authority.ts`. Prod TS/TSX: `156,063 → 155,972 LOC` (`-91`, cumulative `-646`). Verified with `format`, `typecheck`, `lint` (`knip --production`, architecture, hygiene), `test:unit` (82/82 PASS). Commit `17defc10`.
- **Wave 2C (`W2.3` kill `meta.bindingIntent` dual-JSONB mirror):** Deleted `meta.bindingIntent` and `retainedIntent` from `coding/runtime/substrate.ts` and `RuntimeAttemptMeta` in `packages/db/src/schema/runtime.ts`; migrated all 7 production readers (`delivery/integration.ts`, `workspace/submission.ts`, `platform/access/workspace.ts`, `agents/agent/candidate-agent.ts`, `agents/agent/browser-controller-session.ts`, `coding/runtime/substrate-browser.ts`, `integrations/mcp/external-workspaces.ts`) to single source of truth (`provision_intent->'configuration'` + deterministic `substrateActorSelector`); removed redundant `substrateRepositoryCloneURL` re-verification in `workspace/submission.ts:authorize`. Verified with `format`, `typecheck`, `lint`, `test:unit` (82/82 PASS). Commit `fb8ff14a`.
- **Wave 5C (`W5.3` + `W4.2` WeakMap side-channel & double-Zod-parse removal):** Deleted `observedBranches` `WeakMap` side-channel (`recordObservedBranch`/`consumeObservedBranch`) from `planning/knowledge/forge-source.ts`, `controller.ts`, and `source-updates.ts`; removed redundant double Zod parsing (`parseReviewCommand`, `knowledgeEditInput.parse`) from `coding/review/controller.ts` and `planning/knowledge/controller.ts`. Verified with full `mise exec -- bun run check` (PASS). Commit `bc2af757`.
- **Wave B (`W4.1` Wiki↔`setup_readiness` dual-write removal + `W3.4` repo-sync cleanup):** Deleted `settleWikiSetupReadiness` and `observeWikiRetry` JSONB CAS dual-write plumbing across `planning/knowledge/{repository-source,publication,controller}.ts`, `platform/setup/readiness.ts`, and `wiring-services.ts` (`readiness.status()` now reads `knowledge_state.generation` directly as single source of truth); replaced hand-rolled regex URL parser in `agents/studio/repo-sync.ts` with `forgeRepositoryFromURL`. Prod TS/TSX: `155,926 → 155,834 LOC` (`-92`, cumulative `-784`). Verified with `format`, `typecheck`, `lint`, `test:unit` (82/82 PASS). Commit `64625bd0`.
- **Reviewer #1 Polish (`aade20f2`):** Fixed `readiness.ts` wiki `operationID` + retry reset + terminal-only lifecycle invalidation; made `defineZodMcpTool.inputSchema` lazy (eliminating per-turn `z.toJSONSchema()` work for in-process tools); stripped dead `authorizedExpiresAt` parameter across `browser-controller.ts` & `browser-endpoint.ts`, inline `commitTransport` pass-through in `candidate-agent.ts`, duplicate `skillLibrarySaveInput.parse`, rename aliases `skillCapabilitiesIn`/`capabilitiesIn`, and dead `bindingIntent`/`setup_readiness` test fixtures.
- **Mega-Wave 1A (`W2.4` + `W4.2`):** Deleted `createStartupDispatchGate` self-HTTP polling gate (`platform/server/lifecycle.ts`, `server.ts`, `server.test.ts`); deleted `retryTimers`/`retryAttempts` in-memory backoff map from `coding/change/controller.ts` (reconciled cleanly by lane scheduler); dissolved pass-through `createSkillService` wrapper (`agents/skills/controller.ts`, `wiring-runtime.ts`, `server-functions/agents.ts`, eliminating duplicate `requireProject` auth check on `invocations`). Verified with `format`, `typecheck`, `lint`, `test:unit` (82/82 PASS). Commit `6036500b`.
- **Mega-Wave 1B (`W4.2` + `W4.3` pass-through services & DB library-item cleanup):** Deleted `apps/kabiro/src/platform/setup/service.ts` (`createSetupService`, moving `retryTask` onto `readiness.ts`); dissolved pass-through `createWorkspaceService` (`coding/workspace/api.ts`) and dropped dead `getEditor`/`ensureEditor` surface; collapsed duplicated `listVisibleSkillsIn`/`listVisibleMCPServersIn` in `packages/db/src/library-item.ts` into one `listVisibleLibraryItemsIn` helper. Verified with `format`, `typecheck`, `lint`, `test:unit` (82/82 PASS). Commit `3898eab6`.
- **Mega-Wave 2A (`W5.4` + `W3.3` + `W2.3`):** Deleted `apps/kabiro/src/coding/workspace/developer-ide-controller.ts` (folded `resolveDeveloperIDEConnection` into `developer-ide-edge.ts`, dropping synthetic `"shared-developer-ide"` `DeveloperIDEView` & unused `ensure()`); simplified `createMCPNavigation` in `integrations/mcp/library-state.ts`; eliminated redundant Zod re-parsing of our own Postgres read projections (`runtimeAttemptSchema.parse` / `changesResponseSchema.parse` / `appPreviewsSchema.parse`) on every lifecycle poll in `coding/runtime/controller.ts`. Owned modules: `582 → 580`. Verified with `format`, `typecheck`, `lint`, `test:unit` (82/82 PASS). Commit `19cda8a4`.
- **Mega-Wave 2B (`W4.2` pass-through service dissolution):** Dissolved 3 more pass-through `*Service` wrappers (`createDeliveryService`, `createReviewService`, `createKnowledgeService`), wiring `deliveryController`, `visualReview`, and `knowledgeController` directly onto `server-functions/context.ts` and `wiring-services.ts`. Verified with `format`, `typecheck`, `lint`, `test:unit` (82/82 PASS).
