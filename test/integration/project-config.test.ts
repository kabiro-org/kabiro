import { describe, expect, test } from "bun:test";
import { desktopBackgroundKeys } from "#domain/interface";
import { clarifyProjectInput } from "../../apps/kabiro/src/agents/orchestrator/input";
import { createEnvironmentController } from "../../apps/kabiro/src/coding/environments/controller";
import type {
  EnvironmentSecrets,
  StoredEnvironment,
} from "../../apps/kabiro/src/coding/environments/openbao";
import { mcpSourceAlias } from "../../apps/kabiro/src/integrations/mcp/sources";
import { createPlanningService } from "../../apps/kabiro/src/planning/board/service";
import { createProjectService } from "../../apps/kabiro/src/planning/projects/service";
import {
  seedProjectGraph,
  withMockHttpServer,
  withOwnedResource,
} from "../fixtures/integration-helpers";
import { kabiroProcess } from "../fixtures/kabiro-process";
import { monitoringFixture } from "../fixtures/monitoring";
import { fixtureValue } from "../fixtures/value";

const uid = () => crypto.randomUUID();
type Db = ReturnType<Awaited<ReturnType<typeof kabiroProcess>>["connect"]>;

const withDb = <T>(run: (db: Db) => Promise<T>, maxConnections?: number) =>
  withOwnedResource(kabiroProcess, async (host) => {
    const database = host.connect(maxConnections);
    try {
      return await run(database);
    } finally {
      await database.client.end();
    }
  });

describe("project environment", () => {
  test(
    "environment controller enforces scope, masks secrets, preserves masked values and fences concurrent versions",
    () =>
      withDb(async (database) => {
        const stored = new Map<string, StoredEnvironment>();
        const { userId: manager, projectId: projectID } = await database.client.begin((sql) =>
          seedProjectGraph(sql, {
            userName: "Env manager",
            projectName: "Env project",
            repositoryUrl: "https://example.invalid/owned.git",
            membership: { role: "product-contributor", manageProject: true },
          }),
        );
        const addMember = async (
          role: "developer" | "product-contributor" | null,
          manage = false,
        ) => {
          const id = uid();
          await database.client`INSERT INTO auth."user"(id, name, email, email_verified) VALUES (${id}, 'Env test', ${`${id}@environment.test`}, true)`;
          if (role)
            await database.client`INSERT INTO kabiro.project_membership(project_id, user_id, role, manage_project, updated_by) VALUES (${projectID}, ${id}, ${role}, ${manage}, ${manager})`;
          return id;
        };

        const [developer, contributor, outsider] = [
          await addMember("developer"),
          await addMember("product-contributor"),
          await addMember(null),
        ];
        const secrets: EnvironmentSecrets = {
          configured: true,
          read: async (k) => stored.get(k),
          create: async (k, v) => void stored.set(k, v),
        };
        const controller = createEnvironmentController(database, secrets, "env-signing-key");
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
        await expect(controller.get(projectID, outsider, "development")).rejects.toThrow(
          "not found",
        );
        await expect(controller.get(projectID, contributor, "development")).rejects.toThrow(
          "Developer",
        );

        const saved = await controller.save(projectID, manager, "development", input);
        expect(saved).toMatchObject({ version: 1 });
        expect(JSON.stringify(saved)).not.toContain("secret-runtime-value");
        expect((await controller.get(projectID, developer, "development")).canManage).toBe(false);
        expect((await controller.get(projectID, manager, "main-preview")).variables).toEqual([]);
        expect(
          JSON.stringify(
            await database.client`SELECT environments AS value FROM kabiro.project WHERE id=${projectID}`,
          ),
        ).not.toContain("secret-runtime-value");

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
        expect(concurrent.map((i) => i.status).sort()).toEqual(["fulfilled", "rejected"]);
        expect((await controller.get(projectID, manager, "development")).version).toBe(2);
        const [committed] = await database.client<Array<{ secretKey: string | null }>>`
        SELECT environments->'development'->>'secretKey' AS "secretKey" FROM kabiro.project WHERE id=${projectID}`;
        const winner = fixtureValue(
          committed?.secretKey ? stored.get(committed.secretKey) : undefined,
          "winner secret",
        );
        expect(winner.bundle.variables[0]?.value).toBe("secret-runtime-value");
        expect(winner.fingerprint).toMatch(/^[0-9a-f]{64}$/);

        const [blocked, release] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
        const delayed = createEnvironmentController(
          database,
          {
            ...secrets,
            async create(k, v) {
              stored.set(k, v);
              blocked.resolve();
              await release.promise;
            },
          },
          "env-signing-key",
        );
        const pending = delayed.save(projectID, manager, "development", {
          ...next,
          version: 2,
          commandID: uid(),
        });
        await blocked.promise;
        await database.client`UPDATE kabiro.project_membership SET manage_project=false WHERE project_id=${projectID} AND user_id=${manager}`;
        release.resolve();
        await expect(pending).rejects.toThrow();
        await database.client`UPDATE kabiro.project_membership SET manage_project=true WHERE project_id=${projectID} AND user_id=${manager}`;
        expect((await controller.get(projectID, manager, "development")).version).toBe(2);

        const unavailable = createEnvironmentController(
          database,
          { configured: false, read: secrets.read, create: secrets.create },
          "env-signing-key",
        );
        await expect(
          unavailable.save(projectID, manager, "main-preview", { ...input, commandID: uid() }),
        ).rejects.toThrow("not configured");
      }),
    60_000,
  );
});

