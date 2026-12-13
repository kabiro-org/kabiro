import { describe, expect, test } from "bun:test";
import { createChangeAdmission } from "../../apps/kabiro/src/agents/agent/change-admission";
import type { AgentTurnRecord } from "../../apps/kabiro/src/agents/agent/turn-record";
import { appendConversationEntry } from "../../apps/kabiro/src/agents/conversations/store";
import { createProjectAgentController } from "../../apps/kabiro/src/agents/orchestrator/controller";
import { admittedTicketContext } from "../../apps/kabiro/src/agents/orchestrator/ticket-context";
import { persistProjectOutput } from "../../apps/kabiro/src/agents/orchestrator/turn-publication";
import { createChangeController } from "../../apps/kabiro/src/coding/change/controller";
import { createTicketDocumentController } from "../../apps/kabiro/src/coding/change/document";
import { createPlanningService } from "../../apps/kabiro/src/planning/board/service";
import { fixture } from "../fixtures/change-agent-turns";
import { envForgejoClient } from "../fixtures/forge";
import { withMockHttpServer, withOwnedResource } from "../fixtures/integration-helpers";
import { eventually, kabiroProcess } from "../fixtures/kabiro-process";
import { withEnv } from "../fixtures/substrate";

const uid = () => crypto.randomUUID();
type Db = ReturnType<Awaited<ReturnType<typeof kabiroProcess>>["connect"]>;

const withDb = <T>(run: (db: Db) => Promise<T>, endOptions?: Parameters<Db["client"]["end"]>[0]) =>
  withOwnedResource(kabiroProcess, async (host) => {
    const db = host.connect();
    try {
      return await run(db);
    } finally {
      await db.client.end(endOptions);
    }
  });

