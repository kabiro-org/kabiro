import { describe, expect, test } from "bun:test";
import { createModelSettingsController } from "../../apps/kabiro/src/agents/models/controller";
import { clarifyProjectInput } from "../../apps/kabiro/src/agents/orchestrator/input";
import { createSkillController } from "../../apps/kabiro/src/agents/skills/controller";
import { mcpSourceAlias } from "../../apps/kabiro/src/integrations/mcp/sources";
import type { createMonitoringRoutes } from "../../apps/kabiro/src/integrations/monitoring/routes";
import { createMonitoringWorker } from "../../apps/kabiro/src/integrations/monitoring/worker";
import {
  chatCompletionResponse,
  uid,
  withEnv,
  withMockHttpServer,
  withOwnedResource,
} from "../fixtures/integration-helpers";
import { monitoringFixture } from "../fixtures/monitoring";
import { fixtureValue } from "../fixtures/value";

const must = <T>(v: T | undefined, label = "fixture") => fixtureValue(v, label);
const deny = (msg: string) => async () => {
  throw new Error(msg);
};
const diagnosis = {
  outcome: "fix" as const,
  explanation: "Absent invoice.",
  title: "Handle an absent invoice",
  requirements: {
    summary: "Return not-found for absent invoices.",
    acceptanceCriteria: ["No longer throws."],
    nonGoals: ["No infra changes."],
  },
  code: [{ path: "src/invoice.ts", commitSha: "a".repeat(40) }],
};
const workerEnv = {
  KABIRO_PROJECT_AGENT_MODEL: "owned-shared-model",
  KABIRO_AGENT_MODEL_ID: "owned-shared-model",
  KABIRO_MODEL_IDS: "owned-personal-model",
  KABIRO_PLANNING_MODEL_BASE_URL: "http://127.0.0.1:1/v1",
  KABIRO_PLANNING_MODEL_API_KEY: "owned-unused-model-key",
};

const postJson = (
  routes: ReturnType<typeof createMonitoringRoutes>,
  url: string,
  body: unknown,
  extra: RequestInit = {},
) =>
  routes.intake(
    new Request(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      ...extra,
    }),
  );

