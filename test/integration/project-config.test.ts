import { expect, test } from "bun:test";
import type { desktopBackgroundKeys } from "#domain/interface";
import { clarifyProjectInput } from "../../apps/kabiro/src/agents/orchestrator/input";
import { createEnvironmentController } from "../../apps/kabiro/src/coding/environments/controller";
import type {
  EnvironmentSecrets,
  StoredEnvironment,
} from "../../apps/kabiro/src/coding/environments/openbao";
import { mcpSourceAlias } from "../../apps/kabiro/src/integrations/mcp/sources";
import { createPlanningService } from "../../apps/kabiro/src/planning/board/service";
import {
  chatCompletionResponse,
  createMemorySecrets,
  seedMember,
  seedProjectGraph,
  seedUser,
  uid,
  withMockHttpServer,
  withOwnedResource,
  withTestDb,
} from "../fixtures/integration-helpers";
import { monitoringFixture } from "../fixtures/monitoring";
import { fixtureValue } from "../fixtures/value";

test(
  "environment controller enforces scope/masking/CAS and project background changes enforce manager RBAC & allowlist",
  () =>
    withTestDb(async (db) => {
      const stored = new Map<string, StoredEnvironment>();
      const { userId: manager, projectId: projectID } = await db.client.begin((sql) =>
        seedProjectGraph(sql, {
          userName: "Manager",
          projectName: "Config project",
          repositoryUrl: "https://example.invalid/owned.git",
          desktopBackgroundKey: "seaport-at-sunrise",
          membership: { role: "product-contributor", manageProject: true },
        }),
      );
      const { projectId: otherProjectId } = await seedProjectGraph(db.client, {
        existingUserId: manager,
        projectName: "Other",
        repositoryUrl: "https://example.invalid/other.git",
        membership: false,
      });
      const [developer, contributor, outsider, administrator] = [
        await seedUser(db.client, { name: "Dev" }),
        await seedUser(db.client, { name: "Contrib" }),
        await seedUser(db.client, { name: "Outsider" }),
        await seedUser(db.client, { name: "Admin", admin: true }),
      ];
      await seedMember(db.client, projectID, developer, { role: "developer", updatedBy: manager });
      await seedMember(db.client, projectID, contributor, {
        role: "product-contributor",
        updatedBy: manager,
      });

      // 1. Environment controller scope, secret masking, concurrent CAS, revocation mid-write, and unconfigured OpenBao.
      const secrets: EnvironmentSecrets = createMemorySecrets(stored);
      const controller = createEnvironmentController(db, secrets);
      const input = {
        commandID: uid(),
        version: 0,
        variables: [
          { name: "API_KEY", value: "secret-runtime-value", runtime: true, verification: false },
        ],
      };
      await expect(controller.save(projectID, developer, "development", input)).rejects.toThrow(
        "Manager",
      );
      await expect(controller.get(projectID, outsider, "development")).rejects.toThrow("not found");
      await expect(controller.get(projectID, contributor, "development")).rejects.toThrow(
        "Developer",
      );

      const saved = await controller.save(projectID, manager, "development", input);
      expect([
        saved.version,
        JSON.stringify(saved).includes("secret-runtime-value"),
        (await controller.get(projectID, developer, "development")).canManage,
        (await controller.get(projectID, manager, "main-preview")).variables,
        JSON.stringify(
          await db.client`SELECT environments AS value FROM kabiro.project WHERE id=${projectID}`,
        ).includes("secret-runtime-value"),
      ]).toEqual([1, false, false, [], false]);

      await expect(
        controller.save(projectID, manager, "development", {
          ...input,
          commandID: uid(),
          version: 0,
        }),
      ).rejects.toThrow("changed");
      const next = {
        commandID: uid(),
        version: 1,
        variables: input.variables.map(({ value: _v, ...meta }) => meta),
      };
      const concurrent = await Promise.allSettled([
        controller.save(projectID, manager, "development", next),
        controller.save(projectID, manager, "development", { ...next, commandID: uid() }),
      ]);
      expect([
        concurrent.map((i) => i.status).sort(),
        (await controller.get(projectID, manager, "development")).version,
      ]).toEqual([["fulfilled", "rejected"], 2]);
      const [committed] = await db.client<
        { secretKey: string | null }[]
      >`SELECT environments->'development'->>'secretKey' AS "secretKey" FROM kabiro.project WHERE id=${projectID}`;
      expect(
        fixtureValue(committed?.secretKey ? stored.get(committed.secretKey) : undefined, "secret")
          .bundle.variables[0]?.value,
      ).toBe("secret-runtime-value");

      const [blocked, release] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
      const delayed = createEnvironmentController(db, {
        ...secrets,
        async create(k, v) {
          stored.set(k, v);
          blocked.resolve();
          await release.promise;
        },
      });
      const pending = delayed.save(projectID, manager, "development", {
        ...next,
        version: 2,
        commandID: uid(),
      });
      await blocked.promise;
      await db.client`UPDATE kabiro.project_membership SET manage_project=false WHERE project_id=${projectID} AND user_id=${manager}`;
      release.resolve();
      await expect(pending).rejects.toThrow();
      await db.client`UPDATE kabiro.project_membership SET manage_project=true WHERE project_id=${projectID} AND user_id=${manager}`;
      expect((await controller.get(projectID, manager, "development")).version).toBe(2);
      await expect(
        createEnvironmentController(db, {
          configured: false,
          read: secrets.read,
          create: secrets.create,
        }).save(projectID, manager, "main-preview", { ...input, commandID: uid() }),
      ).rejects.toThrow("not configured");

      // 2. Project background changes enforce manager authorization and artwork allowlist.
      const planning = createPlanningService(db);
      const setBg = async (
        userId: string,
        id: string,
        key: (typeof desktopBackgroundKeys)[number],
      ) => planning.setProjectBackground(userId, { projectId: id, desktopBackgroundKey: key });
      await setBg(manager, projectID, "gulf-of-marseille");
      expect((await planning.listProjects(developer)).projects[0]?.desktopBackgroundKey).toBe(
        "gulf-of-marseille",
      );
      await expect(
        setBg(manager, projectID, "https://example.invalid/art.jpg" as never),
      ).rejects.toThrow("Choose a background from the Project artwork collection");
      await expect(setBg(developer, projectID, "grand-canal-venice")).rejects.toThrow(
        "Project Manager access required",
      );
      for (const [actor, pid] of [
        [outsider, projectID],
        [manager, otherProjectId],
        [administrator, uid()],
      ] as const)
        await expect(setBg(actor, pid, "grand-canal-venice")).rejects.toThrow("Project not found");
      await setBg(administrator, projectID, "keelmen-by-moonlight");
      await db.client`UPDATE auth."user" SET disabled_at=now() WHERE id=${manager}`;
      await expect(setBg(manager, projectID, "the-harvesters")).rejects.toThrow(
        "Account access is disabled",
      );
    }),
  60_000,
);