describe("requirements direct", () => {
  test.each([false, true])(
    "contributor commissions manual Requirements (fromIdeas=%s) without planning AI and starts Build",
    (fromIdeas) => {
      const branches = new Set(["main"]);
      const head = "a".repeat(40);
      let creates = 0;
      const ready: string[] = [];
      return withDb(
        (database) =>
          withMockHttpServer(
            async (request) => {
              const path = new URL(request.url).pathname;
              if (path === "/api/v1/repos/owned/manual")
                return Response.json({
                  owner: { login: "owned" },
                  name: "manual",
                  default_branch: "main",
                });
              if (path.endsWith("/branches") && request.method === "POST") {
                const body = (await request.json()) as { new_branch_name: string };
                creates++;
                branches.add(body.new_branch_name);
                return Response.json({ name: body.new_branch_name, commit: { id: head } });
              }
              const branch = decodeURIComponent(path.split("/branches/")[1] ?? "");
              return branches.has(branch)
                ? Response.json({ name: branch, commit: { id: head } })
                : new Response(null, { status: 404 });
            },
            async ({ url }) => {
              const owned = await fixture(undefined, undefined, database);
              await database.client`UPDATE kabiro.project_membership SET role='product-contributor' WHERE project_id=${owned.projectID} AND user_id=${owned.userID}`;
              await database.client`UPDATE kabiro.project SET repository_url=${`${url}/owned/manual.git`} WHERE id=${owned.projectID}`;

              const planning = createProjectAgentController(database);
              const board = createPlanningService(database);
              const ticketID = uid();
              await board.createTicket(owned.userID, {
                id: ticketID,
                projectId: owned.projectID,
                title: "Manual change",
                description: "Settled requirements.",
                state: fromIdeas ? "inbox" : "ready",
              });
              if (fromIdeas)
                await board.moveTicket(owned.userID, {
                  projectId: owned.projectID,
                  ticketId: ticketID,
                  state: "ready",
                  expectedVersion: 1,
                });

              expect(await planning.get(owned.projectID, ticketID, owned.userID)).toBeNull();
              expect(
                await database.client`SELECT id FROM kabiro.agent_turn WHERE ticket_id=${ticketID}`,
              ).toHaveLength(0);

              const documentID = uid();
              const requirement = {
                summary: "A manual change with observable behavior.",
                acceptanceCriteria: [
                  "Intended result is visible.",
                  "Invalid value returns a clear error.",
                ],
                nonGoals: ["No unrelated changes."],
              };
              const saved = await createTicketDocumentController(database).save(
                ticketID,
                owned.userID,
                {
                  commandId: documentID,
                  expectedVersion: fromIdeas ? 2 : 1,
                  expectedDocumentId: null,
                  requirementRevisionId: null,
                  title: "Manual change",
                  description: "Settled requirements.",
                  requirement,
                },
              );
              const revisionID = saved.requirementRevisionId;
              if (!revisionID) throw new Error("Saved requirement revision ID missing");
              expect(revisionID).not.toBe(documentID);
              expect(
                await database.client`SELECT id FROM kabiro.agent_turn WHERE ticket_id=${ticketID}`,
              ).toHaveLength(0);

              await withEnv(
                {
                  KABIRO_FORGEJO_API_URL: `${url}/api/v1/`,
                  KABIRO_FORGEJO_TOKEN: "owned-unused-token",
                  KABIRO_FORGEJO_OWNER: "owned",
                },
                async () => {
                  const coding = createChangeAdmission(database, "owned-coding-model");
                  const changes = createChangeController(
                    database,
                    { stop: async () => null },
                    async (id) => void ready.push(id),
                    async () => {},
                    envForgejoClient(),
                  );
                  const commandID = uid();
                  const commission = {
                    commandID,
                    revisionID,
                    admitBuild: (sql: Parameters<typeof coding.admitIn>[0], changeID: string) =>
                      coding.admitIn(sql, changeID, owned.userID, {
                        kind: "change-start",
                        commandId: commandID,
                      }),
                  };
                  const change = await changes.start(ticketID, owned.userID, commission);
                  if (!change) throw new Error("Manual implementation was not admitted");
                  await changes.start(ticketID, owned.userID, commission);
                  await eventually(
                    () => changes.get(change.id),
                    (v) => v?.state === "active" && ready.includes(change.id),
                    "Owned branch did not settle",
                  );
                  const turns = await database.client<
                    { mode: string; kind: string; revision: string; prompt: string }[]
                  >`
                    SELECT authority->>'mode' AS mode,input->>'kind' AS kind,
                      authority->>'requirementRevisionId' AS revision,meta->>'codingPromptText' AS prompt
                    FROM kabiro.agent_turn WHERE ticket_id=${ticketID} AND coding_prompt_id IS NOT NULL`;
                  expect(turns).toHaveLength(1);
                  expect(turns[0]).toMatchObject({
                    mode: "build",
                    kind: "change-start",
                    revision: revisionID,
                  });
                  expect(turns[0]?.prompt).toContain(requirement.acceptanceCriteria[1]);
                  expect(creates).toBe(1);
                  expect(
                    await database.client`SELECT approved_requirement_revision_id FROM kabiro.ticket WHERE id=${ticketID} AND approved_requirement_revision_id=${revisionID} AND requirement_approved_by=${owned.userID}`,
                  ).toHaveLength(1);
                },
              );
            },
          ),
        { timeout: 0 },
      );
    },
    60_000,
  );
});

