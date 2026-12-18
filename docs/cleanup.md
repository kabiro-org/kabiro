# Kabiro Radical Cleanup Log — Block A + Block B

Baseline at `4a99fce5`: **155,533 prod TS/TSX LOC** (`580` owned Kabiro modules).
Original pre-cleanup baseline (`15c12c67`): **156,618 prod TS/TSX LOC** (`582` owned Kabiro modules).

## Rules
1. Delete genuine bloat, duplication, and double state machines — never relocate complexity into wrappers or JSONB mirrors.
2. Preserve 100% of core features: Remote SSH, Theia IDE, Focus Review Auto-Zoom Camera (`camera.ts`, `recording-stage.tsx`, `candidate_review.scenarios[]`), 2-mode Agents, Attachments, Library Cover Picker, fail-closed SSO, literal `createServerFn` calls.
3. Run Clean-Context Reviewer Agents after Block A and after Block B, tighten `scripts/testing/hygiene.ts` ratchets, and delete `docs/cleanup.md` upon final PASS.

## Block A — Duplicated UI, Solid 2.0 Primitives & Studio/SQL Consolidation
- [ ] **A1.1** Replace `SmartTooltipHost` (`app/ui/tooltip.tsx` + `app/ui/client.ts` placement/timing math) with `@ui-sdk/solid/tooltip`.
- [ ] **A1.2** Replace `TiledDesktopSplit` manual pointer/keyboard resize (`window-header.tsx`) with `@ui-sdk/solid/resizable`.
- [ ] **A1.3** Consolidate `HomeBrainDump` (`project-board.tsx`) onto `UnifiedChatComposer` (`chat-primitives.tsx`).
- [ ] **A2.1** Extract `<ScopedLibraryShell>` into `app/ui/library-chrome.tsx` and collapse Skills Library (`agents/skills/library.tsx`) & MCP Library (`integrations/mcp/library.tsx`) duplication.
- [ ] **A3.1** Unify duplicated Agents Studio Eval UI (`studio-activity-view.tsx` vs `agent-studio-evals-pane.tsx`) and flatten 37-prop `AgentStudioDetailProps`.
- [ ] **A3.2** Unify Delivery/Change shared lateral-join SQL fragments (`coding/delivery/state.ts` & `coding/change/controller.ts`) and shared project search snippet helpers.
- [ ] **Review #4** Clean-Context Reviewer Agent audit of Block A.

## Block B — Radical Backend State Machines & Production Cleanliness
- [ ] **B1.1** Eliminate `change.sessionState` double state machine (`packages/db/src/schema/delivery.ts` + regenerate Greenfield V2 baseline + rewrite all `agents/agent/` & `coding/delivery/` & `coding/runtime/` queries to single `agent_turn` truth).
- [ ] **B2.1** Dissolve `project.setup_readiness` 7-task JSONB CAS queue (`platform/setup/readiness.ts` + 6 raw SQL callers) into flat column + live derivation.
- [ ] **B2.2** Flatten `coding/runtime/` `ProjectOwners` / `selectRuntimeOwner` indirection & remove `file://` Git-CGI production backdoor from `coding/runtime/{git-http,controller-views,substrate-workspaces}.ts` (test helper moved strictly to `test/fixtures/`).
- [ ] **Review #5** Clean-Context Reviewer Agent final audit + lock permanent hygiene ratchets + delete `docs/cleanup.md` + full `mise exec -- bun run check && bash scripts/kubernetes/lint-chart.sh`.

## Completed Log
- **Wave B2.2 (`file://` Git-CGI backdoor killed):** Deleted `serveFileGitCgi`, `prepareRuntimeRepository`, `readRepositoryFileAtRevision`, `removeRuntimeRepository`, `runtimeSourcePath`, `runGit`, `prepareQueue`, `prepareNativeBeforeCreate`, and all `file://` branches from production `coding/runtime/{git-http,controller-views,substrate-workspaces,substrate-isolated,substrate}.ts` and `platform/server/internal-protocol.ts`; moved local-git test reader strictly to `test/fixtures/file-git.ts`. Prod TS/TSX: `155,533 → 155,335 LOC` (`-198` prod LOC!). Verified with `format`, `typecheck`, `lint`, `test:unit` (82/82 PASS). Commit `d75ab3fd`.
- **Wave B2.1 + A2.1 (`readiness.ts` condensed + `<LibraryBrowserShell>` + keyed `<For>` + dead `sessionStopTurnId`):** Condensed `platform/setup/readiness.ts` (`436 → 367 LOC`); extracted `<LibraryBrowserShell>` into `app/ui/library-chrome.tsx` unifying Skills & MCP library gallery/scope/detail shells and fixing unkeyed `<For>` in `agents/skills/library.tsx`; deleted dead `sessionStopTurnId` JSONB key in `conversation-contexts.ts`. Verified with `format`, `typecheck`, `lint`, `test:unit` (82/82 PASS).
