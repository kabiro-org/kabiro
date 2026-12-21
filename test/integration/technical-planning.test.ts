import { expect, test } from "bun:test";
import { technicalPlanningBaseInput } from "#domain/requirement";
import { prepareBuildRunIn } from "../../apps/kabiro/src/agents/agent/prepare-run";
import { createProjectAgentController } from "../../apps/kabiro/src/agents/orchestrator/controller";
import { createDeliveryController } from "../../apps/kabiro/src/coding/delivery/controller";
import { createPlanningService } from "../../apps/kabiro/src/planning/board/service";
import { saveTechnicalDesignIn } from "../../apps/kabiro/src/planning/technical-design/store";
import { createTicketService } from "../../apps/kabiro/src/planning/tickets/service";
import { fixture } from "../fixtures/change-agent-turns";
import {
  chatCompletionResponse,
  mockForge,
  seedTicket,
  sha,
  uid,
  withEnv,
  withMockHttpServer,
  withTestDb,
} from "../fixtures/integration-helpers";
import { eventually } from "../fixtures/kabiro-process";
import {
  planningDesign,
  planningProduct,
  seedStagedRequirementProposal,
} from "../fixtures/technical-planning";
import { fixtureValue } from "../fixtures/value";

const must = <T>(v: T | undefined | null, label = "fixture") => fixtureValue(v, label);