test.each([
  { consult: true, explicit: true },
  { consult: false, explicit: true },
  { consult: false, explicit: false },
])(
  "Input clarification requires source evidence (consulted=$consult, explicit=$explicit) and retains plain-text requests",
  ({ consult, explicit }) =>
    withOwnedResource(monitoringFixture, async (f) => {
      const authority = await f.controller.authorize(await f.receive());
      const alias = mcpSourceAlias(f.source.id, "read_issue");
      let requests = 0;
      const noCode = async () => {
        throw new Error("No code");
      };
      const reqOut = {
        kind: "requirement",
        message: "Prepared.",
        citations: [],
        ticket: { title: "Handle missing invoices", description: "Avoid dereferencing." },
        requirement: {
          summary: "Return null.",
          acceptanceCriteria: ["Missing invoices return null."],
          nonGoals: [],
        },
      };
      await withMockHttpServer(
        async (request) => {
          const body = await request.json();
          requests++;
          if (requests === 1) expect(body.tool_choice).toBe("required");
          return chatCompletionResponse(
            Boolean(body.stream),
            { id: `owned-clarify-${requests}`, model: "owned-planning" },
            {
              ...(consult && requests === 1
                ? {
                    toolCalls: [
                      {
                        id: "call-1",
                        type: "function",
                        function: { name: alias, arguments: '{"id":"42"}' },
                      },
                    ],
                  }
                : { content: JSON.stringify({ output: reqOut }) }),
              usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 },
            },
          );
        },
        async ({ url }) => {
          const res = await clarifyProjectInput({
            ...authority,
            database: f.database,
            title: explicit ? "Invoice feedback" : "I".repeat(300),
            context: "Issue 42",
            instructions: "Read issue 42.",
            sourceIds: explicit ? [f.source.id] : [],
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
          expect([
            res.outcome,
            Boolean(res.requirements),
            res.title.length <= 200,
            f.sourceCalls(),
            (await f.database.client`SELECT id FROM kabiro.ticket`).length,
          ]).toEqual([
            consult ? "ticket" : "insufficient-context",
            consult,
            true,
            consult ? 1 : 0,
            0,
          ]);
        },
      );

      if (consult && explicit) {
        const hookId = uid();
        const url = fixtureValue(
          (
            await f.controller.save(f.projectId, f.userId, {
              id: hookId,
              commandId: uid(),
              expectedVersion: 0,
              name: "Feedback",
              enabled: true,
              connectionIds: [],
            })
          ).url,
          "url",
        );
        const send = (request: string, timestamp: string) =>
          f.routes.intake(
            new Request(url, {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({
                title: "Task feedback",
                timestamp,
                context: { request, token: "private-token" },
                request: { headers: { authorization: "private-auth" }, body: "private-body" },
              }),
            }),
          );
        const [first, second] = ["Show remaining count above.", "Show completed count below."];
        for (const [text, ts, accepted, duplicates] of [
          [first, "1", 1, 0],
          [second, "2", 1, 0],
          [first, "3", 0, 1],
        ] as const)
          expect(await (await send(text, ts))?.json()).toMatchObject({ accepted, duplicates });
        const rows = await f.database.client<
          { context: string; occurrences: number; state: string }[]
        >`
          SELECT context,occurrences::int,state FROM kabiro.monitoring_incident WHERE hook_id=${hookId} ORDER BY received_at,id`;
        expect([
          rows.length,
          rows.map((r) => JSON.parse(r.context).context.request),
          rows.map((r) => r.occurrences),
          rows.every((r) => r.state === "queued"),
          JSON.stringify(rows).includes("private-"),
        ]).toEqual([2, [first, second], [2, 1], true, false]);
        for (const table of ["ticket", "change", "agent_turn"])
          expect(await f.database.client.unsafe(`SELECT id FROM kabiro.${table}`)).toHaveLength(0);
      }
    }),
);