describe("project input", () => {
  test.each([
    { consult: true, explicit: true },
    { consult: false, explicit: true },
    { consult: false, explicit: false },
  ])(
    "Input clarification requires selected and inherited-required source evidence: consulted=$consult, explicit=$explicit",
    ({ consult, explicit }) =>
      withOwnedResource(monitoringFixture, async (f) => {
        const authority = await f.controller.authorize(await f.receive());
        const alias = mcpSourceAlias(f.source.id, "read_issue");
        let requests = 0;
        const requirementOutput = {
          kind: "requirement",
          message: "Prepared requirements.",
          citations: [],
          ticket: {
            title: "Handle missing invoices",
            description: "Avoid dereferencing an absent invoice.",
          },
          requirement: {
            summary: "Return null for missing invoices.",
            acceptanceCriteria: ["Missing invoices return null."],
            nonGoals: [],
          },
        };
        const noCode = async () => {
          throw new Error("No code access");
        };
        await withMockHttpServer(
          async (request) => {
            const body = await request.json();
            requests++;
            if (requests === 1) expect(body.tool_choice).toBe("required");
            const call = consult && requests === 1;
            return Response.json({
              id: `owned-clarify-${requests}`,
              object: "chat.completion",
              created: 1,
              model: "owned-planning",
              choices: [
                {
                  index: 0,
                  message: call
                    ? {
                        role: "assistant",
                        content: null,
                        tool_calls: [
                          {
                            id: "owned-input-call",
                            type: "function",
                            function: { name: alias, arguments: '{"id":"42"}' },
                          },
                        ],
                      }
                    : { role: "assistant", content: JSON.stringify({ output: requirementOutput }) },
                  finish_reason: call ? "tool_calls" : "stop",
                },
              ],
              usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 },
            });
          },
          async ({ url }) => {
            const result = await clarifyProjectInput({
              ...authority,
              database: f.database,
              title: explicit ? "Invoice feedback" : "I".repeat(300),
              context: "Issue 42",
              instructions: "Read issue 42 and prepare requirements.",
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
              observe: async () => {},
              usage: { begin: async () => {}, record: async () => {}, settle: async () => {} },
            });
            expect(result.outcome).toBe(consult ? "ticket" : "insufficient-context");
            expect(Boolean(result.requirements)).toBe(consult);
            expect(result.title.length).toBeLessThanOrEqual(200);
            expect(f.sourceCalls()).toBe(consult ? 1 : 0);
            expect(await f.database.client`SELECT id FROM kabiro.ticket`).toHaveLength(0);
          },
        );
      }),
  );

  test("Input intake retains plain-text requests and does not coalesce different feedback", () =>
    withOwnedResource(monitoringFixture, async (f) => {
      const hookId = uid();
      const url = fixtureValue(
        (
          await f.controller.save(f.projectId, f.userId, {
            id: hookId,
            commandId: uid(),
            expectedVersion: 0,
            name: "Product feedback",
            enabled: true,
            connectionIds: [],
          })
        ).url,
        "saved.url",
      );
      const send = (request: string, timestamp: string) =>
        f.routes.intake(
          new Request(url, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              title: "Task feedback",
              timestamp,
              context: { request, token: "private-token-sentinel" },
              request: {
                headers: { authorization: "private-auth-sentinel" },
                body: "private-http-body-sentinel",
              },
            }),
          }),
        );
      const first = "Show the remaining count above the list, independent of its filter.";
      const second = "Show the completed count below the list.";
      expect(await (await send(first, "first"))?.json()).toMatchObject({
        accepted: 1,
        duplicates: 0,
      });
      expect(await (await send(second, "second"))?.json()).toMatchObject({
        accepted: 1,
        duplicates: 0,
      });
      expect(await (await send(first, "third"))?.json()).toMatchObject({
        accepted: 0,
        duplicates: 1,
      });
      const rows = await f.database.client<
        { context: string; occurrences: number; state: string }[]
      >`
        SELECT meta->>'context' AS context,occurrences::integer,state FROM kabiro.monitoring_incident WHERE hook_id=${hookId} ORDER BY received_at,id`;
      expect(rows).toHaveLength(2);
      expect(rows.map((r) => JSON.parse(r.context).context.request)).toEqual([first, second]);
      expect(rows.map((r) => r.occurrences)).toEqual([2, 1]);
      expect(rows.every((r) => r.state === "queued")).toBe(true);
      expect(JSON.stringify(rows)).not.toContain("private-");
      for (const table of ["ticket", "change", "agent_turn"])
        expect(await f.database.client.unsafe(`SELECT id FROM kabiro.${table}`)).toHaveLength(0);
    }));
});

