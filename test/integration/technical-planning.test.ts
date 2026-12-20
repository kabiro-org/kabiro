import { describe, expect, test } from "bun:test";
import { technicalPlanningBaseInput } from "#domain/requirement";
import { createChangeAdmission } from "../../apps/kabiro/src/agents/agent/change-admission";
import { createProjectAgentController } from "../../apps/kabiro/src/agents/orchestrator/controller";
import { createChangeController } from "../../apps/kabiro/src/coding/change/controller";
import { createTicketDocumentController } from "../../apps/kabiro/src/coding/change/document";
import { createTicketService } from "../../apps/kabiro/src/coding/change/service";
import { codeReadInput } from "../../apps/kabiro/src/planning/knowledge/contracts";
import {
  saveTechnicalDesignIn,
  technicalPlanningOutstandingIn,
} from "../../apps/kabiro/src/planning/technical-design/store";
import { fixture } from "../fixtures/change-agent-turns";
import { envForgejoClient } from "../fixtures/forge";
import {
  chatCompletionResponse,
  seedTicket,
  sha,
  type TestDb,
  uid,
  withEnv,
  withMockHttpServer,
  withTestDb,
} from "../fixtures/integration-helpers";
import {
  planningDesign,
  planningProduct,
  seedStagedRequirementProposal,
} from "../fixtures/technical-planning";
import { fixtureValue } from "../fixtures/value";

const must = <T>(v: T | undefined | null, label = "fixture") => fixtureValue(v, label);
const unused = async () => {
  throw new Error("Starts no Build or inference.");
};
const readOnlySvc = (db: TestDb, documents: ReturnType<typeof createTicketDocumentController>) =>
  createTicketService({
    database: db,
    documents,
    trash: { trash: unused, restore: unused },
    changes: { start: unused },
    agent: { admitStartIn: unused },
  });
const saveProduct = (
  docs: ReturnType<typeof createTicketDocumentController>,
  tid: string,
  u: string,
  extra: Partial<Parameters<typeof docs.save>[2]> = {},
) =>
  docs.save(tid, u, {
    commandId: uid(),
    expectedVersion: 1,
    expectedDocumentId: null,
    requirementRevisionId: null,
    title: "Export invoices",
    description: "",
    requirement: planningProduct,
    ...extra,
  });

