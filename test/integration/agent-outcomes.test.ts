import { describe, expect, test } from "bun:test";
import { canonicalRequirementContent } from "#domain/requirement";
import { activeRuns } from "../../apps/kabiro/src/agents/active-runs";
import { createOpenCodeClient } from "../../apps/kabiro/src/agents/agent/opencode-adapter";
import { prepareBuildRun } from "../../apps/kabiro/src/agents/agent/prepare-run";
import { createSessionArchives } from "../../apps/kabiro/src/agents/agent/session-archive";
import { createChangeAgentStop } from "../../apps/kabiro/src/agents/agent/stop";
import { createModelsController } from "../../apps/kabiro/src/agents/models/api";
import { RuntimeParentOperationError } from "../../apps/kabiro/src/coding/runtime/hub";
import { fixture } from "../fixtures/change-agent-turns";
import { sha, uid, withOwnedResource } from "../fixtures/integration-helpers";
import { eventually } from "../fixtures/kabiro-process";

describe("Agent outcomes, stop fencing & transcript archives", () => {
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
              .client`SELECT delivery_state, coding_admission FROM kabiro.ticket WHERE id=${owned.changeID}`
          )[0],
        ).toEqual({ delivery_state: "failed", coding_admission: null });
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
            (c) => c.lastError === diagnostic,
            "Did not settle",
          );
          await controller.shutdown();
          expect([view.state, view.lastError]).toEqual(["waiting", diagnostic]);
          expect(
            (
              await owned.database.client<
                { sha: string | null; error: string | null }[]
              >`SELECT head_sha AS sha, delivery_error AS error FROM kabiro.ticket WHERE id=${owned.changeID}`
            )[0],
          ).toEqual({ sha: null, error: diagnostic });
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
        await createChangeAgentStop(owned.database, owned.hub).persist(owned.changeID);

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
        await createChangeAgentStop(owned.database, owned.hub).confirm(owned.changeID);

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
          await sql`UPDATE kabiro.ticket SET delivery_state='building', updated_at=now() WHERE id=${owned.changeID}`;
          const stop = createChangeAgentStop(owned.database, owned.hub);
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
});
