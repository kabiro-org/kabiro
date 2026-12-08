import { expect, test } from "bun:test";
import { zeroDrizzle } from "@rocicorp/zero/server/adapters/drizzle";
import { desktopBackgroundKeys } from "#domain/interface/background";
import { zeroQueries, zeroSchema } from "#zero-schema";
import { zeroServerMutators } from "#zero-schema/server";
import { createProjectService } from "../../apps/kabiro/src/planning/projects/service";
import type { KabiroServices } from "../../apps/kabiro/src/platform/server-functions/context";
import {
  type ServerResult,
  serverCall,
} from "../../apps/kabiro/src/platform/server-functions/result";
import { kabiroProcess } from "../fixtures/kabiro-process";
import {
  compiledKabiroEndpoint,
  decodeKabiroResponse as decodeResponse,
  kabiroFunctionRequest,
} from "../fixtures/server-functions";
import { fixtureValue } from "../fixtures/value";

const uid = () => crypto.randomUUID();
type Db = ReturnType<Awaited<ReturnType<typeof kabiroProcess>>["connect"]>;

async function withBgDb<T>(run: (db: Db) => Promise<T>, maxConnections?: number) {
  const owned = await kabiroProcess();
  const database = owned.connect(maxConnections);
  try {
    return await run(database);
  } finally {
    await database.client.end();
    await owned.dispose();
  }
}

test("new Projects spread persistent backgrounds across the catalogue, including concurrent registrations", async () => {
  await withBgDb(async (database) => {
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
    const origin = "https://kabiro.test";
    const endpoint = await compiledKabiroEndpoint({
      origin,
      services: { projects: service } as unknown as KabiroServices,
      session: async () => ({ user: { id: manager } }),
      maintenance: async () => false,
      requireFresh: async () => {},
    });
    const native = async <T>(name: string, args: unknown[]) => {
      const result = await decodeResponse<ServerResult<T>>(
        await endpoint(await kabiroFunctionRequest(origin, name, args)),
      );
      if (!result) throw new Error("Owned Project function returned no result");
      return serverCall(Promise.resolve(result));
    };
    const create = (i: number) =>
      native<{ id: string; desktopBackgroundKey: string }>("registerProject", [
        {
          slug: `background-${i}`,
          name: `Background ${i}`,
          repositoryUrl: `https://forge.test/kabiro/background-${i}`,
          defaultBranch: "main",
          actorTemplatePath: ".kabiro/actor-template.json",
        },
      ]);
    const first = [];
    for (let i = 0; i < 6; i++) first.push(await create(i));
    expect(new Set(first.map((p) => p.desktopBackgroundKey)).size).toBe(6);
    const projects = [
      ...first,
      ...(await Promise.all(Array.from({ length: 12 }, (_, i) => create(i + 6)))),
    ];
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
    expect(memberships).toHaveLength(projects.length);
    expect(memberships.map((m) => m.project_id).sort()).toEqual(projects.map((p) => p.id).sort());
    for (const m of memberships)
      expect(m).toMatchObject({
        user_id: manager,
        role: "developer",
        manage_project: true,
        updated_by: manager,
      });
    for (const key of desktopBackgroundKeys)
      expect(projects.filter((p) => p.desktopBackgroundKey === key)).toHaveLength(3);
    await database.client`UPDATE kabiro.project SET name=name || ' renamed'`;
    const body = await native<{ projects: typeof projects }>("getProjects", []);
    for (const p of projects)
      expect(body.projects.find((r) => r.id === p.id)?.desktopBackgroundKey).toBe(
        p.desktopBackgroundKey,
      );
    await expect(
      database.client`UPDATE kabiro.project SET desktop_background_key='https://example.invalid/art.jpg' WHERE id=${fixtureValue(first[0], "first[0]").id}`.execute(),
    ).rejects.toThrow("check constraint");
  });
});

