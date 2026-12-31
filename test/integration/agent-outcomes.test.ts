import { describe, expect, test } from "bun:test";
import { canonicalRequirementContent } from "#domain/requirement";
import { ForgeHttpError } from "#forge/forge";
import { activeRuns } from "../../apps/kabiro/src/agents/active-runs";
import { createAgentController } from "../../apps/kabiro/src/agents/agent/controller";
import { createGitHandover } from "../../apps/kabiro/src/agents/agent/git-handover";
import {
  createAttemptOpenCodeClient,
  createOpenCodeClient,
  createOpenCodeSessions,
} from "../../apps/kabiro/src/agents/agent/opencode-adapter";
import { prepareBuildRun } from "../../apps/kabiro/src/agents/agent/prepare-run";
import { createSessionArchives } from "../../apps/kabiro/src/agents/agent/session-archive";
import { createChangeAgentStop } from "../../apps/kabiro/src/agents/agent/stop";
import { readTicketWorkspace } from "../../apps/kabiro/src/agents/agent/view";
import { createModelsController } from "../../apps/kabiro/src/agents/models/api";
import { createDeliveryController } from "../../apps/kabiro/src/coding/delivery/controller";
import { RuntimeParentOperationError } from "../../apps/kabiro/src/coding/runtime/hub";
import type { createPersonalGit } from "../../apps/kabiro/src/coding/workspace/personal-git";
import { shipWorkspaceToReview } from "../../apps/kabiro/src/coding/workspace/ship-to-review";
import { createWorkspaceSubmission } from "../../apps/kabiro/src/coding/workspace/submission";
import { createRuntimeAccess } from "../../apps/kabiro/src/platform/access/runtime";
import { workspaceWriteAuthorityIn } from "../../apps/kabiro/src/platform/access/workspace";
import { fixture } from "../fixtures/change-agent-turns";
import { mockForge, seedUser, sha, uid, withOwnedResource } from "../fixtures/integration-helpers";
import { eventually } from "../fixtures/kabiro-process";