describe("requirements proposal", () => {
  test(
    "AI requirements stage a proposal; confirmation is atomic, version-checked, concurrent-safe, and rejects outsiders",
    () =>
      withDb(async (db) => {
        const owned = await fixture(undefined, undefined, db);
        const documents = createTicketDocumentController(db);
        const [ticketID, conversationID, commandID] = [uid(), uid(), uid()];
        await db.client`INSERT INTO kabiro.ticket(id,project_id,title,description,state,created_by) VALUES (${ticketID},${owned.projectID},'Original title','Human intent','ready',${owned.userID})`;
        await db.client`INSERT INTO kabiro.ticket_conversation(id,project_id,ticket_id,mode,created_by) VALUES (${conversationID},${owned.projectID},${ticketID},'plan',${owned.userID})`;

        const turn: AgentTurnRecord = {
          id: uid(),
          commandId: commandID,
          state: "running",
          ownerToken: null,
          ownerExpiresAt: null,
          outcomeSummary: null,
          command: {
            kind: "project-message",
            commandId: commandID,
            conversationId: conversationID,
            projectId: owned.projectID,
            ticketId: ticketID,
            createdBy: owned.userID,
            text: "Elaborate this Ticket",
            intent: "requirements-interview",
          },
          authority: {
            mode: "plan",
            modelId: "owned-model",
            conversationVersion: 1,
            skillRevisionIds: [],
            requiredSkillRevisionIds: [],
          },
        };
        const output = {
          kind: "requirement" as const,
          message: "Requirements are ready for confirmation.",
          ticket: { title: "Proposed title", description: "Proposed description" },
          requirement: {
            summary: "A specific outcome",
            acceptanceCriteria: ["A user can observe the outcome"],
            nonGoals: [],
          },
          citations: [],
        };
        await db.client.begin(async (sql) => {
          const ticketContext = await admittedTicketContext(sql, owned.projectID, ticketID);
          await appendConversationEntry(sql, conversationID, {
            kind: "user-message",
            actor: "user",
            mode: "plan",
            body: "Elaborate this Ticket",
            payload: { commandId: commandID, ticketContext },
            citations: [],
            inReplyToEntryId: null,
            requirementRevisionId: null,
          });
          await persistProjectOutput(sql, turn, output);
        });

        const [before] = await db.client`
        SELECT title,(SELECT count(*)::int FROM kabiro.ticket_revision WHERE ticket_id=${ticketID} AND kind='requirement') AS revisions
        FROM kabiro.ticket WHERE id=${ticketID}`;
        expect(before).toEqual({ title: "Original title", revisions: 0 });

        const [proposal] = await db.client<
          Array<{ id: string }>
        >`SELECT id FROM kabiro.conversation_entry WHERE conversation_id=${conversationID} AND kind='requirement'`;
        if (!proposal) throw new Error("Missing staged proposal");

        const confirmInput = {
          commandId: uid(),
          expectedVersion: 1,
          expectedDocumentId: null,
          requirementRevisionId: null,
          proposalEntryId: proposal.id,
          title: "Human-edited outcome",
          description: "Human-reviewed proposal",
          requirement: output.requirement,
        };
        const confirmed = await documents.save(ticketID, owned.userID, confirmInput);
        expect(await documents.save(ticketID, owned.userID, confirmInput)).toEqual(confirmed);
        const [accepted] = await db.client`
        SELECT ticket.title,
          (SELECT count(*)::int FROM kabiro.ticket_revision WHERE ticket_id=${ticketID} AND kind='requirement') AS revisions,
          document.author_kind AS "authorKind"
        FROM kabiro.ticket ticket
        JOIN kabiro.ticket_revision document ON document.ticket_id=ticket.id AND document.kind='document' WHERE ticket.id=${ticketID}`;
        expect(accepted).toEqual({ title: confirmInput.title, revisions: 1, authorKind: "ai" });

        await expect(
          documents.save(ticketID, owned.userID, {
            ...confirmInput,
            proposalEntryId: undefined,
            commandId: uid(),
            expectedVersion: 1,
            expectedDocumentId: confirmInput.commandId,
            requirementRevisionId: confirmed.requirementRevisionId,
          }),
        ).rejects.toThrow("changed elsewhere");

        const writes = await Promise.allSettled(
          ["Human A", "Human B"].map((title) =>
            documents.save(ticketID, owned.userID, {
              commandId: uid(),
              expectedVersion: 2,
              expectedDocumentId: confirmInput.commandId,
              requirementRevisionId: confirmed.requirementRevisionId,
              title,
              description: "Concurrent edit",
              requirement: output.requirement,
            }),
          ),
        );
        expect(writes.map((w) => w.status).sort()).toEqual(["fulfilled", "rejected"]);

        const stranger = uid();
        await db.client`INSERT INTO auth."user"(id,name,email,email_verified) VALUES(${stranger},'Stranger',${`stranger-${stranger}@example.invalid`},true)`;
        await expect(
          documents.save(ticketID, stranger, {
            ...confirmInput,
            commandId: uid(),
            expectedVersion: 3,
          }),
        ).rejects.toThrow("not found");
        expect(
          await db.client`SELECT id FROM kabiro.ticket WHERE id=${ticketID} AND approved_requirement_revision_id IS NOT NULL`,
        ).toHaveLength(0);
      }),
    60_000,
  );
});