test("only active Project managers can change a shared background and unrelated Projects stay unchanged", async () => {
  await withBgDb(async (database) => {
    const manager = uid(),
      developer = uid(),
      outsider = uid(),
      administrator = uid(),
      projectId = uid(),
      otherProjectId = uid();
    const zero = zeroDrizzle(zeroSchema, database.db);
    const setBg = (userId: string, id: string, key: (typeof desktopBackgroundKeys)[number]) =>
      zero.transaction((tx) =>
        zeroServerMutators.projects.setBackground.fn({
          tx,
          ctx: { userId, systemManager: userId === outsider },
          args: { projectId: id, desktopBackgroundKey: key },
        }),
      );
    for (const u of [manager, developer, outsider, administrator])
      await database.client`INSERT INTO auth."user"(id,name,email) VALUES(${u},'Background member',${`${u}@background.test`})`;
    await database.client`UPDATE kabiro.account_access SET administrator_since=COALESCE(administrator_since,now()) WHERE user_id=${administrator}`;
    for (const id of [projectId, otherProjectId])
      await database.client`INSERT INTO kabiro.project(id,slug,name,repository_url,default_branch,actor_template_path,created_by,desktop_background_key)
        VALUES(${id},${`background-${id}`},'Shared background','https://example.invalid/background.git','main','.kabiro/actor-template.json',${manager},'seaport-at-sunrise')`;
    await database.client`INSERT INTO kabiro.project_membership(project_id,user_id,role,manage_project,updated_by)
      VALUES(${projectId},${manager},'product-contributor',true,${manager}),(${projectId},${developer},'developer',false,${manager})`;

    await setBg(manager, projectId, "gulf-of-marseille");
    expect(
      (
        await zero.run(
          zeroQueries.projects.list.fn({
            args: undefined,
            ctx: { userId: developer, systemManager: false },
          }),
        )
      )[0]?.desktopBackgroundKey,
    ).toBe("gulf-of-marseille");
    await expect(setBg(developer, projectId, "grand-canal-venice")).rejects.toThrow(
      "Project Manager access required",
    );
    await expect(setBg(outsider, projectId, "grand-canal-venice")).rejects.toThrow(
      "Project not found",
    );
    await expect(setBg(manager, otherProjectId, "grand-canal-venice")).rejects.toThrow(
      "Project not found",
    );
    await expect(setBg(administrator, uid(), "grand-canal-venice")).rejects.toThrow(
      "Project not found",
    );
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
    expect(shared).toBe("keelmen-by-moonlight");
    expect(other).toBe("seaport-at-sunrise");
    expect(
      await database.client`SELECT * FROM kabiro.user_desktop_state WHERE desktop_background_key IS NOT NULL`,
    ).toHaveLength(0);
  });
});

test("new Projects receive catalogue backgrounds without changing identities or personal preferences", async () => {
  await withBgDb(async (database) => {
    const creator = uid(),
      anotherCreator = uid(),
      projectId = uid(),
      otherProjectId = uid();
    for (const id of [creator, anotherCreator])
      await database.client`INSERT INTO auth."user"(id,name,email) VALUES(${id},'Existing owner',${`${id}@background.test`})`;
    for (const [id, user] of [
      [projectId, creator],
      [otherProjectId, anotherCreator],
    ] as const)
      await database.client`INSERT INTO kabiro.project(id,slug,name,repository_url,default_branch,actor_template_path,created_by)
        VALUES(${id},${`existing-${id}`},'Existing Project','https://example.invalid/existing.git','main','.kabiro/actor-template.json',${user})`;
    await database.client`INSERT INTO kabiro.user_desktop_state(user_id,project_id,desktop_background_key) VALUES(${creator},${projectId},'the-harvesters')`;
    const before = await database.client<
      { project: { id: string; created_by: string } }[]
    >`SELECT to_jsonb(project) AS project FROM kabiro.project project ORDER BY id`;
    const preferences =
      await database.client`SELECT * FROM kabiro.user_desktop_state WHERE desktop_background_key IS NOT NULL`;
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
      await database.client`SELECT * FROM kabiro.user_desktop_state WHERE desktop_background_key IS NOT NULL`,
    ).toEqual(preferences);
  }, 1);
});