test("technical revisions, full Planning confirmation, Implement freeze, and Interview round advancement", () => {
  const [commitSha, head] = [sha("a"), sha("b")];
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
      async (req) => {
        const body = (await req.json()) as { stream?: boolean };
        requests++;
        return chatCompletionResponse(
          body.stream,
          { id: `owned-round-${requests}`, created: 1, model: "owned-planning" },
          {
            toolCalls: [
              {
                id: `obj-${requests}`,
                type: "function",
                function: {
                  name: "generate_object",
                  arguments: JSON.stringify({ output: roundOutput }),
                },
              },
            ],
          },
        );
      },
      async ({ url }) => {
        const o = await fixture(undefined, undefined, db);
        const ctrl = createProjectAgentController(db);
        try {
          const svc = createTicketService({ database: db });

          // 1. Technical revisions: immutable, human-editable, developer-only, invalidated by scope edit.
          const tid1 = await seedTicket(db.client, o.projectID, o.userID, {
            title: "Export invoices",
            state: "ready",
          });
          const prod = await svc.save(o.userID, tid1, {
            commandId: uid(),
            expectedVersion: 1,
            expectedDocumentId: null,
            requirementRevisionId: null,
            title: "Export invoices",
            description: "",
            requirement: planningProduct,
          });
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
                label: "Inv",
                path: "src/invoices.ts",
                commitSha,
              },
            ],
          };
          for (let i = 0; i < 2; i++)
            await db.db.transaction((tx) => saveTechnicalDesignIn(tx, input));
          const editID = uid();
          const edited = { ...planningDesign, risks: [...planningDesign.risks, "Updated risk."] };
          expect(
            await svc.saveTechnicalDesign(o.userID, tid1, {
              commandId: editID,
              expectedRevisionId: id,
              content: edited,
            }),
          ).toEqual({ id: editID });
          expect((await svc.detail(o.userID, tid1)).technicalDesigns?.map((d) => d.id)).toEqual([
            editID,
          ]);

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
          await svc.save(o.userID, tid1, {
            commandId: uid(),
            expectedVersion: prod.ticketVersion,
            expectedDocumentId: prod.id,
            requirementRevisionId: prod.requirementRevisionId,
            title: "Export invoices",
            description: "",
            requirement: { ...planningProduct, summary: "Different scope" },
          });
          await expect(
            db.db.transaction((tx) =>
              saveTechnicalDesignIn(tx, {
                ...input,
                id: uid(),
                base: { ...base, previousDesignId: id },
              }),
            ),
          ).rejects.toThrow("Ticket changed");

          // 2. Full Planning confirmation admits technical task & Implement freezes approved design.
          const tid2 = await seedTicket(db.client, o.projectID, o.userID, {
            title: "Export invoices",
            description: "Details",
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
          const techSvc = createTicketService({
            database: db,
            continuePlanning: (sql, inp) => ctrl.admitTechnicalIn(sql, inp),
          });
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
          const confirmed = await techSvc.save(o.userID, tid2, confirmInput);
          await expect(techSvc.save(o.userID, tid2, confirmInput)).rejects.toMatchObject({
            code: "conflict",
          });
          const [entry] = await db.client<
            { payload: Record<string, unknown> }[]
          >`SELECT payload FROM kabiro.conversation_entry WHERE payload->>'commandId'=${confirmInput.commandId}`;
          const design2ID = uid();
          await db.db.transaction((tx) =>
            saveTechnicalDesignIn(tx, {
              id: design2ID,
              ticketID: tid2,
              userID: o.userID,
              base: technicalPlanningBaseInput.parse(entry?.payload["technicalBase"]),
              content: planningDesign,
              citations: [],
            }),
          );

          await withEnv(
            {
              KABIRO_FORGEJO_API_URL: "https://owned-build.kabiro.invalid/api/v1/",
              KABIRO_FORGEJO_PUBLIC_URL: "https://owned-build.kabiro.invalid",
              KABIRO_FORGEJO_TOKEN: "owned-token",
              KABIRO_FORGEJO_OWNER: "owned",
              KABIRO_PLANNING_MODEL_BASE_URL: "",
              KABIRO_PLANNING_MODEL_API_KEY: "",
              KABIRO_MODEL_PROVIDER: "deepseek",
              KABIRO_MODEL_BASE_URL: `${url}/v1`,
              KABIRO_MODEL_API_KEY: "owned-key",
              KABIRO_PROJECT_AGENT_MODEL: "owned-planning",
            },
            async () => {
              const delivery = createDeliveryController(
                db,
                {
                  startVerification: async () => null,
                  pause: async () => null,
                  stop: async () => null,
                },
                { prompt: async () => {} },
                async () => {},
                {
                  owner: "owned",
                  client: mockForge({
                    getDefaultBranch: async () => ({ name: "main", headSha: head }),
                    ensureBranch: async (_r: unknown, name: string) => ({ name, headSha: head }),
                  }),
                },
              );
              const startCmd = uid();
              let prepared: Awaited<ReturnType<typeof prepareBuildRunIn>> | undefined;
              const startIn = {
                commandID: startCmd,
                revisionID: must(confirmed.requirementRevisionId),
                technicalDesignRevisionID: design2ID,
                admitBuild: async (
                  sql: Parameters<typeof prepareBuildRunIn>[1],
                  changeID: string,
                ) => {
                  prepared = await prepareBuildRunIn(
                    db,
                    sql,
                    changeID,
                    o.userID,
                    { kind: "change-start", commandId: startCmd },
                    { model: "owned-coding-model" },
                  );
                },
              };
              const { technicalDesignRevisionID: _d, ...withoutDesign } = startIn;
              await expect(delivery.start(tid2, o.userID, withoutDesign)).rejects.toThrow(
                "current technical design",
              );
              const change = await delivery.start(tid2, o.userID, startIn);
              const [scope] = await db.client<{ technicalID: string | null }[]>`
                SELECT approved_technical_design_revision_id AS "technicalID" FROM kabiro.ticket
                WHERE id=${must(change).id}`;
              expect([
                scope?.technicalID,
                prepared?.intent.text.includes("Approved technical design:"),
              ]).toEqual([design2ID, true]);

              // 3. Interview rounds advance locally without extra inference & reject superseded answers.
              const ivTicket = uid();
              await createPlanningService(db).createTicket(o.userID, {
                id: ivTicket,
                projectId: o.projectID,
                title: "Interview idea",
                description: "",
                state: "ready",
              });
              expect(await ctrl.get(o.projectID, ivTicket, o.userID)).toBeNull();
              await ctrl.message({
                projectId: o.projectID,
                ticketId: ivTicket,
                text: "Start interview.",
                userId: o.userID,
                commandId: uid(),
                intent: "requirements-interview",
              });
              const first = await eventually(
                () => ctrl.get(o.projectID, ivTicket, o.userID),
                (v) =>
                  v?.turn?.state === "completed" && v.entries.some((e) => e.kind === "question"),
              );
              const q1 = must(
                first?.entries.find((e) => e.kind === "question"),
                "q1",
              );
              const second = await ctrl.answer({
                projectId: o.projectID,
                ticketId: ivTicket,
                questionEntryId: q1.id,
                answer: { selectedOptionIds: ["contributors"], customText: "" },
                userId: o.userID,
                commandId: uid(),
              });
              expect([
                second?.entries.filter((e) => e.kind === "question").length,
                requests,
              ]).toEqual([2, 1]);
              const q2 = must(second?.entries.filter((e) => e.kind === "question").at(-1), "q2");
              await ctrl.message({
                projectId: o.projectID,
                ticketId: ivTicket,
                text: "Change direction",
                userId: o.userID,
                commandId: uid(),
              });
              await expect(
                ctrl.answer({
                  projectId: o.projectID,
                  ticketId: ivTicket,
                  questionEntryId: q2.id,
                  answer: { selectedOptionIds: [], customText: "Any" },
                  userId: o.userID,
                  commandId: uid(),
                }),
              ).rejects.toThrow("direction changed");
            },
          );
        } finally {
          await ctrl.shutdown();
          o.restoreEnvironment();
        }
      },
    ),
  );
}, 60_000);
