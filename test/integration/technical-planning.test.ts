import { describe, expect, test } from "bun:test";
import { technicalPlanningBaseInput } from "#domain/requirement";
import { createChangeAdmission } from "../../apps/kabiro/src/agents/agent/change-admission";
import type { AgentTurnRecord } from "../../apps/kabiro/src/agents/agent/turn-record";
import { appendConversationEntry } from "../../apps/kabiro/src/agents/conversations/store";
import { createProjectAgentController } from "../../apps/kabiro/src/agents/orchestrator/controller";
import { admittedTicketContext } from "../../apps/kabiro/src/agents/orchestrator/ticket-context";
import { persistProjectOutput } from "../../apps/kabiro/src/agents/orchestrator/turn-publication";
import { createChangeController } from "../../apps/kabiro/src/coding/change/controller";
import { createTicketDocumentController } from "../../apps/kabiro/src/coding/change/document";
import { createTicketService } from "../../apps/kabiro/src/coding/change/service";
import { codeReadInput } from "../../apps/kabiro/src/planning/knowledge/contracts";
import { renderArchitectureDiagrams } from "../../apps/kabiro/src/planning/technical-design/diagrams";
import {
  saveTechnicalDesignIn,
  technicalPlanningOutstandingIn,
} from "../../apps/kabiro/src/planning/technical-design/store";
import { createAccessController } from "../../apps/kabiro/src/platform/access/controller";
import { fixture } from "../fixtures/change-agent-turns";
import { envForgejoClient } from "../fixtures/forge";
import { withMockHttpServer, withOwnedResource } from "../fixtures/integration-helpers";
import { kabiroProcess } from "../fixtures/kabiro-process";
import { withEnv } from "../fixtures/substrate";
import { planningDesign, planningProduct } from "../fixtures/technical-planning";
import { fixtureValue } from "../fixtures/value";

const uid = () => crypto.randomUUID();
const must = <T>(v: T | undefined | null, label = "fixture") => fixtureValue(v, label);
type Db = ReturnType<Awaited<ReturnType<typeof kabiroProcess>>["connect"]>;

const withTechDb = <T>(
  run: (ctx: { db: Db; o: Awaited<ReturnType<typeof fixture>>; tid: string }) => Promise<T>,
  description = "",
  title = "Export invoices",
) =>
  withOwnedResource(kabiroProcess, async (host) => {
    const db = host.connect();
    try {
      const o = await fixture(undefined, undefined, db);
      const tid = uid();
      await db.client`INSERT INTO kabiro.ticket(id,project_id,title,description,state,created_by) VALUES(${tid},${o.projectID},${title},${description},'ready',${o.userID})`;
      return await run({ db, o, tid });
    } finally {
      await db.client.end();
    }
  });

