import { describe, expect, test } from "bun:test";
import { createChangeAdmission } from "../../apps/kabiro/src/agents/agent/change-admission";
import { createProjectAgentController } from "../../apps/kabiro/src/agents/orchestrator/controller";
import { createChangeController } from "../../apps/kabiro/src/coding/change/controller";
import { createTicketDocumentController } from "../../apps/kabiro/src/coding/change/document";
import { createPlanningService } from "../../apps/kabiro/src/planning/board/service";
import { fixture } from "../fixtures/change-agent-turns";
import { envForgejoClient } from "../fixtures/forge";
import {
  chatCompletionResponse,
  seedUser,
  sha,
  uid,
  withEnv,
  withMockHttpServer,
  withTestDb,
} from "../fixtures/integration-helpers";
import { eventually } from "../fixtures/kabiro-process";
import { seedStagedRequirementProposal } from "../fixtures/technical-planning";

describe("requirements", () => {
  test.each([false, true])(
    "contributor commissions manual Requirements (fromIdeas=%s) without planning AI and starts Build",
    (fromIdeas) => {
      const branches = new Set(["main"]);
      const head = sha("a");
      let creates = 0;
      const ready: string[] = [];
      return withTestDb(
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
              try {
                await database.client`UPDATE kabiro.project_membership SET role='product-contributor' WHERE project_id=${owned.projectID} AND user_id=${owned.userID}`;
                await database.client`UPDATE kabiro.project SET repository_url=${`${url}/owned/manual.git`} WHERE id=${owned.projectID}`;
                const board = createPlanningService(database);
                const ticketID = uid();
                await board.createTicket(owned.userID, {
                  id: ticketID,
                  projectId: owned.projectID,
                  title: "Manual change",
                  description: "Settled.",
                  state: fromIdeas ? "inbox" : "ready",
                });
                if (fromIdeas)
                  await board.moveTicket(owned.userID, {
                    projectId: owned.projectID,
                    ticketId: ticketID,
                    state: "ready",
                    expectedVersion: 1,
                  });
                expect(
                  await createProjectAgentController(database).get(
                    owned.projectID,
                    ticketID,
                    owned.userID,
                  ),
                ).toBeNull();
                expect(
                  await database.client`SELECT id FROM kabiro.agent_turn WHERE ticket_id=${ticketID}`,
                ).toHaveLength(0);

                const documentID = uid();
                const requirement = {
                  summary: "Manual change.",
                  acceptanceCriteria: ["Result visible.", "Invalid value errors."],
                  nonGoals: [],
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
                    description: "Settled.",
                    requirement,
                  },
                );
                const revisionID = saved.requirementRevisionId;
                if (!revisionID) throw new Error("Saved revision missing");
                expect(revisionID).toBe(documentID);
                expect(
                  await database.client`SELECT id FROM kabiro.agent_turn WHERE ticket_id=${ticketID}`,
                ).toHaveLength(0);

                await withEnv(
                  {
                    KABIRO_FORGEJO_API_URL: `${url}/api/v1/`,
                    KABIRO_FORGEJO_TOKEN: "tok",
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
                    if (!change) throw new Error("Not admitted");
                    await changes.start(ticketID, owned.userID, commission);
                    await eventually(
                      () => changes.get(change.id),
                      (v) => v?.state === "active" && ready.includes(change.id),
                      "Branch did not settle",
                    );
                    const turns = await database.client<
                      { mode: string; kind: string; revision: string; prompt: string }[]
                    >`
                    SELECT authority->>'mode' AS mode,input->>'kind' AS kind,authority->>'requirementRevisionId' AS revision,meta->>'codingPromptText' AS prompt
                    FROM kabiro.agent_turn WHERE ticket_id=${ticketID} AND coding_prompt_id IS NOT NULL`;
                    expect([turns.length, creates]).toEqual([1, 1]);
                    expect(turns[0]).toMatchObject({
                      mode: "build",
                      kind: "change-start",
                      revision: revisionID,
                    });
                    expect(turns[0]?.prompt).toContain(requirement.acceptanceCriteria[1]);
                    expect(
                      await database.client`SELECT approved_requirement_revision_id FROM kabiro.ticket WHERE id=${ticketID} AND approved_requirement_revision_id=${revisionID} AND requirement_approved_by=${owned.userID}`,
                    ).toHaveLength(1);
                  },
                );
              } finally {
                owned.restoreEnvironment();
              }
            },
          ),
        { endTimeout: 0 },
      );
    },
    60_000,
  );

  test("AI proposals confirm atomically with CAS/concurrency checks, and Interview rounds advance locally without unsolicited AI", () => {
    let requests = 0;
    const roundOutput = {
      kind: "round",
      message: "Two open decisions",
      questions: [
        {
          type: "single-select" as const,
          prompt: "Who uses this?",
          allowCustom: true,
          options: [
            { id: "contributors", label: "Contributors", description: "Define." },
            { id: "developers", label: "Developers", description: "Implement." },
          ],
        },
        {
          type: "single-select" as const,
          prompt: "What matters?",
          allowCustom: true,
          options: [
            { id: "clarity", label: "Clarity", description: "Explicit." },
            { id: "speed", label: "Speed", description: "Fast." },
          ],
        },
      ],
      citations: [],
    };
    return withTestDb((db) =>
      withMockHttpServer(
        async (request) => {
          const input = (await request.json()) as { stream?: boolean };
          requests++;
          return chatCompletionResponse(
            input.stream,
            { id: "owned-round", created: 1, model: "owned-round-model" },
            { content: JSON.stringify({ output: roundOutput }) },
          );
        },
        ({ url }) =>
          withEnv(
            {
              KABIRO_PLANNING_MODEL_BASE_URL: `${url}/v1`,
              KABIRO_PLANNING_MODEL_API_KEY: "tok",
              KABIRO_PROJECT_AGENT_MODEL: "owned-round-model",
            },
            async () => {
              const owned = await fixture(undefined, undefined, db);
              try {
                // 1. Staged AI requirement proposal confirmation: atomic, CAS-checked, concurrent-safe, outsider-rejected.
                const documents = createTicketDocumentController(db);
                const propTicketID = uid();
                await db.client`INSERT INTO kabiro.ticket(id,project_id,title,description,state,created_by) VALUES (${propTicketID},${owned.projectID},'Original title','Human intent','ready',${owned.userID})`;
                const propOut = {
                  kind: "requirement" as const,
                  message: "Ready.",
                  ticket: { title: "Proposed", description: "Proposed desc" },
                  requirement: {
                    summary: "Outcome",
                    acceptanceCriteria: ["Observable"],
                    nonGoals: [],
                  },
                  citations: [],
                };
                const { proposal } = await seedStagedRequirementProposal(db, {
                  projectId: owned.projectID,
                  ticketId: propTicketID,
                  userId: owned.userID,
                  intent: "requirements-interview",
                  text: "Elaborate",
                  output: propOut,
                });
                expect(
                  (
                    await db.client`SELECT title,(SELECT count(*)::int FROM kabiro.ticket_revision WHERE ticket_id=${propTicketID} AND kind='requirement') AS revisions FROM kabiro.ticket WHERE id=${propTicketID}`
                  )[0],
                ).toEqual({ title: "Original title", revisions: 0 });
                const confirmIn = {
                  commandId: uid(),
                  expectedVersion: 1,
                  expectedDocumentId: null,
                  requirementRevisionId: null,
                  proposalEntryId: proposal.id,
                  title: "Human-edited",
                  description: "Reviewed",
                  requirement: propOut.requirement,
                };
                const confirmed = await documents.save(propTicketID, owned.userID, confirmIn);
                await expect(
                  documents.save(propTicketID, owned.userID, confirmIn),
                ).rejects.toMatchObject({ code: "conflict" });
                expect(
                  (
                    await db.client`SELECT t.title,(SELECT count(*)::int FROM kabiro.ticket_revision WHERE ticket_id=${propTicketID} AND kind='requirement') AS revisions,d.author_kind AS "authorKind" FROM kabiro.ticket t JOIN kabiro.ticket_revision d ON d.ticket_id=t.id AND d.kind IN ('requirement','document') WHERE t.id=${propTicketID}`
                  )[0],
                ).toEqual({ title: "Human-edited", revisions: 1, authorKind: "ai" });
                await expect(
                  documents.save(propTicketID, owned.userID, {
                    ...confirmIn,
                    proposalEntryId: undefined,
                    commandId: uid(),
                    expectedVersion: 1,
                    expectedDocumentId: confirmIn.commandId,
                    requirementRevisionId: confirmed.requirementRevisionId,
                  }),
                ).rejects.toThrow("changed elsewhere");
                const writes = await Promise.allSettled(
                  ["Human A", "Human B"].map((title) =>
                    documents.save(propTicketID, owned.userID, {
                      commandId: uid(),
                      expectedVersion: 2,
                      expectedDocumentId: confirmIn.commandId,
                      requirementRevisionId: confirmed.requirementRevisionId,
                      title,
                      description: "Concurrent",
                      requirement: propOut.requirement,
                    }),
                  ),
                );
                expect(writes.map((w) => w.status).sort()).toEqual(["fulfilled", "rejected"]);
                const stranger = await seedUser(db.client, { name: "Stranger" });
                await expect(
                  documents.save(propTicketID, stranger, {
                    ...confirmIn,
                    commandId: uid(),
                    expectedVersion: 3,
                  }),
                ).rejects.toThrow("not found");
                expect(
                  await db.client`SELECT id FROM kabiro.ticket WHERE id=${propTicketID} AND approved_requirement_revision_id IS NOT NULL`,
                ).toHaveLength(0);

                // 2. Requirements entry triggers no unsolicited AI; Interview rounds advance locally and reject superseded answers.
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
                  await controller.message({
                    projectId: owned.projectID,
                    ticketId: ticketID,
                    text: "Start interview.",
                    userId: owned.userID,
                    commandId: interviewID,
                    intent: "requirements-interview",
                  });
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
                const second = await controller.answer({
                  projectId: owned.projectID,
                  ticketId: ticketID,
                  questionEntryId: q1.id,
                  answer,
                  userId: owned.userID,
                  commandId: answerID,
                });
                await controller.answer({
                  projectId: owned.projectID,
                  ticketId: ticketID,
                  questionEntryId: q1.id,
                  answer,
                  userId: owned.userID,
                  commandId: answerID,
                });
                expect([
                  second?.entries.filter((e) => e.kind === "question").length,
                  requests,
                ]).toEqual([2, 1]);

                const q2 = second?.entries.filter((e) => e.kind === "question").at(-1);
                if (!q2) throw new Error("Missing next question");
                await controller.message({
                  projectId: owned.projectID,
                  ticketId: ticketID,
                  text: "Change direction",
                  userId: owned.userID,
                  commandId: uid(),
                });
                await expect(
                  controller.answer({
                    projectId: owned.projectID,
                    ticketId: ticketID,
                    questionEntryId: q2.id,
                    answer: { selectedOptionIds: [], customText: "Any" },
                    userId: owned.userID,
                    commandId: uid(),
                  }),
                ).rejects.toThrow("direction changed");
                expect(requests).toBe(2);
              } finally {
                owned.restoreEnvironment();
              }
            },
          ),
      ),
    );
  }, 60_000);
});
