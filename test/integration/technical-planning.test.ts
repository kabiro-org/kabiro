import { expect, test } from "bun:test";
import { prepareBuildRunIn } from "../../apps/kabiro/src/agents/agent/prepare-run";
import { createProjectAgentController } from "../../apps/kabiro/src/agents/orchestrator/controller";
import { createDeliveryController } from "../../apps/kabiro/src/coding/delivery/controller";
import { createPlanningService } from "../../apps/kabiro/src/planning/board/service";
import { saveTechnicalDesignIn } from "../../apps/kabiro/src/planning/technical-design/store";
import { createTicketService } from "../../apps/kabiro/src/planning/tickets/service";
import {
  chatCompletionResponse,
  mockForge,
  seedTicket,
  seedTicketWorkspace,
  sha,
  uid,
  withEnv,
  withMockHttpServer,
  withTestDb,
} from "../fixtures/integration-helpers";
import { eventually } from "../fixtures/kabiro-process";
import { planningDesign, planningProduct } from "../fixtures/technical-planning";
import { fixtureValue } from "../fixtures/value";

const must = <T>(v: T | undefined | null, label = "fixture") => fixtureValue(v, label);

test("technical design permissions/coverage/invalidation, Implement freeze, and Interview round advancement", () => {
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
        const o = await seedTicketWorkspace(db);
        const ctrl = createProjectAgentController(db);
        try {
          const svc = createTicketService({ database: db });

          // 1. Technical design: saved on ticket, coverage-validated, developer-only, cleared by scope edit.
          const tid1 = await seedTicket(db.client, o.projectID, o.userID, {
            title: "Export invoices",
            state: "ready",
          });
          const prod = await svc.save(o.userID, tid1, {
            expectedVersion: 1,
            title: "Export invoices",
            description: "",
            requirement: planningProduct,
          });
          await db.db.transaction((tx) =>
            saveTechnicalDesignIn(tx, {
              ticketID: tid1,
              userID: o.userID,
              sourceCommit: commitSha,
              content: planningDesign,
            }),
          );
          await expect(
            svc.saveTechnicalDesign(o.userID, tid1, {
              content: { ...planningDesign, validation: planningDesign.validation.slice(1) },
            }),
          ).rejects.toThrow("acceptance criterion");

          const edited = { ...planningDesign, risks: [...planningDesign.risks, "Updated risk."] };
          await svc.saveTechnicalDesign(o.userID, tid1, { content: edited });
          expect(JSON.stringify(await svc.detail(o.userID, tid1))).toContain("Updated risk.");

          await db.client`UPDATE kabiro.project_membership SET role='product-contributor' WHERE project_id=${o.projectID} AND user_id=${o.userID}`;
          const contribDetail = await svc.detail(o.userID, tid1);
          expect(contribDetail.technicalDesignPresent).toBe(true);
          expect(JSON.stringify(contribDetail)).not.toContain("Updated risk.");
          await expect(
            svc.saveTechnicalDesign(o.userID, tid1, { content: planningDesign }),
          ).rejects.toThrow();

          await db.client`UPDATE kabiro.project_membership SET role='developer' WHERE project_id=${o.projectID} AND user_id=${o.userID}`;
          await svc.save(o.userID, tid1, {
            expectedVersion: prod.ticketVersion,
            title: "Export invoices",
            description: "",
            requirement: { ...planningProduct, summary: "Different scope" },
          });
          const [afterScopeEdit] = await db.client<{ technicalDesign: string | null }[]>`
            SELECT technical_design AS "technicalDesign" FROM kabiro.ticket WHERE id=${tid1}`;
          expect(afterScopeEdit?.technicalDesign).toBeNull();

          // 2. Implement freezes requirement + technical design and injects design into Build prompt.
          const tid2 = await seedTicket(db.client, o.projectID, o.userID, {
            title: "Export invoices",
            description: "Details",
            state: "ready",
          });
          await svc.save(o.userID, tid2, {
            expectedVersion: 1,
            title: "Export invoices",
            description: "Short summary.",
            requirement: planningProduct,
          });
          await db.db.transaction((tx) =>
            saveTechnicalDesignIn(tx, {
              ticketID: tid2,
              userID: o.userID,
              sourceCommit: commitSha,
              content: planningDesign,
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
              let prepared: Awaited<ReturnType<typeof prepareBuildRunIn>> | undefined;
              const change = await delivery.start(tid2, o.userID, {
                admitBuild: async (
                  sql: Parameters<typeof prepareBuildRunIn>[1],
                  changeID: string,
                ) => {
                  prepared = await prepareBuildRunIn(
                    db,
                    sql,
                    changeID,
                    o.userID,
                    { kind: "change-start" },
                    { model: "owned-coding-model" },
                  );
                },
              });
              const [scope] = await db.client<
                {
                  approvedAt: Date | null;
                  technicalDesign: string | null;
                  technicalCommit: string | null;
                }[]
              >`
                SELECT requirement_approved_at AS "approvedAt", technical_design AS "technicalDesign",
                       technical_design_commit AS "technicalCommit"
                FROM kabiro.ticket WHERE id=${must(change).id}`;
              expect([
                Boolean(scope?.approvedAt),
                Boolean(scope?.technicalDesign?.includes("export command")),
                scope?.technicalCommit,
                prepared?.intent.text.includes("Approved technical design:"),
              ]).toEqual([true, true, commitSha, true]);
              await expect(
                svc.saveTechnicalDesign(o.userID, tid2, { content: planningDesign }),
              ).rejects.toMatchObject({ code: "conflict" });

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
        }
      },
    ),
  );
}, 60_000);
