import { describe, expect, test } from "bun:test";
import { canonicalRequirementContent } from "#domain/requirement";
import { activeRuns } from "../../apps/kabiro/src/agents/active-runs";
import { createChangeAdmission } from "../../apps/kabiro/src/agents/agent/change-admission";
import { createOpenCodeClient } from "../../apps/kabiro/src/agents/agent/opencode-adapter";
import { createSessionArchives } from "../../apps/kabiro/src/agents/agent/session-archive";
import { createChangeAgentStop } from "../../apps/kabiro/src/agents/agent/stop";
import { RuntimeParentOperationError } from "../../apps/kabiro/src/coding/runtime/hub";
import { createUsageJournal } from "../../apps/kabiro/src/platform/usage/journal";
import { buildModelID, fixture } from "../fixtures/change-agent-turns";
import { sha, sha256, uid, withOwnedResource } from "../fixtures/integration-helpers";
import { eventually } from "../fixtures/kabiro-process";

describe("Agent outcomes, stop fencing & transcript archives", () => {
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
        const admission = createChangeAdmission(owned.database, buildModelID);
        const until = (check: () => Promise<boolean>) =>
          eventually(check, Boolean, "Assertion did not become true", 5_000);

        // 1. Bootstrap admission & live-run concurrency fence.
        const cmd = uid();
        const first = await admission.prepare(owned.changeID, owned.userID, {
          kind: "change-start",
          commandId: cmd,
        });
        expect(first.intent.text).toContain("Preserve complete approved");
        activeRuns.start(first.run);
        await expect(
          admission.prepare(owned.changeID, owned.userID, {
            kind: "change-start",
            commandId: uid(),
          }),
        ).rejects.toMatchObject({ code: "conflict" });
        activeRuns.finish(first.run.id);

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
        const archives = createSessionArchives(owned.database, () =>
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
          ),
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
          const offline = await admission.prepare(owned.changeID, owned.userID, {
            kind: "change-repair",
            commandId: uid(),
            text: "Offline repair",
          });
          offline.run.attemptId = owned.attemptID;
          activeRuns.start(offline.run);
          await sql`UPDATE kabiro.ticket SET delivery_state='building', updated_at=now() WHERE id=${owned.changeID}`;
          const stop = createChangeAgentStop(owned.database, owned.hub);
          const stoppedRun = await stop.persist(owned.changeID);
          await sql`UPDATE kabiro.workspace SET state='stopped', updated_at=now() WHERE id=${owned.attemptID}`;
          const opID = `turn:${offline.run.id}`;
          await createUsageJournal(owned.database).upsert({
            id: opID,
            projectID: owned.projectID,
            userID: owned.userID,
            purpose: "coding",
            provider: "openai",
            model: buildModelID,
          });
          await stop.confirm(owned.changeID, stoppedRun);
          expect(
            (
              await sql`SELECT settled_at IS NOT NULL AS settled,steps FROM kabiro.usage_operation WHERE id=${opID}`
            )[0],
          ).toEqual({ settled: true, steps: 0 });
          await sql`UPDATE kabiro.workspace SET state='ready', updated_at=now() WHERE id=${owned.attemptID}`;
        } finally {
          owned.hub.connected = origConnected;
        }

        // 4. 503 fallback retains admitted human messages; unapproved newer requirement blocks admission.
        await sql`UPDATE kabiro.ticket_conversation SET coding_transcript = NULL WHERE ticket_id = ${owned.changeID}`;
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

        const newer = canonicalRequirementContent({
          summary: "New",
          acceptanceCriteria: ["Approval"],
          nonGoals: [],
        });
        await sql`INSERT INTO kabiro.ticket_revision(id, ticket_id, kind, ordinal, canonical_content, content_digest, created_by)
          SELECT ${uid()}, ticket_id, 'requirement', ordinal + 1, ${newer}, ${sha256(newer)}, created_by
          FROM kabiro.ticket_revision WHERE id = ${owned.revisionID} AND kind = 'requirement'`;
        await expect(
          admission.prepare(owned.changeID, owned.userID, {
            kind: "change-prompt",
            commandId: uid(),
            text: "Blocked",
          }),
        ).rejects.toMatchObject({ code: "conflict" });
      },
    );
  }, 45_000);
});