describe("technical planning", () => {
  test("technical revisions, full Planning confirmation, Implement freeze, and source-grounded controller recovery", () => {
    const [commitSha, head] = [sha("a"), sha("b")];
    const details =
      "Observed failure in test/invoices.test.ts:42: expected 200, received 502. Use reference commit 1234567890abcdef1234567890abcdef12345678.";
    const groundedContent = {
      context: "Setup requires private references.",
      proposedChanges: "Keep normal setup separate.",
      decisions: ["Preserve verification assertions."],
      assumptions: [],
      risks: [],
      validation: [{ criterion: 1, check: "Run setup without private repo access." }],
    };
    let [requests, reads] = [0, 0];
    let projectId = "";

    return withTestDb((db) =>
      withMockHttpServer(
        async (req) => {
          const path = new URL(req.url).pathname;
          if (path.endsWith("/repos/owned/planning"))
            return Response.json({
              owner: { login: "owned" },
              name: "planning",
              default_branch: "main",
            });
          if (path.endsWith("/branches/main"))
            return Response.json({ name: "main", commit: { id: head } });
          if (path === "/v1/chat/completions") {
            const body = (await req.json()) as { stream?: boolean };
            requests++;
            const discovering = requests === 1;
            return chatCompletionResponse(
              body.stream,
              { id: `owned-planning-${requests}`, created: 1, model: "owned-planning" },
              discovering || requests === 2
                ? {
                    toolCalls: [
                      {
                        id: "read-owned-setup",
                        type: "function",
                        function: {
                          name: discovering ? "findCode" : "readCode",
                          arguments: JSON.stringify(
                            discovering
                              ? { query: "tools/setup.mjs" }
                              : { path: "tools/setup.mjs", commitSha, startLine: 1, lineCount: 20 },
                          ),
                        },
                      },
                    ],
                  }
                : {
                    content: JSON.stringify({
                      output: {
                        kind: "technical-design",
                        message: "Preserves check boundaries.",
                        design: groundedContent,
                        citations: [
                          {
                            source: "code",
                            id: projectId,
                            label: "Setup helper",
                            path: "tools/setup.mjs",
                            commitSha,
                            reference: 1,
                          },
                        ],
                      },
                    }),
                  },
            );
          }
          return new Response(null, { status: 404 });
        },
        async ({ url }) => {
          const o = await fixture(undefined, undefined, db);
          projectId = o.projectID;
          const controllers: ReturnType<typeof createProjectAgentController>[] = [];
          try {
            await db.client`UPDATE kabiro.project SET repository_url=${`${url}/owned/planning.git`} WHERE id=${o.projectID}`;

            // 1. Technical revisions: immutable, idempotent, human-editable, developer-only, invalidated by scope edit.
            const tid1 = await seedTicket(db.client, o.projectID, o.userID, {
              title: "Export invoices",
              state: "ready",
            });
            const docs = createTicketDocumentController(db);
            const prod = await saveProduct(docs, tid1, o.userID);
            const id = uid();
            const base = {
              requirementRevisionId: must(prod.requirementRevisionId),
              documentId: prod.id,
              previousDesignId: null,
              sourceCommit: commitSha,
            };
            const input = {
              id,
              ticketID: tid1,
              userID: o.userID,
              base,
              content: planningDesign,
              citations: [
                {
                  source: "code" as const,
                  id: o.projectID,
                  label: "Invoices",
                  path: "src/invoices.ts",
                  commitSha,
                },
              ],
            };
            for (let i = 0; i < 2; i++)
              await db.db.transaction((tx) => saveTechnicalDesignIn(tx, input));
            expect(
              await db.client`SELECT id FROM kabiro.ticket_revision WHERE ticket_id=${tid1} AND kind='technical_design'`,
            ).toHaveLength(1);

            const svc = readOnlySvc(db, docs);
            expect((await svc.detail(o.userID, tid1)).technicalDesigns?.[0]?.content).toEqual(
              planningDesign,
            );
            const editID = uid();
            const edited = { ...planningDesign, risks: [...planningDesign.risks, "Updated risk."] };
            expect(
              await svc.saveTechnicalDesign(o.userID, tid1, {
                commandId: editID,
                expectedRevisionId: id,
                content: edited,
              }),
            ).toEqual({ id: editID });
            const history = await svc.detail(o.userID, tid1);
            expect(history.technicalDesigns?.map((d) => d.id)).toEqual([editID, id]);
            expect(history.technicalDesigns?.[0]).toMatchObject({
              requirementRevisionId: prod.requirementRevisionId,
              sourceCommit: commitSha,
              content: edited,
              citations: input.citations,
              approved: false,
              authorKind: "human",
            });
            expect(history.technicalDesigns?.[0]?.createdAt).toMatch(/^\d{4}-\d{2}-\d{2}T.*Z$/);
            await expect(
              svc.saveTechnicalDesign(o.userID, o.ticketID, {
                commandId: uid(),
                expectedRevisionId: editID,
                content: edited,
              }),
            ).rejects.toThrow("unavailable");

            await db.client`UPDATE kabiro.project_membership SET role='product-contributor' WHERE project_id=${o.projectID} AND user_id=${o.userID}`;
            expect(await svc.detail(o.userID, tid1)).toMatchObject({
              technicalDesignPresent: true,
              technicalDesigns: [],
            });
            await expect(
              svc.saveTechnicalDesign(o.userID, tid1, {
                commandId: uid(),
                expectedRevisionId: id,
                content: planningDesign,
              }),
            ).rejects.toThrow();

            await db.client`UPDATE kabiro.project_membership SET role='developer' WHERE project_id=${o.projectID} AND user_id=${o.userID}`;
            const changed = await saveProduct(docs, tid1, o.userID, {
              expectedVersion: prod.ticketVersion,
              expectedDocumentId: prod.id,
              requirementRevisionId: prod.requirementRevisionId,
              requirement: { ...planningProduct, summary: "Different scope" },
            });
            expect(changed.requirementRevisionId).not.toBe(prod.requirementRevisionId);
            await expect(
              db.db.transaction((tx) =>
                saveTechnicalDesignIn(tx, {
                  ...input,
                  id: uid(),
                  base: { ...base, previousDesignId: id },
                }),
              ),
            ).rejects.toThrow("Ticket changed");
            expect(
              await db.client`SELECT approved_requirement_revision_id FROM kabiro.ticket WHERE id=${tid1} AND approved_requirement_revision_id IS NOT NULL`,
            ).toHaveLength(0);

            // 2. Full Planning confirmation admits one technical task against pinned source & Implement freezes design.
            const tid2 = await seedTicket(db.client, o.projectID, o.userID, {
              title: "Export invoices",
              description: details,
              state: "ready",
            });
            const { proposal } = await seedStagedRequirementProposal(db, {
              projectId: o.projectID,
              ticketId: tid2,
              userId: o.userID,
              intent: "full-planning",
              text: "Plan",
              sourceCommit: commitSha,
              output: {
                kind: "requirement",
                message: "Confirm.",
                ticket: { title: "Export invoices", description: "Short summary." },
                requirement: planningProduct,
                citations: [],
              },
            });
            expect(proposal.payload.ticket.description).toBe(details);

            const ctrl = createProjectAgentController(db);
            controllers.push(ctrl);
            const techDocs = createTicketDocumentController(db, (sql, inp) =>
              ctrl.admitTechnicalIn(sql, inp),
            );
            const confirmInput = {
              commandId: uid(),
              expectedVersion: 1,
              expectedDocumentId: null,
              requirementRevisionId: null,
              proposalEntryId: proposal.id,
              title: "Export invoices",
              description: proposal.payload.ticket.description,
              requirement: planningProduct,
            };
            const confirmed = await techDocs.save(tid2, o.userID, confirmInput);
            await expect(techDocs.save(tid2, o.userID, confirmInput)).rejects.toMatchObject({
              code: "conflict",
            });
            const tasks = await db.client<
              { input: Record<string, unknown>; state: string }[]
            >`SELECT input,state FROM kabiro.agent_turn WHERE ticket_id=${tid2}`;
            expect([tasks.length, tasks[0]?.state]).toEqual([1, "pending"]);
            expect(tasks[0]?.input).toMatchObject({
              intent: "technical-planning",
              sourceCommit: commitSha,
              commandId: confirmInput.commandId,
            });
            const [entry] = await db.client<
              { payload: Record<string, unknown> }[]
            >`SELECT payload FROM kabiro.conversation_entry WHERE payload->>'commandId'=${confirmInput.commandId}`;
            expect(entry?.payload["technicalBase"]).toMatchObject({
              requirementRevisionId: confirmed.requirementRevisionId,
              documentId: confirmed.id,
            });
            expect(entry?.payload["ticketContext"]).toMatchObject({ description: details });
            const outstanding = () =>
              db.db.transaction((tx) =>
                technicalPlanningOutstandingIn(tx, tid2, confirmed.requirementRevisionId),
              );
            expect(await outstanding()).toBe(true);

            const design2ID = uid();
            const techBase = technicalPlanningBaseInput.parse(entry?.payload["technicalBase"]);
            await db.db.transaction((tx) =>
              saveTechnicalDesignIn(tx, {
                id: design2ID,
                ticketID: tid2,
                userID: o.userID,
                base: techBase,
                content: planningDesign,
                citations: [],
              }),
            );
            expect(await outstanding()).toBe(false);
            const manualID = uid();
            await readOnlySvc(db, techDocs).saveTechnicalDesign(o.userID, tid2, {
              commandId: manualID,
              expectedRevisionId: design2ID,
              content: planningDesign,
            });
            expect(
              (
                await db.client`SELECT planning_turn_id AS request,meta->>'sourceCommit' AS source,requirement_revision_id AS revision,previous_revision_id AS previous FROM kabiro.ticket_revision WHERE id=${manualID} AND kind='technical_design'`
              )[0],
            ).toEqual({
              request: techBase.requestId,
              source: commitSha,
              revision: confirmed.requirementRevisionId,
              previous: design2ID,
            });

            await db.client`UPDATE kabiro.agent_turn SET state='completed' WHERE ticket_id=${tid2}`;
            await withEnv(
              {
                KABIRO_FORGEJO_API_URL: `${url}/api/v1`,
                KABIRO_FORGEJO_TOKEN: "owned-token",
                KABIRO_FORGEJO_OWNER: "owned",
                KABIRO_PLANNING_MODEL_BASE_URL: "",
                KABIRO_PLANNING_MODEL_API_KEY: "",
                KABIRO_MODEL_BASE_URL: `${url}/v1`,
                KABIRO_MODEL_API_KEY: "owned-publication-fixture",
                KABIRO_PROJECT_AGENT_MODEL: "owned-planning",
              },
              async () => {
                const changes = createChangeController(
                  db,
                  { stop: async () => null },
                  undefined,
                  undefined,
                  envForgejoClient(),
                );
                const adm = createChangeAdmission(db, "owned-coding-model");
                const startCmd = uid();
                const startIn = {
                  commandID: startCmd,
                  revisionID: must(confirmed.requirementRevisionId),
                  technicalDesignRevisionID: manualID,
                  admitBuild: (sql: Parameters<typeof adm.admitIn>[0], changeID: string) =>
                    adm.admitIn(sql, changeID, o.userID, {
                      kind: "change-start",
                      commandId: startCmd,
                    }),
                };
                const { technicalDesignRevisionID: _d, ...withoutDesign } = startIn;
                await expect(changes.start(tid2, o.userID, withoutDesign)).rejects.toThrow(
                  "current technical design",
                );
                const change = await changes.start(tid2, o.userID, startIn);
                const [scope] = await db.client<{ technicalID: string; prompt: string }[]>`
                  SELECT ticket.approved_technical_design_revision_id AS "technicalID",t.meta->>'codingPromptText' AS prompt FROM kabiro.ticket ticket
                  JOIN kabiro.change c ON c.ticket_id=ticket.id AND c.approved_requirement_revision_id=ticket.approved_requirement_revision_id JOIN kabiro.agent_turn t ON t.change_id=c.id
                  WHERE c.id=${must(change).id} AND t.coding_prompt_id IS NOT NULL`;
                expect([
                  scope?.technicalID,
                  scope?.prompt.includes("Approved technical design:"),
                  scope?.prompt.includes(JSON.stringify(planningDesign.proposedChanges)),
                ]).toEqual([manualID, true, true]);
                await expect(
                  saveProduct(techDocs, tid2, o.userID, {
                    expectedVersion: confirmed.ticketVersion,
                    expectedDocumentId: confirmed.id,
                    requirementRevisionId: confirmed.requirementRevisionId,
                  }),
                ).rejects.toThrow();

                // 3. Real planning controller publishes source-grounded design and recovers idempotently.
                const tid3 = await seedTicket(db.client, o.projectID, o.userID, {
                  title: "Separate private references",
                  state: "ready",
                });
                const product = await saveProduct(docs, tid3, o.userID, {
                  title: "Separate private references",
                  requirement: {
                    summary: "Normal setup works.",
                    acceptanceCriteria: ["No private access."],
                    nonGoals: [],
                  },
                });
                const makeController = () => {
                  const c = createProjectAgentController(db, {
                    codePaths: async () => ({
                      commitSha,
                      paths: ["tools/setup.mjs"],
                      truncated: false,
                    }),
                    code: async (_p, raw) => {
                      reads++;
                      const inp = codeReadInput.parse(raw);
                      expect([inp.commitSha, inp.path]).toEqual([commitSha, "tools/setup.mjs"]);
                      return {
                        ...inp,
                        body: "1: export async function setup() {}",
                        truncated: false,
                        url: `https://forge.test/source/${commitSha}/tools/setup.mjs`,
                      };
                    },
                  });
                  controllers.push(c);
                  return c;
                };
                const planner = makeController();
                const res = await planner.message({
                  projectId: o.projectID,
                  ticketId: tid3,
                  text: "Prepare technical design.",
                  userId: o.userID,
                  commandId: uid(),
                  intent: "technical-planning",
                });
                expect([res?.turn?.state, reads, requests]).toEqual(["completed", 1, 3]);
                const [saved] = await db.client<
                  { canonical: string; commit: string; productID: string }[]
                >`
                  SELECT canonical_content AS canonical,meta->>'sourceCommit' AS commit,requirement_revision_id AS "productID" FROM kabiro.ticket_revision WHERE ticket_id=${tid3} AND kind='technical_design'`;
                expect([
                  JSON.parse(saved?.canonical ?? "null"),
                  saved?.commit,
                  saved?.productID,
                  await db.db.transaction((tx) =>
                    technicalPlanningOutstandingIn(tx, tid3, product.requirementRevisionId),
                  ),
                  (
                    await db.client`SELECT approved_requirement_revision_id FROM kabiro.ticket WHERE id=${tid3} AND approved_requirement_revision_id IS NOT NULL`
                  ).length,
                  (await db.client`SELECT id FROM kabiro.change WHERE ticket_id=${tid3}`).length,
                ]).toEqual([
                  groundedContent,
                  commitSha,
                  product.requirementRevisionId ?? undefined,
                  false,
                  0,
                  0,
                ]);

                await planner.shutdown();
                const recovered = makeController();
                await recovered.recover();
                await recovered.get(o.projectID, tid3, o.userID);
                expect([
                  requests,
                  (
                    await db.client`SELECT id FROM kabiro.ticket_revision WHERE ticket_id=${tid3} AND kind='technical_design'`
                  ).length,
                ]).toEqual([3, 1]);
              },
            );
          } finally {
            await Promise.all(controllers.map((c) => c.shutdown()));
            o?.restoreEnvironment();
          }
        },
      ),
    );
  }, 60_000);
});