describe("requirements rounds", () => {
  test("Requirements entry triggers no unsolicited AI; Interview advances rounds locally and rejects superseded answers", () => {
    let requests = 0;
    const output = {
      kind: "round",
      message: "Two open decisions",
      questions: [
        {
          type: "single-select" as const,
          prompt: "Who uses this?",
          allowCustom: true,
          options: [
            {
              id: "contributors",
              label: "Product contributors",
              description: "Define requirements.",
            },
            { id: "developers", label: "Developers", description: "Implement requirements." },
          ],
        },
        {
          type: "single-select" as const,
          prompt: "What outcome matters?",
          allowCustom: true,
          options: [
            { id: "clarity", label: "Clear requirements", description: "Explicit intent." },
            { id: "speed", label: "Faster implementation", description: "Less time spent." },
          ],
        },
      ],
      citations: [],
    };
    return withDb((db) =>
      withMockHttpServer(
        async (request) => {
          const input = (await request.json()) as { stream?: boolean };
          requests++;
          const content = JSON.stringify({ output });
          const base = { id: "owned-round", created: 1, model: "owned-round-model" };
          if (!input.stream)
            return Response.json({
              ...base,
              object: "chat.completion",
              choices: [
                { index: 0, message: { role: "assistant", content }, finish_reason: "stop" },
              ],
            });
          const sse = (delta: object, finish_reason: string | null) =>
            `data: ${JSON.stringify({ ...base, object: "chat.completion.chunk", choices: [{ index: 0, delta, finish_reason }] })}\n\n`;
          return new Response(
            `${sse({ role: "assistant", content }, null)}${sse({}, "stop")}data: [DONE]\n\n`,
            { headers: { "content-type": "text/event-stream" } },
          );
        },
        ({ url }) =>
          withEnv(
            {
              KABIRO_PLANNING_MODEL_BASE_URL: `${url}/v1`,
              KABIRO_PLANNING_MODEL_API_KEY: "owned-test-token",
              KABIRO_PROJECT_AGENT_MODEL: "owned-round-model",
            },
            async () => {
              const owned = await fixture(undefined, undefined, db);
              const planning = createPlanningService(db);
              const ticketID = uid();
              const args = {
                id: ticketID,
                projectId: owned.projectID,
                title: "An idea",
                description: "",
                state: "ready" as const,
              };
              await Promise.all([
                planning.createTicket(owned.userID, args),
                planning.createTicket(owned.userID, args),
              ]);
              expect(
                await db.client`SELECT id FROM kabiro.ticket WHERE id=${ticketID}`,
              ).toHaveLength(1);
              await expect(
                planning.createTicket(owned.userID, { ...args, title: "Different" }),
              ).rejects.toThrow("different content");

              const controller = createProjectAgentController(db);
              await controller.recover();
              expect([
                requests,
                await controller.get(owned.projectID, ticketID, owned.userID),
              ]).toEqual([0, null]);

              const interviewID = uid();
              for (let i = 0; i < 2; i++)
                await controller.message(
                  owned.projectID,
                  ticketID,
                  "Start interview.",
                  owned.userID,
                  interviewID,
                  "requirements-interview",
                );
              const first = await eventually(
                () => controller.get(owned.projectID, ticketID, owned.userID),
                (v) =>
                  v?.turn?.state === "completed" && v.entries.some((e) => e.kind === "question"),
                "Round did not complete",
              );
              const q1 = first?.entries.find((e) => e.kind === "question");
              if (!q1) throw new Error("No first question");
              expect(requests).toBe(1);

              const answerID = uid();
              const answer = { selectedOptionIds: ["contributors"], customText: "" };
              const second = await controller.answer(
                owned.projectID,
                ticketID,
                q1.id,
                answer,
                owned.userID,
                answerID,
              );
              await controller.answer(
                owned.projectID,
                ticketID,
                q1.id,
                answer,
                owned.userID,
                answerID,
              );
              expect([
                second?.entries.filter((e) => e.kind === "question").length,
                requests,
              ]).toEqual([2, 1]);

              const q2 = second?.entries.filter((e) => e.kind === "question").at(-1);
              if (!q2) throw new Error("Missing next question");
              await controller.message(
                owned.projectID,
                ticketID,
                "Change direction: internal-only",
                owned.userID,
                uid(),
              );
              await expect(
                controller.answer(
                  owned.projectID,
                  ticketID,
                  q2.id,
                  { selectedOptionIds: [], customText: "Any" },
                  owned.userID,
                  uid(),
                ),
              ).rejects.toThrow("direction changed");
              expect(requests).toBe(2);
            },
          ),
      ),
    );
  }, 60_000);
});
