import { expect, test } from "bun:test";
import { createOpenCodeClient } from "../../apps/kabiro/src/agents/agent/opencode-adapter";
import { createSessionArchives } from "../../apps/kabiro/src/agents/agent/session-archive";
import { fixture } from "../fixtures/change-agent-turns";
import { sha, uid, withOwnedResource } from "../fixtures/integration-helpers";
import { eventually } from "../fixtures/kabiro-process";

test(
  "offline transcript projection never blocks settlement and retains assistant/tool history",
  () =>
    withOwnedResource(fixture, async (owned) => {
      const sql = owned.database.client;
      let [fail, listCalls] = [true, 0];
      const client = createOpenCodeClient(async (request, path) => {
        if (fail) throw new Error("Workspace actor temporarily offline");
        expect([request.method, path.includes("/message")]).toEqual(["GET", true]);
        listCalls++;
        const intents = await sql<{ promptID: string; text: string }[]>`
        SELECT coding_prompt_id AS "promptID", input->>'text' AS text
        FROM kabiro.agent_turn WHERE change_id=${owned.changeID} AND coding_prompt_id IS NOT NULL
        ORDER BY coding_intent_created_at,id`;
        return Response.json({
          data: intents
            .flatMap((intent, i) => [
              {
                id: intent.promptID,
                type: "user",
                text: intent.text,
                time: { created: i * 3 + 1 },
              },
              {
                id: `${intent.promptID}_result`,
                type: "assistant",
                finish: "stop",
                agent: "build",
                model: { id: "owned", providerID: "kabiro" },
                content: [
                  { type: "text", text: `Completed reply for ${intent.text}` },
                  {
                    type: "tool",
                    name: "shell",
                    state: {
                      status: "completed",
                      input: { command: "owned-check" },
                      content: [{ type: "text", text: "Owned completed tool result" }],
                    },
                    time: { created: i * 3 + 2, completed: i * 3 + 3 },
                  },
                ],
                time: { created: i * 3 + 2, completed: i * 3 + 3 },
              },
            ])
            .toReversed(),
        });
      });

      const archives = createSessionArchives(owned.database, () => client);
      const commandID = uid();
      owned.finish();
      const controller = owned.controller();
      await controller.prompt(owned.changeID, "First compact transcript", owned.userID, commandID);
      owned.release();
      await eventually(
        () => owned.turn(commandID),
        (t) => t?.state === "completed",
      );
      await eventually(
        () => controller.get(owned.changeID),
        (v) => v.state === "committed",
      );
      const firstID = (await owned.turn(commandID))?.id;
      if (!firstID) throw new Error("Completed turn missing");
      expect(
        (
          await sql<
            { sha: string | null }[]
          >`SELECT committed_sha AS sha FROM kabiro.agent_turn WHERE id=${firstID}`
        )[0]?.sha,
      ).toBe(sha("d"));

      await sql`UPDATE kabiro.ticket_conversation SET coding_transcript=NULL WHERE ticket_id=${owned.ticketID}`;
      const ref = {
        changeID: owned.changeID,
        turnID: firstID,
        runtimeAttemptID: owned.attemptID,
        sessionID: owned.sessionID,
      };
      await archives.snapshotTurn(ref);
      expect(await archives.retainedMessages(ref)).toBeUndefined();

      fail = false;
      await archives.snapshotTurn(ref);
      expect([owned.requests(), listCalls]).toEqual([1, 1]);
      const expectedMessages = [
        expect.objectContaining({ role: "user", text: "First compact transcript" }),
        expect.objectContaining({
          role: "assistant",
          text: "Completed reply for First compact transcript",
        }),
        expect.objectContaining({
          role: "tool",
          activity: expect.objectContaining({ detail: "Owned completed tool result" }),
        }),
      ];
      expect(await archives.retainedMessages(ref)).toMatchObject({
        messagesAvailable: true,
        messages: expectedMessages,
      });
      for (const mismatch of [
        { changeID: uid() },
        { turnID: uid() },
        { runtimeAttemptID: uid() },
        { sessionID: "different-session" },
      ])
        expect(await archives.retainedMessages({ ...ref, ...mismatch })).toBeUndefined();
    }),
  60_000,
);