function readOnlySvc(db: Db, documents: ReturnType<typeof createTicketDocumentController>) {
  const unused = async () => {
    throw new Error("This proof starts no Build or inference.");
  };
  return createTicketService({
    database: db,
    access: createAccessController(db),
    documents,
    trash: { trash: unused, restore: unused },
    changes: { start: unused },
    agent: { admitStartIn: unused },
  });
}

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
  test(
    "technical revisions are exact, immutable, retry-safe and developer-only",
    () =>
      withTechDb(async ({ db, o, tid }) => {
        const docs = createTicketDocumentController(db);
        const prod = await saveProduct(docs, tid, o.userID);
        const id = uid();
        const base = {
          requirementRevisionId: must(prod.requirementRevisionId),
          documentId: prod.id,
          previousDesignId: null,
          sourceCommit: "a".repeat(40),
        };
        const input = {
          id,
          ticketID: tid,
          userID: o.userID,
          base,
          content: planningDesign,
          citations: [
            {
              source: "code" as const,
              id: o.projectID,
              label: "Inspected invoices",
              path: "src/invoices.ts",
              commitSha: base.sourceCommit,
            },
          ],
          renders: await renderArchitectureDiagrams(planningDesign),
        };
        await db.client.begin((sql) => saveTechnicalDesignIn(sql, input));
        await db.client.begin((sql) => saveTechnicalDesignIn(sql, input));
        expect(
          await db.client`SELECT id FROM kabiro.ticket_revision WHERE ticket_id=${tid} AND kind='technical_design'`,
        ).toHaveLength(1);

        const svc = readOnlySvc(db, docs);
        const detail = await svc.detail(o.userID, tid);
        expect(detail.technicalDesigns?.[0]?.content).toEqual(planningDesign);
        expect(detail.technicalDesigns?.[0]?.diagramRenders[0]).toContain("<svg");
        const editID = uid();
        const edited = { ...planningDesign, diagrams: [] };
        expect(
          await svc.saveTechnicalDesign(o.userID, tid, {
            commandId: editID,
            expectedRevisionId: id,
            content: edited,
          }),
        ).toEqual({ id: editID });
        const history = await svc.detail(o.userID, tid);
        expect(history.technicalDesigns?.map((d) => d.id)).toEqual([editID, id]);
        expect(history.technicalDesigns?.[0]).toMatchObject({
          requirementRevisionId: prod.requirementRevisionId,
          sourceCommit: base.sourceCommit,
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
        expect(await svc.detail(o.userID, tid)).toMatchObject({
          technicalDesignPresent: true,
          technicalDesigns: [],
        });
        await expect(
          svc.saveTechnicalDesign(o.userID, tid, {
            commandId: uid(),
            expectedRevisionId: id,
            content: planningDesign,
          }),
        ).rejects.toThrow();

        await db.client`UPDATE kabiro.project_membership SET role='developer' WHERE project_id=${o.projectID} AND user_id=${o.userID}`;
        const changed = await saveProduct(docs, tid, o.userID, {
          expectedVersion: prod.ticketVersion,
          expectedDocumentId: prod.id,
          requirementRevisionId: prod.requirementRevisionId,
          requirement: { ...planningProduct, summary: "A different product scope" },
        });
        expect(changed.requirementRevisionId).not.toBe(prod.requirementRevisionId);
        await expect(
          db.client.begin((sql) =>
            saveTechnicalDesignIn(sql, {
              ...input,
              id: uid(),
              base: { ...base, previousDesignId: id },
            }),
          ),
        ).rejects.toThrow("Ticket changed");
        expect(
          await db.client`SELECT approved_requirement_revision_id AS id FROM kabiro.ticket WHERE id=${tid} AND approved_requirement_revision_id IS NOT NULL`,
        ).toHaveLength(0);
      }),
    60_000,
  );

  test("full Planning confirmation durably admits exactly one technical task against the pinned source", () => {
    const details =
      "Observed failure in test/invoices.test.ts:42: expected 200, received 502. " +
      "Use the existing reference commit 1234567890abcdef1234567890abcdef12345678. " +
      "Keep the synthetic endpoint and do not call production.";
    return withTechDb(async ({ db, o, tid }) => {
      const [convID, cmdID] = [uid(), uid()];
      await db.client`INSERT INTO kabiro.ticket_conversation(id,project_id,ticket_id,mode,created_by) VALUES(${convID},${o.projectID},${tid},'plan',${o.userID})`;
      const turn: AgentTurnRecord = {
        id: uid(),
        commandId: cmdID,
        state: "completed",
        ownerToken: null,
        ownerExpiresAt: null,
        outcomeSummary: null,
        command: {
          kind: "project-message",
          commandId: cmdID,
          conversationId: convID,
          projectId: o.projectID,
          ticketId: tid,
          createdBy: o.userID,
          text: "Plan product and tech",
          intent: "full-planning",
          sourceCommit: "a".repeat(40),
        },
        authority: {
          mode: "plan",
          modelId: "owned-planner",
          conversationVersion: 1,
          skillRevisionIds: [],
          requiredSkillRevisionIds: [],
        },
      };
      await db.client.begin(async (sql) => {
        const ticketContext = await admittedTicketContext(sql, o.projectID, tid);
        await appendConversationEntry(sql, convID, {
          kind: "user-message",
          actor: "user",
          mode: "plan",
          body: "Plan product and tech",
          payload: {
            commandId: cmdID,
            ticketContext,
            intent: "full-planning",
            sourceCommit: "a".repeat(40),
          },
          citations: [],
          inReplyToEntryId: null,
          requirementRevisionId: null,
        });
        await persistProjectOutput(
          sql,
          turn,
          {
            kind: "requirement",
            message: "Confirm the product scope.",
            ticket: { title: "Export invoices", description: "A shorter model-written summary." },
            requirement: planningProduct,
            citations: [],
          },
          false,
          undefined,
          "a".repeat(40),
        );
      });
      const [proposal] = await db.client<
        { id: string; payload: { ticket: { title: string; description: string } } }[]
      >`
        SELECT id,payload FROM kabiro.conversation_entry WHERE conversation_id=${convID} AND kind='requirement'`;
      expect(proposal?.payload.ticket.description).toBe(details);

      const ctrl = createProjectAgentController(db);
      const docs = createTicketDocumentController(db, (sql, inp) =>
        ctrl.admitTechnicalIn(sql, inp),
      );
      const p = must(proposal);
      const input = {
        commandId: uid(),
        expectedVersion: 1,
        expectedDocumentId: null,
        requirementRevisionId: null,
        proposalEntryId: p.id,
        title: "Export invoices",
        description: p.payload.ticket.description,
        requirement: planningProduct,
      };
      const confirmed = await docs.save(tid, o.userID, input);
      expect(await docs.save(tid, o.userID, input)).toEqual(confirmed);
      const tasks = await db.client<
        { input: Record<string, unknown>; state: string }[]
      >`SELECT input,state FROM kabiro.agent_turn WHERE ticket_id=${tid}`;
      expect(tasks).toHaveLength(1);
      expect(tasks[0]?.state).toBe("pending");
      expect(tasks[0]?.input).toMatchObject({
        intent: "technical-planning",
        sourceCommit: "a".repeat(40),
        commandId: input.commandId,
      });
      expect(
        await db.client`SELECT approved_requirement_revision_id AS id FROM kabiro.ticket WHERE id=${tid} AND approved_requirement_revision_id IS NOT NULL`,
      ).toHaveLength(0);
      const [entry] = await db.client<
        { payload: Record<string, unknown> }[]
      >`SELECT payload FROM kabiro.conversation_entry WHERE payload->>'commandId'=${input.commandId}`;
      expect(entry?.payload["technicalBase"]).toMatchObject({
        requirementRevisionId: confirmed.requirementRevisionId,
        documentId: confirmed.id,
      });
      expect(entry?.payload["ticketContext"]).toMatchObject({ description: details });
      const outstanding = () =>
        db.client.begin((sql) =>
          technicalPlanningOutstandingIn(sql, tid, confirmed.requirementRevisionId),
        );
      expect(await outstanding()).toBe(true);

      const designID = uid();
      const techBase = technicalPlanningBaseInput.parse(entry?.payload["technicalBase"]);
      await db.client.begin((sql) =>
        saveTechnicalDesignIn(sql, {
          id: designID,
          ticketID: tid,
          userID: o.userID,
          base: techBase,
          content: { ...planningDesign, diagrams: [] },
          renders: [],
          citations: [],
        }),
      );
      expect(await outstanding()).toBe(false);
      const manualID = uid();
      await readOnlySvc(db, docs).saveTechnicalDesign(o.userID, tid, {
        commandId: manualID,
        expectedRevisionId: designID,
        content: { ...planningDesign, diagrams: [] },
      });
      expect(
        (
          await db.client`SELECT planning_turn_id AS request,meta->>'sourceCommit' AS source,requirement_revision_id AS revision,previous_revision_id AS previous FROM kabiro.ticket_revision WHERE id=${manualID} AND kind='technical_design'`
        )[0],
      ).toEqual({
        request: techBase.requestId,
        source: "a".repeat(40),
        revision: confirmed.requirementRevisionId,
        previous: designID,
      });
      expect(await db.client`SELECT id FROM kabiro.agent_turn WHERE ticket_id=${tid}`).toHaveLength(
        1,
      );
    }, details);
  }, 60_000);

  test("Implement freezes the exact technical revision, rejects stale source and passes the design into Build", () => {
    const head = "b".repeat(40);
    return withMockHttpServer(
      (req) => {
        const path = new URL(req.url).pathname;
        if (path.endsWith("/repos/owned/planning"))
          return Response.json({
            owner: { login: "owned" },
            name: "planning",
            default_branch: "main",
          });
        if (path.endsWith("/branches/main"))
          return Response.json({ name: "main", commit: { id: head } });
        return new Response(null, { status: 404 });
      },
      ({ url }) =>
        withTechDb(async ({ db, o, tid }) => {
          await db.client`UPDATE kabiro.project SET repository_url=${`${url}/owned/planning.git`} WHERE id=${o.projectID}`;
          const docs = createTicketDocumentController(db);
          const prod = await saveProduct(docs, tid, o.userID);
          const designID = uid();
          const revID = must(prod.requirementRevisionId);
          await db.client.begin((sql) =>
            saveTechnicalDesignIn(sql, {
              id: designID,
              ticketID: tid,
              userID: o.userID,
              base: {
                requirementRevisionId: revID,
                documentId: prod.id,
                previousDesignId: null,
                sourceCommit: "a".repeat(40),
              },
              content: { ...planningDesign, diagrams: [] },
              citations: [],
              renders: [],
            }),
          );
          await withEnv(
            {
              KABIRO_FORGEJO_API_URL: `${url}/api/v1`,
              KABIRO_FORGEJO_TOKEN: "owned-token",
              KABIRO_FORGEJO_OWNER: "owned",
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
              const cmdID = uid();
              const input = {
                commandID: cmdID,
                revisionID: revID,
                technicalDesignRevisionID: designID,
                admitBuild: (sql: Parameters<typeof adm.admitIn>[0], changeID: string) =>
                  adm.admitIn(sql, changeID, o.userID, { kind: "change-start", commandId: cmdID }),
              };
              const { technicalDesignRevisionID: _d, ...withoutDesign } = input;
              await expect(changes.start(tid, o.userID, withoutDesign)).rejects.toThrow(
                "current technical design",
              );
              const change = await changes.start(tid, o.userID, input);
              expect(head).toBe("b".repeat(40));
              const [scope] = await db.client<{ technicalID: string; prompt: string }[]>`
                SELECT ticket.approved_technical_design_revision_id AS "technicalID",t.meta->>'codingPromptText' AS prompt FROM kabiro.ticket ticket
                JOIN kabiro.change c ON c.ticket_id=ticket.id AND c.approved_requirement_revision_id=ticket.approved_requirement_revision_id JOIN kabiro.agent_turn t ON t.change_id=c.id
                WHERE c.id=${must(change).id} AND t.coding_prompt_id IS NOT NULL`;
              expect(scope?.technicalID).toBe(designID);
              expect(scope?.prompt).toContain("Approved technical design:");
              expect(scope?.prompt).toContain(JSON.stringify(planningDesign.proposedChanges));
              await expect(
                saveProduct(docs, tid, o.userID, {
                  expectedVersion: prod.ticketVersion,
                  expectedDocumentId: prod.id,
                  requirementRevisionId: prod.requirementRevisionId,
                }),
              ).rejects.toThrow();
            },
          );
        }),
    );
  }, 60_000);
});

