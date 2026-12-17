import { expect, test } from "bun:test";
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
  chatCompletionResponse,
  seedMember,
  seedProjectGraph,
  seedUser,
  type TestDb,
  uid,
  withMockHttpServer,
  withOwnedResource,
  withTestDb,
} from "../fixtures/integration-helpers";
import { monitoringFixture } from "../fixtures/monitoring";
import { fixtureValue } from "../fixtures/value";

const withDb = <T>(run: (db: TestDb) => Promise<T>, maxConnections?: number) =>
  withTestDb((db) => run(db), maxConnections !== undefined ? { maxConnections } : undefined);

test(
  "environment controller enforces scope, masks secrets, preserves masked values and fences concurrent versions",
  () =>
    withDb(async (db) => {
      const stored = new Map<string, StoredEnvironment>();
      const { userId: manager, projectId: projectID } = await db.client.begin((sql) =>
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
        const id = await seedUser(db.client, { name: "Env test" });
        if (role)
          await seedMember(db.client, projectID, id, {
            role,
            manageProject: manage,
            updatedBy: manager,
          });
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
      const controller = createEnvironmentController(db, secrets, "env-signing-key");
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
      const [committed] = await db.client<{ secretKey: string | null }[]>`
      SELECT environments->'development'->>'secretKey' AS "secretKey" FROM kabiro.project WHERE id=${projectID}`;
      expect(
        fixtureValue(
          committed?.secretKey ? stored.get(committed.secretKey) : undefined,
          "winner secret",
        ).bundle.variables[0]?.value,
      ).toBe("secret-runtime-value");

      const [blocked, release] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
      const delayed = createEnvironmentController(
        db,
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
      await db.client`UPDATE kabiro.project_membership SET manage_project=false WHERE project_id=${projectID} AND user_id=${manager}`;
      release.resolve();
      await expect(pending).rejects.toThrow();
      await db.client`UPDATE kabiro.project_membership SET manage_project=true WHERE project_id=${projectID} AND user_id=${manager}`;
      expect((await controller.get(projectID, manager, "development")).version).toBe(2);

      const unavailable = createEnvironmentController(
        db,
        { configured: false, read: secrets.read, create: secrets.create },
        "env-signing-key",
      );
      await expect(
        unavailable.save(projectID, manager, "main-preview", { ...input, commandID: uid() }),
      ).rejects.toThrow("not configured");
    }),
  60_000,
);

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
          return chatCompletionResponse(
            false,
            { id: `owned-clarify-${requests}`, model: "owned-planning" },
            {
              ...(call
                ? {
                    toolCalls: [
                      {
                        id: "owned-input-call",
                        type: "function",
                        function: { name: alias, arguments: '{"id":"42"}' },
                      },
                    ],
                  }
                : { content: JSON.stringify({ output: requirementOutput }) }),
              usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 },
            },
          );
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
          expect([
            result.outcome,
            Boolean(result.requirements),
            result.title.length <= 200,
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
    for (const [text, ts, accepted, duplicates] of [
      [first, "first", 1, 0],
      [second, "second", 1, 0],
      [first, "third", 0, 1],
    ] as const)
      expect(await (await send(text, ts))?.json()).toMatchObject({ accepted, duplicates });
    const rows = await f.database.client<{ context: string; occurrences: number; state: string }[]>`
      SELECT meta->>'context' AS context,occurrences::integer,state FROM kabiro.monitoring_incident WHERE hook_id=${hookId} ORDER BY received_at,id`;
    expect([
      rows.length,
      rows.map((r) => JSON.parse(r.context).context.request),
      rows.map((r) => r.occurrences),
      rows.every((r) => r.state === "queued"),
      JSON.stringify(rows).includes("private-"),
    ]).toEqual([2, [first, second], [2, 1], true, false]);
    for (const table of ["ticket", "change", "agent_turn"])
      expect(await f.database.client.unsafe(`SELECT id FROM kabiro.${table}`)).toHaveLength(0);
  }));

