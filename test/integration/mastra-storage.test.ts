import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { createOrchestratorTriggerRouter } from "../../apps/kabiro/src/agents/agent/triggers";
import { createWorkerWatchdog } from "../../apps/kabiro/src/agents/agent/watchdog";
import { seedProjectGraph, withOwnedResource } from "../fixtures/integration-helpers";
import { kabiroProcess } from "../fixtures/kabiro-process";

test(
  "Worker Watchdog skips idle projects with zero LLM calls and escalates stalled workers once",
  () =>
    withOwnedResource(kabiroProcess, async (isolated) => {
      const database = isolated.connect();
      try {
        const {
          userId: userID,
          projectId: projectID,
          ticketId,
        } = await seedProjectGraph(database.client, {
          userName: "Watchdog User",
          email: "watch@example.invalid",
          projectName: "Watchdog Project",
          membership: false,
          ticket: {
            title: "Export Timeout",
            description: "Fix timeout in export tests",
            state: "ready",
          },
        });
        const ticketID = ticketId ?? "";
        const [revisionID, changeID, orchConvID, turnID, ownerToken] = Array.from(
          { length: 5 },
          () => crypto.randomUUID(),
        ) as [string, string, string, string, string];
        await database.client`INSERT INTO kabiro.ticket_revision(id,ticket_id,kind,ordinal,canonical_content,content_digest,created_by)
        VALUES (${revisionID},${ticketID},'requirement',1,'Fix export timeout',${createHash("sha256").update("Fix export timeout").digest("hex")},${userID})`;
        await database.client`UPDATE kabiro.ticket SET approved_requirement_revision_id=${revisionID},requirement_approved_by=${userID},requirement_approved_at=now() WHERE id=${ticketID}`;
        await database.client`INSERT INTO kabiro.change(id,project_id,ticket_id,approved_requirement_revision_id,branch_name,base_sha,state,created_by)
        VALUES (${changeID},${projectID},${ticketID},${revisionID},'kabiro/change-0123456789ab',${"a".repeat(40)},'active',${userID})`;
        await database.client`INSERT INTO kabiro.ticket_conversation(id,project_id,ticket_id,created_by,mode)
        VALUES (${orchConvID},${projectID},NULL,${userID},'plan')`;

        let evaluations = 0;
        const watchdog = createWorkerWatchdog({
          database,
          modelSettings: { resolve: async () => "watchdog-test-model" } as never,
          modelConnections: {
            reference: async () => ({ connectionID: crypto.randomUUID(), version: 1 }),
            resolve: async () => ({ baseURL: "http://127.0.0.1:1/v1", apiKey: "owned" }),
          } as never,
          retainedMessages: async () => ({
            messages: [
              { role: "assistant", text: "Retrying export.test.ts: timeout on port 4173" },
            ],
            messagesAvailable: true,
          }),
          isClosed: () => false,
          signal: AbortSignal.timeout(10_000),
          stallThresholdMs: 60_000,
          cooldownMs: 600_000,
          evaluate: async () => {
            evaluations++;
            return {
              verdict: "looping",
              reason: "Repeating the same port 4173 timeout in export.test.ts.",
            };
          },
        });

        expect(await watchdog.sweep()).toEqual({ checked: 0, escalated: 0 });
        expect(evaluations).toBe(0);

        await database.client`INSERT INTO kabiro.agent_turn(
        id,command_id,project_id,ticket_id,conversation_id,change_id,created_by,input,authority,state,owner_token,owner_expires_at,meta,created_at,updated_at
      ) VALUES (
        ${turnID},${crypto.randomUUID()},${projectID},${ticketID},NULL,${changeID},${userID},
        ${JSON.stringify({ kind: "change-start", commandId: crypto.randomUUID() })}::jsonb,
        ${JSON.stringify({ mode: "build", modelId: "build-model", skillRevisionIds: [], requirementRevisionId: revisionID })}::jsonb,
        'running',${ownerToken},now()+interval '5 minutes',
        ${JSON.stringify({ inputDigest: "c".repeat(64) })}::jsonb,now()-interval '12 minutes',now()-interval '12 minutes'
      )`;

        expect(await watchdog.sweep()).toEqual({ checked: 1, escalated: 1 });
        expect(evaluations).toBe(1);
        expect(await watchdog.sweep()).toEqual({ checked: 0, escalated: 0 });
        expect(evaluations).toBe(1);

        const broadcasts = await database.client<
          { payload: Record<string, unknown>; body: string }[]
        >`
        SELECT payload, body FROM kabiro.conversation_entry WHERE conversation_id = ${orchConvID}`;
        expect(broadcasts).toHaveLength(1);
        expect(broadcasts[0]?.payload["workerBroadcast"]).toMatchObject({
          ticketId: ticketID,
          gate: "blocked",
          gateKey: `watchdog:${turnID}:looping`,
        });

        const routedCalls: { changeID: string; text: string; commandID: string }[] = [];
        const triggers = createOrchestratorTriggerRouter({
          database,
          forgeOwner: "kabiro-mutation",
          promptWorker: async (cID, text, _uID, commandID) => {
            routedCalls.push({ changeID: cID, text, commandID });
          },
        });
        const pull_request = { number: 7, head: { ref: "kabiro/change-0123456789ab" } };
        for (const [event, deliveryID, payload, disposition] of [
          [
            "pull_request_review_comment",
            "d-bot",
            {
              sender: { login: "kabiro-mutation" },
              pull_request,
              comment: { id: 1, body: "Automated bot note" },
            },
            "ignored",
          ],
          [
            "pull_request_review_rejected",
            "d-review-1",
            {
              sender: { login: "max" },
              pull_request,
              review: { id: 42, content: "Please handle null timeout cleanly." },
            },
            "routed",
          ],
          [
            "pull_request_review_approved",
            "d-approve-1",
            { sender: { login: "max" }, pull_request },
            "broadcast",
          ],
          [
            "pull_request",
            "d-merge-1",
            {
              action: "closed",
              sender: { login: "max" },
              pull_request: { ...pull_request, merged: true },
            },
            "broadcast",
          ],
        ] as const) {
          expect(
            await triggers.handleForgeEvent({ projectID, event, deliveryID, payload }),
          ).toEqual({
            disposition,
          });
        }
        expect(routedCalls).toHaveLength(1);
        expect(routedCalls[0]?.changeID).toBe(changeID);
        expect(routedCalls[0]?.text).toContain("Please handle null timeout cleanly.");

        const allBroadcasts = await database.client<{ payload: Record<string, unknown> }[]>`
        SELECT payload FROM kabiro.conversation_entry WHERE conversation_id = ${orchConvID} ORDER BY ordinal ASC`;
        expect(
          allBroadcasts.map((row) => (row.payload["workerBroadcast"] as { gate: string }).gate),
        ).toEqual(["blocked", "ready-for-review", "delivered"]);
      } finally {
        await database.client.end();
      }
    }),
  60_000,
);