describe("technical planning publication", () => {
  test("the real planning controller publishes a source-grounded design when its optional diagram cannot render", () => {
    const commitSha = "a".repeat(40);
    const content = {
      context: "The existing setup unnecessarily requires private migration references.",
      proposedChanges: "Keep normal dependency setup separate from explicit reference downloads.",
      decisions: ["Preserve every existing verification assertion."],
      assumptions: [],
      risks: [],
      validation: [{ criterion: 1, check: "Run setup without private repository access." }],
      diagrams: [
        {
          title: "Optional setup overview",
          description: "The exact diagram source remains available if rendering fails.",
          source: "@startuml\nthis is invalid syntax\n@enduml",
        },
      ],
    };
    let requests = 0,
      reads = 0;
    return withTechDb(
      async ({ db: database, o: owned, tid: ticketID }) => {
        await withMockHttpServer(
          async (request) => {
            const body = (await request.json()) as { stream?: boolean };
            requests++;
            const discovering = requests === 1;
            const tooling = discovering || requests === 2;
            const message = tooling
              ? {
                  role: "assistant",
                  tool_calls: [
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
                  role: "assistant",
                  content: JSON.stringify({
                    output: {
                      kind: "technical-design",
                      message:
                        "The implementation plan preserves the existing setup and check boundaries.",
                      design: content,
                      citations: [
                        {
                          source: "code",
                          id: owned.projectID,
                          label: "Inspected setup helper",
                          path: "tools/setup.mjs",
                          commitSha,
                          reference: 1,
                        },
                      ],
                    },
                  }),
                };
            const common = {
              id: `owned-planning-${requests}`,
              created: 1,
              model: "owned-planning",
            };
            const usage = { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 };
            const finishReason = tooling ? "tool_calls" : "stop";
            if (!body.stream)
              return Response.json({
                ...common,
                object: "chat.completion",
                choices: [{ index: 0, message, finish_reason: finishReason }],
                usage,
              });
            const delta = tooling
              ? {
                  ...message,
                  tool_calls: message.tool_calls?.map((call, index) => ({ ...call, index })),
                }
              : message;
            const chunks = [
              {
                ...common,
                object: "chat.completion.chunk",
                choices: [{ index: 0, delta, finish_reason: null }],
              },
              {
                ...common,
                object: "chat.completion.chunk",
                choices: [{ index: 0, delta: {}, finish_reason: finishReason }],
                usage,
              },
            ];
            return new Response(
              `${chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join("")}data: [DONE]\n\n`,
              { headers: { "content-type": "text/event-stream" } },
            );
          },
          ({ url }) =>
            withEnv(
              {
                KABIRO_PLANNING_MODEL_BASE_URL: "",
                KABIRO_PLANNING_MODEL_API_KEY: "",
                KABIRO_MODEL_BASE_URL: `${url}/v1`,
                KABIRO_MODEL_API_KEY: "owned-publication-fixture",
                KABIRO_PROJECT_AGENT_MODEL: "owned-planning",
              },
              async () => {
                const controllers = new Set<ReturnType<typeof createProjectAgentController>>();
                const controller = () => {
                  const value = createProjectAgentController(database, {
                    codePaths: async () => ({
                      commitSha,
                      paths: ["tools/setup.mjs"],
                      truncated: false,
                    }),
                    code: async (_project, raw) => {
                      reads++;
                      const input = codeReadInput.parse(raw);
                      expect([input.commitSha, input.path]).toEqual([commitSha, "tools/setup.mjs"]);
                      return {
                        ...input,
                        body: "1: export async function setup() { await installDependencies(); await fetchPrivateReferences(); }",
                        truncated: false,
                        url: `https://forge.test/source/${commitSha}/tools/setup.mjs`,
                      };
                    },
                  });
                  controllers.add(value);
                  return value;
                };
                try {
                  const product = await saveProduct(
                    createTicketDocumentController(database),
                    ticketID,
                    owned.userID,
                    {
                      title: "Separate private references",
                      requirement: {
                        summary: "Normal setup works without private references.",
                        acceptanceCriteria: [
                          "Normal setup does not require private repository access.",
                        ],
                        nonGoals: ["No production writes or changes to verification assertions."],
                      },
                    },
                  );
                  const planner = controller();
                  const result = await planner.message(
                    owned.projectID,
                    ticketID,
                    "Prepare the technical design for the confirmed requirements.",
                    owned.userID,
                    uid(),
                    "technical-planning",
                  );
                  expect([result?.turn?.state, reads, requests]).toEqual(["completed", 2, 3]);
                  const [saved] = await database.client<
                    {
                      canonical: string;
                      renders: (string | null)[];
                      commit: string;
                      productID: string;
                    }[]
                  >`
                    SELECT canonical_content AS canonical,coalesce(meta->'diagramRenders','[]'::jsonb) AS renders,meta->>'sourceCommit' AS commit,requirement_revision_id AS "productID"
                    FROM kabiro.ticket_revision WHERE ticket_id=${ticketID} AND kind='technical_design'`;
                  expect(JSON.parse(saved?.canonical ?? "null")).toEqual(content);
                  expect([saved?.renders, saved?.commit, saved?.productID]).toEqual([
                    [null],
                    commitSha,
                    product.requirementRevisionId ?? undefined,
                  ]);
                  expect(result?.entries.at(-1)?.body).toContain("source is retained");
                  expect(
                    await database.client.begin((sql) =>
                      technicalPlanningOutstandingIn(sql, ticketID, product.requirementRevisionId),
                    ),
                  ).toBe(false);
                  expect(
                    await database.client`SELECT approved_requirement_revision_id AS id FROM kabiro.ticket WHERE id=${ticketID} AND approved_requirement_revision_id IS NOT NULL`,
                  ).toHaveLength(0);
                  expect(
                    await database.client`SELECT id FROM kabiro.change WHERE ticket_id=${ticketID}`,
                  ).toHaveLength(0);

                  await planner.shutdown();
                  const recovered = controller();
                  await recovered.recover();
                  await recovered.get(owned.projectID, ticketID, owned.userID);
                  expect(requests).toBe(3);
                  expect(
                    await database.client`SELECT id FROM kabiro.ticket_revision WHERE ticket_id=${ticketID} AND kind='technical_design'`,
                  ).toHaveLength(1);
                } finally {
                  await Promise.all([...controllers].map((v) => v.shutdown()));
                }
              },
            ),
        );
      },
      "",
      "Separate private references",
    );
  }, 60_000);
});