test("new Projects spread persistent backgrounds across the catalogue, including concurrent registrations", () =>
  withDb(async (db) => {
    const manager = await seedUser(db.client, { name: "Project manager", admin: true });
    const service = createProjectService({
      database: db,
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
    const memberships = await db.client<
      {
        project_id: string;
        user_id: string;
        role: string;
        manage_project: boolean;
        updated_by: string;
      }[]
    >`SELECT project_id,user_id,role,manage_project,updated_by FROM kabiro.project_membership`;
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
      expect(projects.filter((p) => p.desktopBackgroundKey === key).length).toBeGreaterThanOrEqual(
        1,
      );
    expect(
      projects.every((p) => desktopBackgroundKeys.some((key) => key === p.desktopBackgroundKey)),
    ).toBe(true);
    await db.client`UPDATE kabiro.project SET name=name || ' renamed'`;
    const body = await service.list(manager);
    for (const p of projects)
      expect(body.projects.find((r) => r.id === p.id)?.desktopBackgroundKey).toBe(
        p.desktopBackgroundKey,
      );
    await expect(
      createPlanningService(db).setProjectBackground(manager, {
        projectId: fixtureValue(first[0], "first[0]").id,
        desktopBackgroundKey: "https://example.invalid/art.jpg" as never,
      }),
    ).rejects.toThrow("Choose a background from the Project artwork collection");
  }));

test("only active Project managers can change a shared background and unrelated Projects stay unchanged", () =>
  withDb(async (db) => {
    const [manager, developer, outsider, administrator] = [
      await seedUser(db.client, { name: "Background member" }),
      await seedUser(db.client, { name: "Background member" }),
      await seedUser(db.client, { name: "Background member" }),
      await seedUser(db.client, { name: "Background member", admin: true }),
    ];
    const [projectId, otherProjectId] = [uid(), uid()];
    const planning = createPlanningService(db);
    const setBg = (userId: string, id: string, key: (typeof desktopBackgroundKeys)[number]) =>
      planning.setProjectBackground(userId, { projectId: id, desktopBackgroundKey: key });
    for (const id of [projectId, otherProjectId])
      await seedProjectGraph(db.client, {
        existingUserId: manager,
        projectId: id,
        projectSlug: `background-${id}`,
        projectName: "Shared background",
        repositoryUrl: "https://example.invalid/background.git",
        desktopBackgroundKey: "seaport-at-sunrise",
        membership: false,
      });
    await seedMember(db.client, projectId, manager, {
      role: "product-contributor",
      manageProject: true,
      updatedBy: manager,
    });
    await seedMember(db.client, projectId, developer, {
      role: "developer",
      manageProject: false,
      updatedBy: manager,
    });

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
      await db.client.unsafe(`UPDATE auth."user" SET ${column}=now() WHERE id=$1`, [manager]);
      await expect(setBg(manager, projectId, "the-harvesters")).rejects.toThrow(
        "Account access is disabled",
      );
      await db.client.unsafe(`UPDATE auth."user" SET ${column}=NULL WHERE id=$1`, [manager]);
    }
    await db.client`UPDATE kabiro.project_membership SET manage_project=false WHERE project_id=${projectId} AND user_id=${manager}`;
    await expect(setBg(manager, projectId, "the-harvesters")).rejects.toThrow(
      "Project Manager access required",
    );
    const keys = await Promise.all(
      [projectId, otherProjectId].map(
        async (id) =>
          (
            await db.client<
              { key: string }[]
            >`SELECT desktop_background_key AS key FROM kabiro.project WHERE id=${id}`
          )[0]?.key,
      ),
    );
    expect(keys).toEqual(["keelmen-by-moonlight", "seaport-at-sunrise"]);
  }));

test("new Projects receive catalogue backgrounds without changing identities", () =>
  withDb(async (db) => {
    const [creator, anotherCreator, projectId, otherProjectId] = [
      await seedUser(db.client, { name: "Existing owner" }),
      await seedUser(db.client, { name: "Existing owner" }),
      uid(),
      uid(),
    ];
    for (const [id, user] of [
      [projectId, creator],
      [otherProjectId, anotherCreator],
    ] as const)
      await db.client`INSERT INTO kabiro.project(id,slug,name,repository_url,default_branch,actor_template_path,created_by)
        VALUES(${id},${`existing-${id}`},'Existing Project','https://example.invalid/existing.git','main','.kabiro/actor-template.json',${user})`;
    const before = await db.client<{ project: { id: string; created_by: string } }[]>`
      SELECT to_jsonb(project) AS project FROM kabiro.project project ORDER BY id`;
    const backgrounds = await Promise.all(
      [projectId, otherProjectId].map(
        async (id) =>
          fixtureValue(
            (
              await db.client<
                { key: string }[]
              >`SELECT desktop_background_key AS key FROM kabiro.project WHERE id=${id}`
            )[0],
            "row",
          ).key,
      ),
    );
    expect([
      backgrounds.every((k) => desktopBackgroundKeys.some((dk) => dk === k)),
      backgrounds.length,
      before.map((r) => r.project.id).sort(),
      before.map((r) => r.project.created_by).sort(),
      (
        await db.client`SELECT project_id FROM kabiro.project_membership WHERE project_id IN (${projectId},${otherProjectId})`
      ).length,
    ]).toEqual([true, 2, [projectId, otherProjectId].sort(), [creator, anotherCreator].sort(), 0]);
    expect(
      await db.client`SELECT to_jsonb(project) AS project FROM kabiro.project project ORDER BY id`,
    ).toEqual(before);
  }, 1));

test("project registration validates default branch, slug match, and manager/account authority without writes", () =>
  withDb(async (db) => {
    const userID = await seedUser(db.client, { name: "Owned registration manager", admin: true });
    const makeSvc = (overrides: Partial<Parameters<typeof createProjectService>[0]> = {}) =>
      createProjectService({
        database: db,
        localRepositoryOrigin: "https://forge.invalid",
        forgeOwner: "owned",
        readDefaultBranch: async () => "main",
        onRegistered: async () => {},
        ...overrides,
      });
    const input = (slug: string, defaultBranch = "main") => ({
      slug,
      name: "Owned Project",
      repositoryUrl: `https://forge.invalid/owned/${slug}.git`,
      defaultBranch,
      actorTemplatePath: ".kabiro/actor-template.json",
    });

    // Rejects slug mismatch, branch mismatch, and unavailable Forge lookup without persisting rows
    for (const [slug, readDefaultBranch, expected] of [
      [
        "mismatched-slug",
        async () => "main",
        { code: "invalid", message: "Project repository name must match its slug." },
      ],
      [
        `branch-mismatch-${uid().slice(0, 8)}`,
        async () => "trunk",
        { code: "invalid", message: "Project branch must match the repository default branch." },
      ],
      [
        `branch-unavail-${uid().slice(0, 8)}`,
        async () => {
          throw new Error("Forge lookup failed");
        },
        { code: "unavailable" },
      ],
    ] as const) {
      let prepared = 0;
      const req =
        slug === "mismatched-slug"
          ? { ...input(slug), repositoryUrl: "https://forge.invalid/owned/other-name.git" }
          : input(slug);
      await expect(
        makeSvc({ readDefaultBranch, onRegistered: async () => void prepared++ }).register(
          userID,
          req,
        ),
      ).rejects.toMatchObject(expected);
      expect(prepared).toBe(0);
    }
    expect(await db.client`SELECT id FROM kabiro.project`).toHaveLength(0);

    // Rejects non-manager, account-disabled, and directory-disabled actors before Forge lookup
    for (const [sqlUpdate, expected] of [
      [
        `UPDATE auth."user" SET administrator_since=NULL WHERE id=$1`,
        "System Manager access required",
      ],
      [
        `UPDATE auth."user" SET administrator_since=now(), disabled_at=now() WHERE id=$1`,
        "Account access is disabled",
      ],
      [
        `UPDATE auth."user" SET disabled_at=NULL, directory_disabled_at=now() WHERE id=$1`,
        "Account access is disabled",
      ],
    ] as const) {
      await db.client.unsafe(sqlUpdate, [userID]);
      let reads = 0;
      await expect(
        makeSvc({
          readDefaultBranch: async () => {
            reads++;
            return "main";
          },
        }).register(userID, input(`revoked-${uid().slice(0, 8)}`)),
      ).rejects.toMatchObject({ code: "forbidden", message: expected });
      expect(reads).toBe(0);
    }
    await db.client`UPDATE auth."user" SET directory_disabled_at=NULL WHERE id=${userID}`;

    // Admits non-main default branch and persists ActorTemplate without creating runtime attempts
    let prepared = 0;
    const project = await makeSvc({
      readDefaultBranch: async () => "trunk",
      onRegistered: async () => void prepared++,
    }).register(userID, input(`native-${uid().slice(0, 8)}`, "trunk"));
    expect([project.defaultBranch, project.actorTemplatePath, prepared]).toEqual([
      "trunk",
      ".kabiro/actor-template.json",
      1,
    ]);
    expect(await db.client`SELECT id FROM kabiro.runtime_attempt`).toHaveLength(0);
  }));
