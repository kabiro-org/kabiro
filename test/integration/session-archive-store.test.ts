import { expect, test } from "bun:test";
import { createCodingContexts } from "../../apps/kabiro/src/agents/agent/conversation-contexts";
import { createOpenCodeClient } from "../../apps/kabiro/src/agents/agent/opencode-adapter";
import { createSessionArchives } from "../../apps/kabiro/src/agents/agent/session-archive";
import { createAgentTurnStore } from "../../apps/kabiro/src/agents/agent/turn-store";
import { ensureConversationIn } from "../../apps/kabiro/src/agents/conversations/store";
import { fixture } from "../fixtures/change-agent-turns";
import { withOwnedResource } from "../fixtures/integration-helpers";
import { observe } from "../fixtures/pinned-opencode";
import { memoryPrivateObjects } from "../fixtures/private-objects";
import { substrateFixture } from "../fixtures/substrate";

const uid = () => crypto.randomUUID();

test(
  "offline transcript projection failure never blocks turn settlement and retains compact history when reachable",
  () =>
    withOwnedResource(fixture, async (owned) => {
      const objects = memoryPrivateObjects();
      let fail = true;
      const client = createOpenCodeClient(async () => {
        if (fail) throw new Error("Workspace actor temporarily offline");
        const intents = await owned.database.client<
          { sessionID: string; promptID: string; text: string }[]
        >`SELECT coding_session_id AS "sessionID",coding_prompt_id AS "promptID",input->>'text' AS text
        FROM kabiro.agent_turn WHERE change_id=${owned.changeID} AND coding_prompt_id IS NOT NULL ORDER BY (meta->>'codingIntentCreatedAt')::timestamptz,id`;
        return Response.json({
          data: intents
            .flatMap((intent, index) => [
              {
                id: intent.promptID,
                type: "user",
                text: intent.text,
                time: { created: index * 3 + 1 },
              },
              {
                id: `${intent.promptID}_result`,
                type: "assistant",
                finish: "stop",
                agent: "build",
                model: { id: "owned", providerID: "kabiro" },
                content: [{ type: "text", text: `Completed reply for ${intent.text}` }],
                time: { created: index * 3 + 2, completed: index * 3 + 3 },
              },
            ])
            .toReversed(),
        });
      });
      const archives = createSessionArchives(owned.database, () => client, objects);
      const commandID = uid();
      owned.finish();
      const controller = owned.controller();
      await controller.prompt(owned.changeID, "First compact transcript", owned.userID, commandID);
      owned.release();
      await observe(
        () => owned.turn(commandID),
        (turn) => turn?.state === "completed",
      );
      await observe(
        () => controller.get(owned.changeID),
        (view) => view.state === "committed",
      );
      const firstID = (await owned.turn(commandID))?.id;
      if (!firstID) throw new Error("Completed owned turn missing");

      const [committed] = await owned.database.client<{ sha: string | null }[]>`
      SELECT meta->>'committedSha' AS sha FROM kabiro.agent_turn WHERE id=${firstID}`;
      expect(committed?.sha).toBe("d".repeat(40));

      await owned.database
        .client`UPDATE kabiro.agent_turn SET meta = meta - 'retainedTranscript' WHERE id=${firstID}`;
      const ref = {
        changeID: owned.changeID,
        turnID: firstID,
        runtimeAttemptID: owned.attemptID,
        sessionID: owned.sessionID,
      };
      await archives.savePending();
      expect(await archives.retainedMessages(ref)).toBeUndefined();

      fail = false;
      await archives.savePending();
      expect(await archives.retainedMessages(ref)).toMatchObject({
        messagesAvailable: true,
        messages: [
          expect.objectContaining({ role: "user", text: "First compact transcript" }),
          expect.objectContaining({
            role: "assistant",
            text: "Completed reply for First compact transcript",
          }),
        ],
      });
      expect(owned.requests()).toBe(1);
    }),
  60_000,
);