describe("Agent outcomes, stop fencing & transcript archives", () => {
  test.each(["database", "push", "subsequent-commit"] as const)(
    "workspace shipment reconciles %s with durable Tickets",
    (failure) =>
      withOwnedResource(fixture, async (owned) => {
        let branch = "main",
          head = sha("a"),
          dirty = true,
          failPush = failure === "push";
        const pushes: string[] = [];
        const git = {
          read: async () => ({
            branch,
            head,
            files: dirty ? [{ path: "app.ts", status: " M" }] : [],
            commits: [{ sha: head }, { sha: sha("a") }, { sha: sha("0") }],
          }),
          mutate: async (
            _ws: string,
            _user: string,
            action: string,
            input: Record<string, unknown>,
          ) => {
            if (action === "branch-create") branch = String(input["targetBranch"]);
            if (action === "commit") {
              head = sha("b");
              dirty = false;
            }
            if (action === "push") {
              pushes.push(branch);
              if (failPush) {
                failPush = false;
                throw new Error("Push acknowledgement lost");
              }
            }
            return { head, branch, files: [] };
          },
        } as unknown as ReturnType<typeof createPersonalGit>;
        const params = {
          userID: owned.userID,
          workspaceID: owned.attemptID,
          projectID: owned.projectID,
        };
        if (failure !== "subsequent-commit") {
          await expect(
            shipWorkspaceToReview(owned.database, git, {
              ...params,
              userID: failure === "database" ? uid() : owned.userID,
            }),
          ).rejects.toThrow();
          expect(pushes).toHaveLength(failure === "database" ? 0 : 1);
        }
        const shipped = await shipWorkspaceToReview(owned.database, git, params);
        const [saved] = await owned.database
          .client`SELECT base_sha, head_sha FROM kabiro.ticket WHERE id=${shipped.ticketId}`;
        expect(saved).toMatchObject({ base_sha: sha("a"), head_sha: sha("b") });
        if (failure === "subsequent-commit") {
          head = sha("c");
          const next = await shipWorkspaceToReview(owned.database, git, params);
          expect(next.ticketId).not.toBe(shipped.ticketId);
          const [newSaved] = await owned.database
            .client`SELECT base_sha, head_sha FROM kabiro.ticket WHERE id=${next.ticketId}`;
          expect(newSaved).toMatchObject({ base_sha: sha("b"), head_sha: sha("c") });
          expect(next.branch).not.toBe(shipped.branch);
        } else {
          const replay = await shipWorkspaceToReview(owned.database, git, params);
          expect(replay.ticketId).toBe(shipped.ticketId);
          expect(new Set(pushes).size).toBe(1);
        }
      }),
    30_000,
  );
  test.each(["head", "cancel", "admission"] as const)(
    "a confirmed Git push preserves Ticket authority changed by %s",
    (mutation) =>
      withOwnedResource(fixture, async (owned) => {
        const sql = owned.database.client;
        const prepared = await prepareBuildRun(
          owned.database,
          owned.changeID,
          owned.userID,
          { kind: "change-start" },
          {
            model: (tx, ctx) =>
              createModelsController(owned.database).resolveRole("build", tx, ctx),
          },
        );
        expect(activeRuns.start(prepared.run)).toBe(true);
        const operate = owned.hub.parentOperation.bind(owned.hub);
        owned.hub.parentOperation = async (id, operation) => {
          const result = await operate(id, operation);
          if (operation.action === "git-push") {
            if (mutation === "head")
              await sql`UPDATE kabiro.ticket SET head_sha=${sha("e")} WHERE id=${owned.changeID}`;
            if (mutation === "cancel")
              await sql`UPDATE kabiro.ticket SET state='cancelled' WHERE id=${owned.changeID}`;
            if (mutation === "admission")
              await sql`UPDATE kabiro.ticket SET coding_admission=NULL WHERE id=${owned.changeID}`;
          }
          return result;
        };
        let committed = 0;
        const handover = createGitHandover(
          owned.database,
          owned.hub,
          { startPersisted: async () => null },
          {
            signal: new AbortController().signal,
            authorized: () => true,
            committed: () => {
              committed++;
            },
          },
        );
        try {
          await expect(handover.commitRun(prepared.run, owned.attemptID)).rejects.toThrow(
            "commit was pushed",
          );
          const [saved] = await sql`SELECT head_sha FROM kabiro.ticket WHERE id=${owned.changeID}`;
          expect(saved?.["head_sha"]).toBe(mutation === "head" ? sha("e") : null);
          expect(committed).toBe(0);
          expect(owned.commitCalls).toEqual(["git-prepare-commit", "git-push"]);
        } finally {
          activeRuns.finish(prepared.run.id);
        }
      }),
    30_000,
  );

  test.each([false, true])(
    "Ticket workspace runtime lookup is opt-in (%s)",
    (includeRuntimeState) =>
      withOwnedResource(fixture, async (owned) => {
        let calls = 0;
        const row = await readTicketWorkspace(
          owned.database,
          owned.changeID,
          {
            startPersisted: async () => null,
            get: async () => {
              calls++;
              return null;
            },
          },
          { includeRuntimeState },
        );
        expect(row?.codingAdmission).toBeNull();
        expect(calls).toBe(includeRuntimeState ? 1 : 0);
      }),
    30_000,
  );
  test.each(["agent", "delivery"] as const)(
    "%s recovery never re-admits the Ticket creator after pre-Workspace interruption",
    (kind) =>
      withOwnedResource(fixture, async (owned) => {
        const sql = owned.database.client;
        const creator = await seedUser(sql, { name: "Creator A" });
        await sql`DELETE FROM kabiro.workspace WHERE id=${owned.attemptID}`;
        await sql`UPDATE kabiro.ticket SET created_by=${creator}, head_sha=NULL WHERE id=${owned.changeID}`;
        const controller = owned.controller();
        const admitted = await owned.database.db.transaction((tx) =>
          controller.admitStartIn(tx, owned.changeID, owned.userID),
        );
        expect(admitted).toBeDefined();
        expect(
          (
            await sql`SELECT coding_admission->>'userId' AS owner FROM kabiro.ticket WHERE id=${owned.changeID}`
          )[0]?.["owner"],
        ).toBe(owned.userID);
        activeRuns.clearProject(owned.projectID);
        let starts = 0;
        const delivery = createDeliveryController(
          owned.database,
          {
            startVerification: async () => null,
            retireTicketWorkspace: async () => {},
            stop: async () => null,
          },
          {
            prompt: async () => {},
            start: async () => {
              starts++;
            },
          },
          async () => {},
          {
            owner: "owned",
            client: mockForge({
              getBranch: async () => ({ name: "owned", headSha: sha("a") }),
              ensureBranch: async () => {},
            }),
          },
        );
        try {
          if (kind === "agent") await controller.recover();
          else await delivery.reconcile(owned.changeID);
          const [row] =
            await sql`SELECT coding_admission, coding_stopped_at, delivery_error FROM kabiro.ticket WHERE id=${owned.changeID}`;
          expect(row?.["coding_admission"]).toBeNull();
          expect(row?.["coding_stopped_at"]).not.toBeNull();
          expect(row?.["delivery_error"]).toContain("Start it again");
          expect([starts, owned.requests()]).toEqual([0, 0]);
        } finally {
          await delivery.close();
          await controller.shutdown();
        }
      }),
    30_000,
  );

  test.each([503, 422])(
    "branch activation HTTP %s releases its commissioned Coding admission",
    (status) =>
      withOwnedResource(fixture, async (owned) => {
        const sql = owned.database.client;
        await sql`DELETE FROM kabiro.workspace WHERE id=${owned.attemptID}`;
        await sql`UPDATE kabiro.ticket SET branch_name=NULL, base_sha=NULL WHERE id=${owned.changeID}`;
        const agent = owned.controller();
        let branchAttempts = 0;
        let starts = 0;
        const delivery = createDeliveryController(
          owned.database,
          {
            startVerification: async () => null,
            retireTicketWorkspace: async () => {},
            stop: async () => null,
          },
          {
            prompt: async () => {},
            start: async () => {
              starts++;
              const prepared = await prepareBuildRun(
                owned.database,
                owned.changeID,
                owned.userID,
                { kind: "change-start" },
                {
                  model: (tx, ctx) =>
                    createModelsController(owned.database).resolveRole("build", tx, ctx),
                },
              );
              expect(prepared.run.id).toBeDefined();
            },
          },
          async () => {},
          {
            owner: "owned",
            client: mockForge({
              getBranch: async () => null,
              ensureBranch: async () => {
                if (++branchAttempts === 1) throw new ForgeHttpError(status);
              },
            }),
          },
        );
        try {
          await delivery.start(owned.changeID, owned.userID, {
            admitBuild: (tx, id) => agent.admitStartIn(tx, id, owned.userID),
          });
          expect(
            (await sql`SELECT coding_admission FROM kabiro.ticket WHERE id=${owned.changeID}`)[0]?.[
              "coding_admission"
            ],
          ).toBeNull();
          expect(activeRuns.byTicket(owned.changeID)).toBeUndefined();
          if (status === 503) {
            await delivery.reconcile(owned.changeID);
            expect(starts).toBe(0);
          } else {
            expect((await delivery.getLifecycle(owned.changeID))?.deliveryState).toBe("failed");
          }
        } finally {
          await delivery.close();
        }
      }),
    30_000,
  );

  test.each([false, true])(
    "commission rollback CAS protects a successor admission (%s)",
    (successor) =>
      withOwnedResource(fixture, async (owned) => {
        const controller = owned.controller();
        const admitted = await owned.database.db.transaction((tx) =>
          controller.admitStartIn(tx, owned.changeID, owned.userID),
        );
        const sql = owned.database.client;
        const successorID = uid();
        if (successor)
          await sql`UPDATE kabiro.ticket SET coding_admission=jsonb_set(coding_admission, '{id}', to_jsonb(${successorID}::text)) WHERE id=${owned.changeID}`;
        await admitted.rollback();
        const [row] =
          await sql`SELECT coding_admission->>'id' AS id FROM kabiro.ticket WHERE id=${owned.changeID}`;
        expect(row?.["id"]).toBe(successor ? successorID : null);
        expect(activeRuns.byTicket(owned.changeID)).toBeUndefined();
      }),
    30_000,
  );

  test.each(["build", "review"] as const)(
    "restart releases %s admission without a Workspace",
    (state) =>
      withOwnedResource(fixture, async (owned) => {
        const prepared = await prepareBuildRun(
          owned.database,
          owned.changeID,
          owned.userID,
          { kind: "change-start" },
          {
            model: (tx, ctx) =>
              createModelsController(owned.database).resolveRole("build", tx, ctx),
          },
        );
        const sql = owned.database.client;
        await sql`DELETE FROM kabiro.workspace WHERE id=${owned.attemptID}`;
        await sql`UPDATE kabiro.ticket SET coding_admission=jsonb_set(coding_admission, '{kind}', to_jsonb(${state}::text)) WHERE id=${owned.changeID}`;
        await owned.controller().recover();
        expect(
          (await sql`SELECT coding_admission FROM kabiro.ticket WHERE id=${owned.changeID}`)[0]?.[
            "coding_admission"
          ],
        ).toBeNull();
        expect(
          (await sql`SELECT delivery_error FROM kabiro.ticket WHERE id=${owned.changeID}`)[0]?.[
            "delivery_error"
          ] !== null,
        ).toBe(true);
        expect(activeRuns.get(prepared.run.id)).toBeUndefined();
        if (state === "build")
          await prepareBuildRun(
            owned.database,
            owned.changeID,
            owned.userID,
            { kind: "change-start" },
            {
              model: (tx, ctx) =>
                createModelsController(owned.database).resolveRole("build", tx, ctx),
            },
          );
      }),
    30_000,
  );

  test(
    "recovered observation persists unexpected submission failure before releasing admission",
    () =>
      withOwnedResource(fixture, async (owned) => {
        const first = owned.controller();
        await first.prompt(owned.changeID, "Recover failure", owned.userID, uid());
        await owned.requested;
        owned.acceptResponse();
        owned.release();
        await first.shutdown();
        owned.hub.parentOperation = async () => {
          throw new Error("Injected submission failure");
        };
        owned.finish();
        const recovered = owned.controller();
        await recovered.recover();
        await eventually(
          () => recovered.get(owned.changeID),
          (view) => view.state === "failed",
          "Recovered failure was not persisted",
        );
        expect(
          (
            await owned.database
              .client`SELECT coding_admission FROM kabiro.ticket WHERE id=${owned.changeID}`
          )[0]?.["coding_admission"],
        ).toBeNull();
      }),
    30_000,
  );

  test(
    "delivery recovery releases a pre-workspace admission even before agent recovery",
    () =>
      withOwnedResource(fixture, async (owned) => {
        const prepare = () =>
          prepareBuildRun(
            owned.database,
            owned.changeID,
            owned.userID,
            { kind: "change-start" },
            {
              model: (tx, ctx) =>
                createModelsController(owned.database).resolveRole("build", tx, ctx),
            },
          );
        await prepare();
        await owned.database.client`DELETE FROM kabiro.workspace WHERE id=${owned.attemptID}`;
        let replacementID: string | undefined;
        const delivery = createDeliveryController(
          owned.database,
          {
            startVerification: async () => null,
            retireTicketWorkspace: async () => {},
            stop: async () => null,
          },
          {
            prompt: async () => {},
            start: async () => {
              replacementID = (await prepare()).run.id;
            },
          },
          async () => {},
          { owner: "owned", client: mockForge({ getBranch: async () => ({ headSha: sha("a") }) }) },
        );
        try {
          expect(await delivery.sweep()).toBe(true);
          await eventually(
            async () =>
              (
                await owned.database
                  .client`SELECT coding_stopped_at FROM kabiro.ticket WHERE id=${owned.changeID}`
              )[0]?.["coding_stopped_at"],
            (stopped) => Boolean(stopped),
            "Interrupted startup was not made retryable",
          );
          expect(replacementID).toBeUndefined();
          expect(
            (
              await owned.database
                .client`SELECT coding_admission->>'id' AS id FROM kabiro.ticket WHERE id=${owned.changeID}`
            )[0]?.["id"],
          ).toBeNull();
        } finally {
          await delivery.close();
        }
      }),
    30_000,
  );

  test.each([403, 422])(
    "definite prompt HTTP %s fails and releases authority without native input",
    (status) =>
      withOwnedResource(fixture, async (owned) => {
        const request = owned.hub.request.bind(owned.hub);
        owned.hub.request = (attempt, channel, req, path) =>
          new URL(req.url).pathname.endsWith("/prompt")
            ? Promise.resolve(new Response("Prompt rejected", { status }))
            : request(attempt, channel, req, path);
        const controller = owned.controller();
        await controller.prompt(owned.changeID, "Rejected prompt", owned.userID, uid());
        await eventually(
          () => controller.get(owned.changeID),
          (view) => view.state === "failed",
          "Rejected prompt hung instead of failing",
        );
        expect(
          (
            await owned.database
              .client`SELECT coding_admission FROM kabiro.ticket WHERE id=${owned.changeID}`
          )[0]?.["coding_admission"],
        ).toBeNull();
        expect(owned.requests()).toBe(0);
      }),
    30_000,
  );

  test.each([false, true])(
    "wait transport failure retains authority for a running native build (recovered=%s)",
    (recover) =>
      withOwnedResource(fixture, async (owned) => {
        const first = owned.controller();
        const request = owned.hub.request.bind(owned.hub);
        const retrying = Promise.withResolvers<void>();
        const completion = Promise.withResolvers<void>();
        let finished = false;
        let waits = 0;
        const inject = () => {
          owned.hub.request = async (attempt, channel, req, path) => {
            const pathname = new URL(req.url).pathname;
            if (pathname === "/api/session/active")
              return Response.json({
                data: finished ? {} : { [owned.sessionID]: { type: "running" } },
              });
            if (pathname.endsWith("/wait")) {
              if (++waits === 1) throw new TypeError("Temporary wait transport failure");
              retrying.resolve();
              await Promise.race([
                completion.promise,
                new Promise<void>((resolve) =>
                  req.signal.addEventListener("abort", () => resolve(), { once: true }),
                ),
              ]);
              return new Response(null, { status: 204 });
            }
            return request(attempt, channel, req, path);
          };
        };
        if (!recover) inject();
        await first.prompt(owned.changeID, "Keep native authority", owned.userID, uid());
        await owned.requested;
        owned.acceptResponse();
        owned.release();
        let controller = first;
        if (recover) {
          await first.shutdown();
          inject();
          owned.failMessageRead();
          controller = owned.controller();
          await controller.recover();
        }
        try {
          await retrying.promise;
          expect(
            (
              await owned.database
                .client`SELECT coding_admission FROM kabiro.ticket WHERE id=${owned.changeID}`
            )[0]?.["coding_admission"],
          ).not.toBeNull();
          expect((await controller.get(owned.changeID)).state).toBe("working");
          owned.finish();
          finished = true;
          completion.resolve();
          await eventually(
            () => controller.get(owned.changeID),
            (view) => view.state === "committed",
            "Native work did not survive the transient wait failure",
          );
          expect(owned.requests()).toBe(1);
        } finally {
          completion.resolve();
        }
      }),
    30_000,
  );
  test(
    "BFF restart closes orphaned Coding and unfinished QA without persisted compute state",
    () =>
      withOwnedResource(fixture, async (owned) => {
        const controller = owned.controller();
        const commandID = uid();
        await controller.prompt(
          owned.changeID,
          "Observe Workspace termination",
          owned.userID,
          commandID,
        );
        await owned.requested;
        owned.acceptResponse();
        owned.release();
        await eventually(
          () => owned.turn(commandID),
          (turn) => turn?.state === "running",
          "Native input not admitted",
        );
        await controller.shutdown();
        await owned.database
          .client`UPDATE kabiro.ticket SET coding_admission=null WHERE id=${owned.changeID}`;
        await owned.database
          .client`UPDATE kabiro.ticket SET head_sha=${sha("a")} WHERE id=${owned.changeID}`;
        await owned.database
          .client`INSERT INTO kabiro.verification(id,ticket_id,commit_sha,completed_at,review_id,review_state,created_by)
        VALUES(${uid()},${owned.changeID},${sha("a")},now(),${uid()},'running',${owned.userID})`;
        await owned.controller().recover();
        expect(
          (
            await owned.database
              .client`SELECT delivery_error, coding_admission FROM kabiro.ticket WHERE id=${owned.changeID}`
          )[0],
        ).toEqual({
          delivery_error: expect.stringContaining("no recoverable admission"),
          coding_admission: null,
        });
        expect(
          (
            await owned.database
              .client`SELECT review_state FROM kabiro.verification WHERE ticket_id=${owned.changeID}`
          )[0]?.["review_state"],
        ).toBe("incomplete");
        expect(owned.requests()).toBe(1);
      }),
    30_000,
  );
  test.each(["received", "lost", "503", "idle503"] as const)(
    "BFF restart observes native input after %s acknowledgement without re-prompting or inventing failure",
    (acknowledgement) =>
      withOwnedResource(fixture, async (owned) => {
        const first = owned.controller();
        const commandID = uid();
        await first.prompt(
          owned.changeID,
          "Keep native work across BFF restart",
          owned.userID,
          commandID,
        );
        await owned.requested;
        if (acknowledgement !== "lost") owned.acceptResponse();
        owned.release();
        await eventually(
          () => owned.turn(commandID),
          (turn) => turn?.state === "running",
          "Native input not admitted",
        );
        await first.shutdown();
        const recovered = owned.controller();
        if (acknowledgement === "idle503") owned.finish();
        if (acknowledgement.includes("503")) owned.failMessageRead();
        await recovered.recover();
        if (acknowledgement !== "idle503")
          expect((await owned.turn(commandID))?.state).toBe("running");
        expect(owned.requests()).toBe(1);
        owned.finish("Finished the original native input");
        await eventually(
          () => recovered.get(owned.changeID),
          (view) => view.state === "committed",
          "Recovered input not submitted",
        );
        expect(owned.requests()).toBe(1);
        expect(owned.commitCalls).toEqual(["git-prepare-commit", "git-push"]);
      }),
    30_000,
  );

  test.each(["preparation failed", "automatic compaction failed"])(
    "native %s without an assistant closes its original admission",
    (error) =>
      withOwnedResource(fixture, async (owned) => {
        const first = owned.controller();
        await first.prompt(owned.changeID, "Keep the native failure visible", owned.userID, uid());
        await owned.requested;
        owned.acceptResponse();
        owned.release();
        await first.shutdown();
        owned.failNative(error);
        const recovered = owned.controller();
        await recovered.recover();
        await eventually(
          () => recovered.get(owned.changeID),
          (view) => view.state === "failed",
          "Native failure was not observed",
        );
        expect(
          (
            await owned.database
              .client`SELECT coding_admission FROM kabiro.ticket WHERE id=${owned.changeID}`
          )[0]?.["coding_admission"],
        ).toBeNull();
        expect(owned.requests()).toBe(1);
        expect(owned.commitCalls).toEqual([]);
      }),
    30_000,
  );
  test(
    "read-only turn reports no submission without creating verifications",
    () =>
      withOwnedResource(fixture, async (owned) => {
        const controller = owned.controller();
        try {
          const origOp = owned.hub.parentOperation.bind(owned.hub);
          owned.hub.parentOperation = async (attempt, op) => {
            if (op.action !== "git-prepare-commit") return origOp(attempt, op);
            throw new RuntimeParentOperationError(
              "git-prepare-commit",
              "workspace has no changes to commit",
            );
          };
          const commandID = uid();
          await controller.prompt(owned.changeID, "Read only.", owned.userID, commandID);
          await owned.requested;
          owned.finish("No files changed.");
          owned.release();
          const diagnostic = "This turn changed no files, so there is nothing new to submit.";
          const view = await eventually(
            () => controller.get(owned.changeID),
            (c) => c.turn?.summary === diagnostic,
            "Did not settle",
          );
          await controller.shutdown();
          expect([view.state, view.lastError, view.turn?.summary]).toEqual([
            "waiting",
            null,
            diagnostic,
          ]);
          expect(
            (
              await owned.database.client<
                { sha: string | null; error: string | null }[]
              >`SELECT head_sha AS sha, delivery_error AS error FROM kabiro.ticket WHERE id=${owned.changeID}`
            )[0],
          ).toEqual({ sha: null, error: null });
          expect(
            await owned.database
              .client`SELECT id FROM kabiro.verification WHERE ticket_id=${owned.changeID}`,
          ).toHaveLength(0);
        } finally {
          await controller.shutdown();
        }
      }),
    30_000,
  );

  test("admission, prompt/commit/stop/offline-stop, 503 fallback, and transcript archives", () => {
    const canonical = canonicalRequirementContent({
      summary: "Large spec",
      acceptanceCriteria: ["Preserve complete approved requirement criteria."],
      nonGoals: [],
    });
    return withOwnedResource(
      () => fixture(canonical),
      async (owned) => {
        const sql = owned.database.client;
        const prepare = (input: Parameters<typeof prepareBuildRun>[3]) =>
          prepareBuildRun(owned.database, owned.changeID, owned.userID, input, {
            model: (tx, ctx) =>
              createModelsController(owned.database).resolveRole("build", tx, ctx),
          });
        const until = (check: () => Promise<boolean>) =>
          eventually(check, Boolean, "Assertion did not become true", 5_000);

        // 1. Bootstrap admission & live-run concurrency fence.
        const first = await prepare({ kind: "change-start" });
        expect(first.intent.text).toContain("Preserve complete approved");
        activeRuns.start(first.run);
        await expect(prepare({ kind: "change-start" })).rejects.toMatchObject({
          code: "conflict",
        });
        activeRuns.finish(first.run.id);
        await createChangeAgentStop(
          owned.database,
          owned.hub,
          createOpenCodeSessions((id) => createAttemptOpenCodeClient(owned.hub, id)),
        ).persist(owned.changeID);

        // 2. Prompt dispatches, commits, archives transcript, and Stop confirms interruption.
        const ctl = owned.controller();
        const promptCmd = uid();
        await ctl.prompt(owned.changeID, "Implement requested change", owned.userID, promptCmd);
        await owned.requested;
        owned.acceptResponse();
        owned.release();
        await until(async () => (await owned.turn(promptCmd))?.state === "running");
        owned.finish("Implementation complete.");
        await until(async () => (await ctl.get(owned.changeID)).state === "committed");
        expect(owned.commitCalls).toEqual(["git-prepare-commit", "git-push"]);

        const committedTurnID = (await owned.turn(promptCmd))?.id ?? "";
        expect(
          (
            await sql<
              { sha: string | null }[]
            >`SELECT head_sha AS sha FROM kabiro.ticket WHERE id=${owned.changeID}`
          )[0]?.sha,
        ).toBe(sha("d"));
        const archives = createSessionArchives(owned.database, (_attemptID, sessionID) =>
          createOpenCodeClient(async () =>
            Response.json({
              data: [
                {
                  id: "m1_res",
                  type: "assistant",
                  finish: "stop",
                  agent: "build",
                  model: { id: "owned", providerID: "kabiro" },
                  content: [{ type: "text", text: "Archived reply" }],
                  time: { created: 2, completed: 3 },
                },
                {
                  id: "m1",
                  type: "user",
                  text: "Implement requested change",
                  time: { created: 1 },
                },
              ],
            }),
          ).message.list({ sessionID }),
        );
        const ref = {
          changeID: owned.changeID,
          turnID: committedTurnID,
          runtimeAttemptID: owned.attemptID,
          sessionID: owned.sessionID,
        };
        await archives.snapshotTurn(ref);
        expect(await archives.retainedMessages(ref)).toMatchObject({ messagesAvailable: true });
        expect(await archives.retainedMessages({ ...ref, sessionID: "other" })).toBeUndefined();

        await owned.nextInput();
        const stopCmd = uid();
        await ctl.prompt(owned.changeID, "Long turn", owned.userID, stopCmd);
        await owned.requested;
        expect((await ctl.stop(owned.changeID)).state).toBe("stopped");
        owned.release();
        await until(async () => (await owned.turn(stopCmd))?.state === "stopped");
        await createChangeAgentStop(
          owned.database,
          owned.hub,
          createOpenCodeSessions((id) => createAttemptOpenCodeClient(owned.hub, id)),
        ).confirm(owned.changeID);

        // 3. Offline Stop settles retained run & usage journal when runtime is stopped.
        const origConnected = owned.hub.connected;
        owned.hub.connected = () => false;
        try {
          const offline = await prepare({
            kind: "change-repair",
            text: "Offline repair",
          });
          offline.run.attemptId = owned.attemptID;
          activeRuns.start(offline.run);
          await sql`UPDATE kabiro.ticket SET updated_at=now() WHERE id=${owned.changeID}`;
          const stop = createChangeAgentStop(
            owned.database,
            owned.hub,
            createOpenCodeSessions((id) => createAttemptOpenCodeClient(owned.hub, id)),
          );
          const stoppedRun = await stop.persist(owned.changeID);
          await stop.confirm(owned.changeID, stoppedRun);
        } finally {
          owned.hub.connected = origConnected;
        }

        // 4. 503 fallback retains admitted human messages; unapproved requirement blocks admission.
        await sql`UPDATE kabiro.ticket SET coding_transcript = NULL WHERE id = ${owned.changeID}`;
        const origReq = owned.hub.request.bind(owned.hub);
        try {
          await owned.nextInput();
          owned.hub.request = async (a, ch, req, path) =>
            new URL(req.url).pathname.endsWith("/message")
              ? Response.json({ error: "Unavailable" }, { status: 503 })
              : origReq(a, ch, req, path);
          const fallback = await ctl.prompt(
            owned.changeID,
            "Prüfe 界 exact human input",
            owned.userID,
            uid(),
          );
          expect([
            fallback.messagesAvailable,
            Boolean(
              fallback.admittedMessages?.some((m) => m.text === "Prüfe 界 exact human input"),
            ),
          ]).toEqual([false, true]);
          await ctl.stop(owned.changeID);
          owned.release();
        } finally {
          owned.hub.request = origReq;
        }

        await sql`UPDATE kabiro.ticket SET requirement_approved_at = NULL WHERE id = ${owned.changeID}`;
        await expect(
          prepare({ kind: "change-prompt", commandId: uid(), text: "Blocked" }),
        ).rejects.toMatchObject({ code: "conflict" });
      },
    );
  }, 45_000);

  test(
    "live steering injects notes mid-run with spec guardrail, retains pending admission, and settles to one agent commit",
    () =>
      withOwnedResource(fixture, async (owned) => {
        const ctl = owned.controller();
        const steerPayloads: Array<Record<string, unknown>> = [];
        let failNextSteer = false;
        const origReq = owned.hub.request.bind(owned.hub);
        owned.hub.request = async (attempt, channel, req, path) => {
          const urlPath = new URL(req.url).pathname;
          if (urlPath.endsWith("/prompt")) {
            const clone = req.clone();
            const body = (await clone.json()) as Record<string, unknown>;
            if (body["delivery"] === "steer") {
              if (failNextSteer) {
                failNextSteer = false;
                return new Response("Transient OpenCode error", { status: 502 });
              }
              steerPayloads.push(body);
              return Response.json({
                data: {
                  id: body["id"],
                  sessionID: owned.sessionID,
                  type: "user",
                  time: { created: 2 },
                  delivery: "steer",
                  payload: { text: body["text"], metadata: body["metadata"] },
                },
              });
            }
          }
          return origReq(attempt, channel, req, path);
        };
        try {
          const baseCmd = uid();
          await ctl.prompt(owned.changeID, "Implement feature", owned.userID, baseCmd);
          await owned.requested;
          owned.acceptResponse();
          owned.release();
          await eventually(
            () => ctl.get(owned.changeID),
            (v) => v.state === "working",
            "Build turn did not reach working state",
          );

          // Confirmed mid-run steering note is sent with delivery=steer, resume=false, spec guardrail, and retained in admittedMessages.
          const steerCmd1 = uid();
          const steered1 = await ctl.prompt(
            owned.changeID,
            "Use runBounded for concurrency",
            owned.userID,
            steerCmd1,
          );
          expect(steered1.state).toBe("working");
          expect(
            steered1.admittedMessages?.some((m) => m.text === "Use runBounded for concurrency"),
          ).toBe(true);
          expect(steerPayloads).toHaveLength(1);
          expect(steerPayloads[0]).toMatchObject({
            delivery: "steer",
            resume: false,
            metadata: {
              kabiroUserText: "Use runBounded for concurrency",
              kabiroSteeringNote: true,
            },
          });
          expect(String(steerPayloads[0]?.["text"])).toContain(
            "Do NOT silently alter, relax, or expand the approved Ticket specification",
          );

          // Second steering note also queues into the same active run; transient 502 fails loudly so UI retains draft.
          failNextSteer = true;
          await expect(
            ctl.prompt(owned.changeID, "Keep helper small", owned.userID, uid()),
          ).rejects.toThrow();
          await ctl.prompt(owned.changeID, "Keep helper small", owned.userID, uid());
          expect(steerPayloads).toHaveLength(2);

          // Completing the turn produces a single consolidated agent commit.
          owned.finish("Implemented with runBounded.");
          await eventually(
            () => ctl.get(owned.changeID),
            (v) => v.state === "committed",
            "Steered run did not commit cleanly",
          );
          expect(owned.commitCalls).toEqual(["git-prepare-commit", "git-push"]);
        } finally {
          owned.hub.request = origReq;
        }
      }),
    30_000,
  );

  test.each(["dirty", "ssh-commits", "mixed"] as const)(
    "handover (%s) enforces control lease, revokes SSH streams, preserves human Git authorship, and supports Submit & Verify",
    (mode) =>
      withOwnedResource(fixture, async (owned) => {
        const sql = owned.database.client;
        const otherDev = await seedUser(sql, { name: "Other Dev" });
        await sql`INSERT INTO kabiro.project_membership(project_id, user_id, role, manage_project, updated_by)
          VALUES (${owned.projectID}, ${otherDev}, 'developer', false, ${owned.userID})`;
        const revokedTokens: string[] = [];
        const runtimeAccess = createRuntimeAccess(owned.database, (match) => {
          if (typeof match === "string") revokedTokens.push(match);
        });
        const ownerToken = await runtimeAccess.issue({
          attemptID: owned.attemptID,
          channel: "ide",
          userID: owned.userID,
          sshKeyID: uid(),
          ownerToken: "ssh-gateway",
          expires: Date.now() + 60_000,
          mode: "top-level",
        });
        const otherToken = await runtimeAccess.issue({
          attemptID: owned.attemptID,
          channel: "ide",
          userID: otherDev,
          sshKeyID: uid(),
          ownerToken: "ssh-gateway",
          expires: Date.now() + 60_000,
          mode: "top-level",
        });
        const ctl = createAgentController(
          owned.database,
          owned.hub,
          {
            startPersisted: async () => null,
            get: async (id) =>
              owned.hub.connected(id)
                ? {
                    id,
                    workspaceId: id,
                    projectId: owned.projectID,
                    changeId: owned.changeID,
                    workspaceKind: "ticket",
                    runtimeKind: "ticket",
                    revision: sha("a"),
                    state: "ready",
                    connected: true,
                    createdAt: new Date(0).toISOString(),
                    updatedAt: new Date(0).toISOString(),
                  }
                : null,
          },
          undefined,
          {
            onControlChanged: (wsID, allowed) =>
              runtimeAccess.revokeWorkspaceSSH(wsID, allowed ?? undefined),
          },
        );
        const [base, sshSha, humanSha, agentSha] = [sha("a"), sha("b"), sha("c"), sha("d")];
        const recordedOps: Array<Record<string, unknown>> = [];
        let gitState: { head: string; files: Array<{ path: string; status: string }> } = {
          head: base,
          files: [],
        };
        const origParentOp = owned.hub.parentOperation.bind(owned.hub);
        owned.hub.parentOperation = async (attempt, op) => {
          if (op.action === "workspace-git") {
            const req = JSON.parse(String(op["data"] ?? "{}")) as { branch?: string };
            return {
              data: JSON.stringify({
                head: gitState.head,
                branch: req.branch ?? "main",
                files: gitState.files,
              }),
            };
          }
          if (op.action === "git-prepare-commit") {
            recordedOps.push({ ...op });
            const next = op["authorName"] === "Kabiro" ? agentSha : humanSha;
            gitState = { head: next, files: [] };
            return { commitSHA: next };
          }
          if (op.action === "git-push") {
            recordedOps.push({ ...op });
            return {
              remoteSHA: typeof op["commitSha"] === "string" ? op["commitSha"] : gitState.head,
            };
          }
          return origParentOp(attempt, op);
        };
        try {
          // 1. Take over pauses active work cleanly (no codingStoppedAt) and revokes only non-owner SSH streams.
          const taken = await ctl.takeOver(owned.changeID, owned.userID);
          expect(taken.humanControl?.userId).toBe(owned.userID);
          expect(taken.state).not.toBe("stopped");
          expect(runtimeAccess.has(ownerToken)).toBe(true);
          expect(runtimeAccess.has(otherToken)).toBe(false);
          expect(revokedTokens).toContain(otherToken);

          // 2. Another developer cannot steal the lease, write the workspace, or hand back.
          await expect(ctl.takeOver(owned.changeID, otherDev)).rejects.toMatchObject({
            code: "conflict",
          });
          await expect(
            workspaceWriteAuthorityIn(owned.database.db, owned.attemptID, otherDev),
          ).rejects.toMatchObject({ code: "conflict" });
          await expect(ctl.handBack(owned.changeID, otherDev)).rejects.toMatchObject({
            code: "conflict",
          });

          // 3. Disconnected compute during handback retains humanControl instead of skipping commit boundary.
          const origConnected = owned.hub.connected;
          owned.hub.connected = () => false;
          try {
            await expect(ctl.handBack(owned.changeID, owned.userID)).rejects.toMatchObject({
              code: "unavailable",
            });
            expect((await ctl.get(owned.changeID)).humanControl?.userId).toBe(owned.userID);
          } finally {
            owned.hub.connected = origConnected;
          }

          // 4. Simulate human edits according to scenario.
          if (mode === "dirty")
            gitState = { head: base, files: [{ path: "src/arch.ts", status: " M" }] };
          else if (mode === "ssh-commits") gitState = { head: sshSha, files: [] };
          else gitState = { head: sshSha, files: [{ path: "src/arch.ts", status: " M" }] };

          if (mode === "ssh-commits") {
            // Prove direct Submit & Verify pushes clean local SSH commits without starting inference.
            let committed = 0;
            const submission = createWorkspaceSubmission(
              owned.database,
              owned.hub,
              mockForge({ getBranch: async () => ({ name: "branch", headSha: base }) }),
              { username: "kabiro", password: "token" },
              { protect: async () => {} },
            );
            submission.onCommitted(() => committed++);
            try {
              const res = await submission.submitTicket(owned.userID, owned.changeID);
              expect(res.commitSHA).toBe(sshSha);
              expect(committed).toBe(1);
              expect(recordedOps.map((o) => o["action"])).toEqual(["git-push"]);
              expect(recordedOps[0]?.["expectedSha"]).toBe(base);
              expect(recordedOps[0]?.["commitSha"]).toBe(sshSha);
              expect((await ctl.get(owned.changeID)).humanControl).toBeUndefined();
              expect(owned.requests()).toBe(0);
            } finally {
              await submission.close();
            }
          } else {
            // Hand back commits dirty edits under human author (not Kabiro), revokes owner SSH stream, and resumes agent.
            await ctl.handBack(owned.changeID, owned.userID, {
              text: "Update tests for new interface",
              commitMessage: "Refactor interface",
            });
            expect(runtimeAccess.has(ownerToken)).toBe(false);
            expect(recordedOps[0]).toMatchObject({
              action: "git-prepare-commit",
              commitMessage: "Refactor interface",
              expectedSha: mode === "mixed" ? sshSha : base,
            });
            expect(recordedOps[0]?.["authorName"]).not.toBe("Kabiro");
            expect(recordedOps[1]).toMatchObject({
              action: "git-push",
              expectedSha: base,
              commitSha: humanSha,
            });
            await owned.requested;
            expect(owned.payloads.at(-1)?.text).toContain(humanSha.slice(0, 12));
            owned.acceptResponse();
            owned.finish("Tests updated.");
            owned.release();
            await eventually(
              () => ctl.get(owned.changeID),
              (v) => v.state === "committed" && v.commitSHA === agentSha,
              "Agent turn after handback did not commit cleanly",
            );
            expect(recordedOps.at(-2)).toMatchObject({
              action: "git-prepare-commit",
              authorName: "Kabiro",
              expectedSha: humanSha,
            });
          }
        } finally {
          owned.hub.parentOperation = origParentOp;
          await ctl.shutdown();
        }
      }),
    30_000,
  );

  test(
    "linear checkpoint rewind reverts OpenCode session and creates a non-force-pushed restore commit",
    () =>
      withOwnedResource(fixture, async (owned) => {
        const ctl = owned.controller();
        const [base, pushed, restored] = [sha("a"), sha("b"), sha("c")];
        await owned.database
          .client`UPDATE kabiro.ticket SET head_sha=${pushed} WHERE id=${owned.changeID}`;
        const reverted: string[] = [];
        const gitOps: Array<Record<string, unknown>> = [];
        let committed = 0;
        ctl.onCandidateCommitted(() => committed++);
        const origReq = owned.hub.request.bind(owned.hub);
        const origOp = owned.hub.parentOperation.bind(owned.hub);
        owned.hub.request = async (attempt, channel, req, path) => {
          const urlPath = new URL(req.url).pathname;
          if (urlPath.endsWith("/revert/stage")) {
            const msgID = ((await req.json()) as { messageID?: string }).messageID;
            reverted.push(`stage:${msgID}`);
            return Response.json({ data: { messageID: msgID } });
          }
          if (urlPath.endsWith("/revert/commit")) {
            reverted.push("commit");
            return new Response(null, { status: 204 });
          }
          return origReq(attempt, channel, req, path);
        };
        owned.hub.parentOperation = async (attempt, op) => {
          if (op.action === "workspace-git") {
            const req = JSON.parse(String(op["data"] ?? "{}")) as { branch?: string };
            return {
              data: JSON.stringify({
                head: pushed,
                branch: req.branch ?? "main",
                files: [{ path: "src/app.ts", status: " M" }],
              }),
            };
          }
          if (op.action === "git-prepare-commit") {
            gitOps.push({ ...op });
            return { commitSHA: restored };
          }
          if (op.action === "git-push") {
            gitOps.push({ ...op });
            return { remoteSHA: restored };
          }
          return origOp(attempt, op);
        };
        try {
          const view = await ctl.rewind(owned.changeID, owned.userID, { messageId: "msg_turn_1" });
          expect(reverted).toEqual(["stage:msg_turn_1", "commit"]);
          expect(gitOps).toMatchObject([
            {
              action: "git-prepare-commit",
              expectedSha: pushed,
              commitMessage: "Rewind to checkpoint",
            },
            { action: "git-push", expectedSha: pushed, commitSha: restored },
          ]);
          expect(view.commitSHA).toBe(restored);
          expect(committed).toBe(1);
          expect(base).not.toBe(restored);
        } finally {
          owned.hub.request = origReq;
          owned.hub.parentOperation = origOp;
        }
      }),
    30_000,
  );

  test.each([
    ["service-added", true, ["postgres"], false, true],
    ["app-added", true, [], true, true],
    ["no-drift", false, [], false, false],
  ] as const)(
    "post-turn workspace rebuild triggers after admission clear on runtime/app drift (%s)",
    (_label, drifted, addedServices, appsChanged, expectRebuild) =>
      withOwnedResource(fixture, async (owned) => {
        const rebuilds: Array<{
          userID: string;
          workspaceID: string;
          force: boolean | undefined;
          admissionCleared: boolean;
        }> = [];
        const ctl = createAgentController(owned.database, owned.hub, {
          startPersisted: async () => null,
          get: async (id) =>
            owned.hub.connected(id)
              ? {
                  id,
                  workspaceId: id,
                  projectId: owned.projectID,
                  changeId: owned.changeID,
                  workspaceKind: "ticket",
                  runtimeKind: "ticket",
                  revision: sha("a"),
                  state: "ready",
                  connected: true,
                  createdAt: new Date(0).toISOString(),
                  updatedAt: new Date(0).toISOString(),
                }
              : null,
          detectEnvironmentDrift: async () => ({
            drifted,
            addedServices,
            removedServices: [],
            changedImages: [],
            appsChanged,
            targetBranch: "kabiro/change",
          }),
          rebuildWorkspace: async (userID, workspaceID, opts) => {
            const [tk] = await owned.database
              .client`SELECT coding_admission FROM kabiro.ticket WHERE id = ${owned.changeID}`;
            rebuilds.push({
              userID,
              workspaceID,
              force: opts?.force,
              admissionCleared: tk?.["coding_admission"] === null,
            });
            return {
              id: workspaceID,
              workspaceId: workspaceID,
              projectId: owned.projectID,
              changeId: owned.changeID,
              workspaceKind: "ticket",
              runtimeKind: "ticket",
              revision: sha("b"),
              state: "ready",
              connected: true,
              createdAt: new Date(0).toISOString(),
              updatedAt: new Date(0).toISOString(),
            };
          },
        });
        try {
          await ctl.prompt(owned.changeID, "Add service to system.json", owned.userID, uid());
          await owned.requested;
          owned.acceptResponse();
          owned.finish("Updated .kabiro/system.json.");
          owned.release();
          await eventually(
            () => ctl.get(owned.changeID),
            (v) => v.state === "committed",
            "Build turn did not commit",
          );
          await ctl.shutdown();
          expect(rebuilds).toEqual(
            expectRebuild
              ? [
                  {
                    userID: owned.userID,
                    workspaceID: owned.attemptID,
                    force: true,
                    admissionCleared: true,
                  },
                ]
              : [],
          );
        } finally {
          await ctl.shutdown();
        }
      }),
    30_000,
  );
});