describe("project backgrounds", () => {
  test("new Projects spread persistent backgrounds across the catalogue, including concurrent registrations", () =>
    withDb(async (database) => {
      const manager = uid();
      await database.client`INSERT INTO auth."user"(id,name,email) VALUES(${manager},'Project manager',${`${manager}@background.test`})`;
      await database.client`UPDATE kabiro.account_access SET administrator_since=COALESCE(administrator_since,now()) WHERE user_id=${manager}`;
      const service = createProjectService({
        database,
        localRepositoryOrigin: "https://forge.test",
        forgeOwner: "kabiro",
        readDefaultBranch: async () => "main",
        onRegistered: async () => {},
      });
      const create = (i: number) =>
        service.register(manager, {
          slug: `background-${i}`,
          name: `Background ${i}`,
          repositoryUrl: `https://forge.test/kabiro/background-${i}`,
          defaultBranch: "main",
          actorTemplatePath: ".kabiro/actor-template.json",
        });
      const first = [];
      for (let i = 0; i < 6; i++) first.push(await create(i));
      expect(new Set(first.map((p) => p.desktopBackgroundKey)).size).toBe(6);
      const concurrent = await Promise.all(Array.from({ length: 12 }, (_, i) => create(i + 6)));
      const projects = [...first, ...concurrent];
      const memberships = await database.client<
        {
          project_id: string;
          user_id: string;
          role: string;
          manage_project: boolean;
          updated_by: string;
        }[]
      >`
        SELECT project_id,user_id,role,manage_project,updated_by FROM kabiro.project_membership`;
      expect(memberships.map((m) => m.project_id).sort()).toEqual(projects.map((p) => p.id).sort());
      for (const m of memberships)
        expect(m).toMatchObject({
          user_id: manager,
          role: "developer",
          manage_project: true,
          updated_by: manager,
        });
      expect(new Set(concurrent.map((p) => p.desktopBackgroundKey)).size).toBeGreaterThanOrEqual(2);
      for (const key of desktopBackgroundKeys)
        expect(
          projects.filter((p) => p.desktopBackgroundKey === key).length,
        ).toBeGreaterThanOrEqual(1);
      expect(
        projects.every((p) => desktopBackgroundKeys.some((key) => key === p.desktopBackgroundKey)),
      ).toBe(true);
      await database.client`UPDATE kabiro.project SET name=name || ' renamed'`;
      const body = await service.list(manager);
      for (const p of projects)
        expect(body.projects.find((r) => r.id === p.id)?.desktopBackgroundKey).toBe(
          p.desktopBackgroundKey,
        );
      await expect(
        createPlanningService(database).setProjectBackground(manager, {
          projectId: fixtureValue(first[0], "first[0]").id,
          desktopBackgroundKey: "https://example.invalid/art.jpg" as never,
        }),
      ).rejects.toThrow("Choose a background from the Project artwork collection");
    }));

  test("only active Project managers can change a shared background and unrelated Projects stay unchanged", () =>
    withDb(async (database) => {
      const [manager, developer, outsider, administrator, projectId, otherProjectId] = [
        uid(),
        uid(),
        uid(),
        uid(),
        uid(),
        uid(),
      ];
      const planning = createPlanningService(database);
      const setBg = (userId: string, id: string, key: (typeof desktopBackgroundKeys)[number]) =>
        planning.setProjectBackground(userId, { projectId: id, desktopBackgroundKey: key });
      for (const u of [manager, developer, outsider, administrator])
        await database.client`INSERT INTO auth."user"(id,name,email) VALUES(${u},'Background member',${`${u}@background.test`})`;
      await database.client`UPDATE kabiro.account_access SET administrator_since=COALESCE(administrator_since,now()) WHERE user_id=${administrator}`;
      for (const id of [projectId, otherProjectId])
        await seedProjectGraph(database.client, {
          existingUserId: manager,
          projectId: id,
          projectSlug: `background-${id}`,
          projectName: "Shared background",
          repositoryUrl: "https://example.invalid/background.git",
          desktopBackgroundKey: "seaport-at-sunrise",
          membership: false,
        });
      await database.client`INSERT INTO kabiro.project_membership(project_id,user_id,role,manage_project,updated_by)
        VALUES(${projectId},${manager},'product-contributor',true,${manager}),(${projectId},${developer},'developer',false,${manager})`;

      await setBg(manager, projectId, "gulf-of-marseille");
      expect((await planning.listProjects(developer)).projects[0]?.desktopBackgroundKey).toBe(
        "gulf-of-marseille",
      );
      await expect(setBg(developer, projectId, "grand-canal-venice")).rejects.toThrow(
        "Project Manager access required",
      );
      for (const [actor, pid] of [
        [outsider, projectId],
        [manager, otherProjectId],
        [administrator, uid()],
      ] as const)
        await expect(setBg(actor, pid, "grand-canal-venice")).rejects.toThrow("Project not found");
      await setBg(administrator, projectId, "keelmen-by-moonlight");
      await setBg(administrator, projectId, "keelmen-by-moonlight");

      for (const column of ["disabled_at", "directory_disabled_at"]) {
        await database.client.unsafe(
          `UPDATE kabiro.account_access SET ${column}=now() WHERE user_id=$1`,
          [manager],
        );
        await expect(setBg(manager, projectId, "the-harvesters")).rejects.toThrow(
          "Project not found",
        );
        await database.client.unsafe(
          `UPDATE kabiro.account_access SET ${column}=NULL WHERE user_id=$1`,
          [manager],
        );
      }
      await database.client`UPDATE kabiro.project_membership SET manage_project=false WHERE project_id=${projectId} AND user_id=${manager}`;
      await expect(setBg(manager, projectId, "the-harvesters")).rejects.toThrow(
        "Project Manager access required",
      );
      const [shared, other] = await Promise.all(
        [projectId, otherProjectId].map(
          async (id) =>
            (
              await database.client<
                { key: string }[]
              >`SELECT desktop_background_key AS key FROM kabiro.project WHERE id=${id}`
            )[0]?.key,
        ),
      );
      expect([shared, other]).toEqual(["keelmen-by-moonlight", "seaport-at-sunrise"]);
      expect(
        await database.client`SELECT user_id, desktop_background_key FROM kabiro.account_access WHERE desktop_background_key IS NOT NULL`,
      ).toHaveLength(0);
    }));

  test("new Projects receive catalogue backgrounds without changing identities or personal preferences", () =>
    withDb(async (database) => {
      const [creator, anotherCreator, projectId, otherProjectId] = [uid(), uid(), uid(), uid()];
      for (const id of [creator, anotherCreator])
        await database.client`INSERT INTO auth."user"(id,name,email) VALUES(${id},'Existing owner',${`${id}@background.test`})`;
      for (const [id, user] of [
        [projectId, creator],
        [otherProjectId, anotherCreator],
      ] as const)
        await database.client`INSERT INTO kabiro.project(id,slug,name,repository_url,default_branch,actor_template_path,created_by)
          VALUES(${id},${`existing-${id}`},'Existing Project','https://example.invalid/existing.git','main','.kabiro/actor-template.json',${user})`;
      await database.client`UPDATE kabiro.account_access SET desktop_background_key='the-harvesters' WHERE user_id=${creator}`;
      const before = await database.client<
        { project: { id: string; created_by: string } }[]
      >`SELECT to_jsonb(project) AS project FROM kabiro.project project ORDER BY id`;
      const preferences =
        await database.client`SELECT user_id, desktop_background_key FROM kabiro.account_access WHERE desktop_background_key IS NOT NULL ORDER BY user_id`;
      const backgrounds: string[] = [];
      for (const id of [projectId, otherProjectId]) {
        const [row] = await database.client<
          { key: string }[]
        >`SELECT desktop_background_key AS key FROM kabiro.project WHERE id=${id}`;
        expect(desktopBackgroundKeys.some((k) => k === row?.key)).toBe(true);
        backgrounds.push(fixtureValue(row, "row").key);
      }
      expect(backgrounds).toHaveLength(2);
      expect(before.map((r) => r.project.id).sort()).toEqual([projectId, otherProjectId].sort());
      expect(before.map((r) => r.project.created_by).sort()).toEqual(
        [creator, anotherCreator].sort(),
      );
      expect(
        await database.client`SELECT project_id FROM kabiro.project_membership WHERE project_id IN (${projectId},${otherProjectId})`,
      ).toHaveLength(0);
      expect(
        await database.client`SELECT to_jsonb(project) AS project FROM kabiro.project project ORDER BY id`,
      ).toEqual(before);
      expect(
        await database.client`SELECT user_id, desktop_background_key FROM kabiro.account_access WHERE desktop_background_key IS NOT NULL ORDER BY user_id`,
      ).toEqual(preferences);
    }, 1));
});