describe("monitoring", () => {
  test(
    "webhooks dedup, rotate, refuse personal sources, diagnose without personal overrides, verify evidence, and ingest OTLP traces",
    () =>
      withEnv(workerEnv, () =>
        withOwnedResource(monitoringFixture, async (f) => {
          const workers: ReturnType<typeof createMonitoringWorker>[] = [];
          const makeWorker = (over: Partial<Parameters<typeof createMonitoringWorker>[1]> = {}) => {
            const fail = deny("Unexpected monitoring side effect");
            const w = createMonitoringWorker(f.database, {
              mcp: f.mcp,
              code: { codePaths: fail, code: fail },
              signingKey: "owned-worker-key",
              ...over,
            });
            workers.push(w);
            return w;
          };
          try {
            // 1. Webhook deduplication, secret redaction, origin rejection, and personal source refusal.
            const alert = {
              title: "Application exception",
              fingerprint: "owned-defect",
              context: { stack: "src/invoice.ts:17", token: "must-not-persist" },
            };
            expect(
              (
                await postJson(f.routes, f.url, alert, {
                  headers: {
                    origin: "https://foreign.example",
                    "content-type": "application/json",
                  },
                })
              )?.status,
            ).toBe(404);
            for (const r of await Promise.all(
              Array.from({ length: 4 }, () => postJson(f.routes, f.url, alert)),
            ))
              expect(r?.status).toBe(202);
            const view = await f.controller.view(f.projectId, f.userId);
            expect(view.incidents[0]?.occurrences).toBe(4);
            const [rawInc] = await f.database.client<{ id: string; context: string }[]>`
            SELECT id, context FROM kabiro.monitoring_incident WHERE hook_id=${f.hookId} LIMIT 1`;
            expect(rawInc?.context.includes("must-not-persist")).toBe(false);

            const personal = await f.addSource("personal");
            await expect(
              f.controller.save(f.projectId, f.userId, {
                id: uid(),
                commandId: uid(),
                expectedVersion: 0,
                name: "Private",
                enabled: true,
                connectionIds: [personal.id],
              }),
            ).rejects.toThrow("never personal");

            // 2. Diagnosis ignores personal overrides and prepares unapproved Tickets.
            await createModelSettingsController(f.database).setPersonal(f.projectId, f.userId, {
              version: 0,
              planningModelId: "owned-personal-model",
              buildModelId: "owned-personal-model",
            });
            const skills = createSkillController(f.database);
            const privSkill = { libraryId: uid(), revisionId: uid() };
            await skills.library.save(
              {
                ...privSkill,
                expectedRevision: 0,
                scope: "personal",
                content: {
                  key: "personal-guidance",
                  name: "Private",
                  description: "Private",
                  instructions: "No.",
                  roles: ["planning"],
                  references: [],
                },
              },
              f.userId,
            );
            await skills.chooseLibrary(
              {
                libraryId: privSkill.libraryId,
                scope: "personal",
                projectId: f.projectId,
                role: "planning",
                state: "enable",
              },
              f.userId,
              f.projectId,
            );
            let diagnoses = 0;
            const worker = makeWorker({
              prepare: async (input) => {
                diagnoses++;
                expect([
                  input.modelId,
                  input.assignments[0]?.connectionId,
                  input.skillAssignment.revisionIds.includes(privSkill.revisionId),
                ]).toEqual(["owned-shared-model", f.source.id, false]);
                await input.authorize();
                await input.usage.begin();
                await input.usage.settle("completed");
                return diagnosis;
              },
            });
            await worker.project(f.projectId);
            const [prepared] = await f.database.client<
              { state: string; ticketId: string | null }[]
            >`
            SELECT state, ticket_id AS "ticketId" FROM kabiro.monitoring_incident WHERE id=${must(rawInc?.id)}`;
            expect([
              diagnoses,
              prepared?.state,
              (
                await f.database
                  .client`SELECT id FROM kabiro.ticket WHERE id=${must(prepared?.ticketId ?? undefined)} AND approved_requirement_revision_id IS NOT NULL`
              ).length,
            ]).toEqual([1, "prepared", 0]);

            // 3. Input clarification requires consulting declared MCP source.
            const authority = await f.controller.authorize(await f.receive("clarify"));
            const alias = mcpSourceAlias(f.source.id, "read_issue");
            let reqs = 0;
            await withMockHttpServer(
              async (request) => {
                const body = await request.json();
                reqs++;
                return chatCompletionResponse(
                  Boolean(body.stream),
                  { id: `owned-clarify-${reqs}`, model: "owned-planning" },
                  reqs === 1
                    ? {
                        toolCalls: [
                          {
                            id: "call-1",
                            type: "function",
                            function: { name: alias, arguments: '{"id":"42"}' },
                          },
                        ],
                      }
                    : {
                        toolCalls: [
                          {
                            id: "obj-1",
                            type: "function",
                            function: {
                              name: "generate_object",
                              arguments: JSON.stringify({
                                output: {
                                  kind: "requirement",
                                  message: "Prepared.",
                                  citations: [],
                                  ticket: { title: "Handle missing invoices", description: "Fix." },
                                  requirement: {
                                    summary: "Return null.",
                                    acceptanceCriteria: ["Return null."],
                                    nonGoals: [],
                                  },
                                },
                              }),
                            },
                          },
                        ],
                      },
                );
              },
              async ({ url }) => {
                const noCode = deny("No code");
                const res = await clarifyProjectInput({
                  ...authority,
                  database: f.database,
                  title: "Invoice feedback",
                  context: "Issue 42",
                  instructions: "Read issue 42.",
                  sourceIds: [f.source.id],
                  modelId: "owned-planning",
                  connection: { baseURL: `${url}/v1`, apiKey: "owned-key" },
                  mcp: f.mcp,
                  skills: [],
                  skillAssignment: {
                    revisionIds: [],
                    requiredRevisionIds: [],
                    projectContext: {},
                    codeAccess: false,
                  },
                  code: { codePaths: noCode, code: noCode },
                  signal: AbortSignal.timeout(5000),
                  authorize: async () => {},
                  usage: { begin: async () => {}, record: async () => {}, settle: async () => {} },
                });
                expect([res.outcome, f.sourceCalls()]).toEqual(["ticket", 1]);
              },
            );

            // 4. OTLP /v1/traces ingests error spans and merges observed service topology.
            const otlpRes = await postJson(f.routes, `${f.url}/v1/traces`, {
              resourceSpans: [
                {
                  resource: {
                    attributes: [{ key: "service.name", value: { stringValue: "billing-api" } }],
                  },
                  scopeSpans: [
                    {
                      spans: [
                        {
                          traceId: "4bf92f3577b34da6a3ce929d0e0e4736",
                          spanId: "00f067aa0ba902b7",
                          name: "POST /charges",
                          kind: 2,
                          status: { code: 2, message: "Stripe timeout on checkout" },
                          attributes: [{ key: "peer.service", value: { stringValue: "postgres" } }],
                        },
                      ],
                    },
                  ],
                },
              ],
            });
            expect(otlpRes?.status).toBe(200);
            expect(await otlpRes?.json()).toMatchObject({ incidentsAccepted: 1 });
            const [topo] = await f.database.client<
              { otel_topology: { services?: unknown[] } | null }[]
            >`
            SELECT otel_topology FROM kabiro.project WHERE id = ${f.projectId}`;
            expect((topo?.otel_topology?.services ?? []).length).toBeGreaterThanOrEqual(1);
            await f.database
              .client`DELETE FROM kabiro.monitoring_incident WHERE project_id=${f.projectId} AND state='queued'`;

            // 5. Revocation mid-diagnosis blocks publication & rotation disables old URL.
            const revInc = await f.receive("revoked");
            const revWorker = makeWorker({
              prepare: async (input) => {
                await input.authorize();
                await f.database
                  .client`UPDATE kabiro.library_item SET connection_state='revoked' WHERE id=${f.source.id}`;
                return diagnosis;
              },
            });
            await revWorker.project(f.projectId);
            expect(
              (
                await f.database.client<
                  { state: string }[]
                >`SELECT state FROM kabiro.monitoring_incident WHERE id=${revInc}`
              )[0]?.state,
            ).toBe("blocked");
            await f.controller.change(f.projectId, f.hookId, f.userId, "rotate", {
              commandId: uid(),
              expectedVersion: 1,
            });
            expect((await postJson(f.routes, f.url, alert))?.status).toBe(404);
          } finally {
            await Promise.all(workers.map((w) => w.close()));
          }
        }),
      ),
    60_000,
  );

  test("shutdown aborts and joins an in-flight diagnosis", async () => {
    const [entered, finish] = [Promise.withResolvers<AbortSignal>(), Promise.withResolvers<void>()];
    try {
      await withEnv(workerEnv, () =>
        withOwnedResource(monitoringFixture, async (f) => {
          const fail = deny("No side effects");
          const worker = createMonitoringWorker(f.database, {
            mcp: f.mcp,
            code: { codePaths: fail, code: fail },
            signingKey: "owned-worker-key",
            prepare: async (input) => {
              if (!input.signal) throw new Error("Missing signal");
              entered.resolve(input.signal);
              await finish.promise;
              throw new Error("Interrupted");
            },
          });
          await f.receive("shutdown");
          const work = worker.project(f.projectId);
          const signal = await entered.promise;
          let drained = false;
          const closing = worker.close().then(() => {
            drained = true;
          });
          expect(signal.aborted).toBe(true);
          finish.resolve();
          await Promise.all([work, closing]);
          expect(drained).toBe(true);
        }),
      );
    } finally {
      finish.resolve();
    }
  }, 60_000);
});