test(
  "retained transcript projection preserves assistant replies and tool summaries for offline active and archived coding contexts",
  () =>
    withOwnedResource(
      () => substrateFixture("a".repeat(40), "ticket"),
      async (f) => {
        const objects = memoryPrivateObjects();
        const [approval] = await f.database.client<{ revision: string }[]>`
        SELECT approved_requirement_revision_id AS revision FROM kabiro.ticket WHERE id=${f.ticketID} AND approved_requirement_revision_id IS NOT NULL`;
        if (!approval) throw new Error("Owned approval fixture missing");
        const turns = createAgentTurnStore(f.database);
        const { turn } = await turns.admit(
          {
            kind: "change-start",
            commandId: uid(),
            projectId: f.projectID,
            ticketId: f.ticketID,
            changeId: f.changeID,
            createdBy: f.userID,
            conversationId: null,
          },
          {
            mode: "build",
            modelId: "kabiro-coding-model",
            skillRevisionIds: [],
            requiredSkillRevisionIds: [],
            conversationVersion: null,
            requirementRevisionId: approval.revision,
          },
        );
        if (!(await turns.claimPending(turn.id))?.ownerToken)
          throw new Error("Owned turn lease missing");
        const sessionID = `ses_owned_${turn.id.replaceAll("-", "")}`;
        const promptID = `msg_owned_${turn.id.replaceAll("-", "")}`;
        await f.database.client.begin(async (sql) => {
          await sql`INSERT INTO kabiro.runtime_attempt(id,project_id,workspace_id,change_id,generation,revision,state,created_by,atespace,actor_uid,meta) VALUES(${f.attemptID},${f.projectID},${f.workspaceID},${f.changeID},1,${"a".repeat(40)},'create-intended',${f.userID},${f.atespace},${uid()},jsonb_build_object('parentConnectorTokenHash',${"b".repeat(64)}::text,'createIntendedAt',now()::text,'actorName',${`runtime-${f.attemptID.replaceAll("-", "")}`}::text,'bindingIntent',${JSON.stringify(f.config)}::jsonb,'createAttemptedAt',now()::text))`;
          await sql`UPDATE kabiro.runtime_attempt SET state='ready' WHERE id=${f.attemptID}`;
          await sql`UPDATE kabiro.change SET runtime_attempt_id=${f.attemptID} WHERE id=${f.changeID}`;
          await sql`UPDATE kabiro.agent_turn SET coding_session_id=${sessionID},coding_prompt_id=${promptID},coding_runtime_attempt_id=${f.attemptID},meta=meta || jsonb_build_object('codingPromptText','Owned checkpoint','codingBootstrap',true,'codingSessionTitle','Owned retained transcript','codingIntentCreatedAt',COALESCE(meta->>'codingIntentCreatedAt',now()::text)) WHERE id=${turn.id} AND change_id=${f.changeID}`;
          await sql`UPDATE kabiro.agent_turn SET state='dispatching' WHERE id=${turn.id}`;
          await sql`UPDATE kabiro.agent_turn SET state='completed',owner_token=NULL,owner_expires_at=NULL WHERE id=${turn.id}`;
        });
        let listCalls = 0;
        const client = createOpenCodeClient(async (request, path) => {
          expect(request.method).toBe("GET");
          expect(path).toContain("/message");
          listCalls++;
          return Response.json({
            data: [
              {
                id: `${promptID}_result`,
                type: "assistant",
                finish: "stop",
                agent: "build",
                model: { id: "owned", providerID: "kabiro" },
                content: [
                  { type: "text", text: "Owned completed checkpoint reply" },
                  {
                    type: "tool",
                    name: "shell",
                    state: {
                      status: "completed",
                      input: { command: "owned-check" },
                      content: [{ type: "text", text: "Owned completed tool result" }],
                    },
                    time: { created: 2, completed: 3 },
                  },
                ],
                time: { created: 2, completed: 3 },
              },
              { id: promptID, type: "user", text: "Owned checkpoint", time: { created: 1 } },
            ],
          });
        });
        const archives = createSessionArchives(f.database, () => client, objects);
        await archives.savePending();
        expect(listCalls).toBe(1);

        const conversationID = await f.database.client.begin(async (sql) => {
          const conversation = await ensureConversationIn(sql, f.projectID, f.ticketID, f.userID);
          await sql`UPDATE kabiro.ticket_conversation SET mode='build' WHERE id=${conversation.id}`;
          await sql`UPDATE kabiro.change SET session_runtime_attempt_id=${f.attemptID},opencode_session_id=${sessionID},session_state='committed',session_created_by=${f.userID},session_updated_at=now(),session_active_turn_id=${turn.id},meta=meta || jsonb_build_object('sessionCreatedAt', now()::text, 'sessionNativeSessionConfirmedAt', now()::text) WHERE id=${f.changeID}`;
          return conversation.id;
        });
        const current = {
          changeID: f.changeID,
          turnID: turn.id,
          runtimeAttemptID: f.attemptID,
          sessionID,
        };
        const expectedMessages = [
          expect.objectContaining({ role: "assistant", text: "Owned completed checkpoint reply" }),
          expect.objectContaining({
            role: "tool",
            activity: expect.objectContaining({ detail: "Owned completed tool result" }),
          }),
        ];
        expect(await archives.retainedMessages(current)).toMatchObject({
          messagesAvailable: true,
          messages: expectedMessages,
        });
        for (const mismatch of [
          { changeID: uid() },
          { turnID: uid() },
          { runtimeAttemptID: uid() },
          { sessionID: "different-native-session" },
        ])
          expect(await archives.retainedMessages({ ...current, ...mismatch })).toBeUndefined();

        const next = await createCodingContexts(f.database)(f.changeID, f.userID, uid(), null, {
          turn: { id: turn.id },
          messages: [],
          messagesAvailable: false,
        });
        const [context] = await f.database.client<{ id: string }[]>`
        SELECT el->>'id' AS id FROM kabiro.ticket_conversation, jsonb_array_elements(contexts) AS el
        WHERE id=${conversationID} AND (el->>'original')::boolean`;
        if (!context) throw new Error("Owned archived context missing");
        const history = await archives.retainedMessages(context.id);
        expect(history?.messagesAvailable).toBe(true);
        expect(history?.messages).toEqual(expectedMessages);
        expect(await archives.retainedMessages(next)).toBeUndefined();
        expect(await archives.retainedMessages(current)).toBeUndefined();
        expect(await archives.retainedMessages(uid())).toBeUndefined();
        expect(listCalls).toBe(1);
      },
    ),
  60_000,
);
