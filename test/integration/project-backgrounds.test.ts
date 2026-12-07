import { expect, test } from "bun:test";
import { zeroDrizzle } from "@rocicorp/zero/server/adapters/drizzle";
import { desktopBackgroundKeys } from "#domain/interface/background";
import { zeroQueries, zeroSchema } from "#zero-schema";
import { zeroServerMutators } from "#zero-schema/server";
import { createProjectService } from "../../apps/kabiro/src/projects/service";
import type { KabiroServices } from "../../apps/kabiro/src/server-functions/context";
import { type ServerResult, serverCall } from "../../apps/kabiro/src/server-functions/result";
import { kabiroProcess } from "../fixtures/kabiro-process";
import {
  compiledKabiroEndpoint,
  decodeKabiroResponse as decodeResponse,
  kabiroFunctionRequest,
} from "../fixtures/server-functions";
import { fixtureValue } from "../fixtures/value";

test("new Projects spread persistent backgrounds across the catalogue, including concurrent registrations", async () => {
  const owned = await kabiroProcess();
  const database = owned.connect();
  const manager = crypto.randomUUID();
  try {
    await database.client`INSERT INTO auth."user"(id,name,email)
      VALUES(${manager},'Project manager',${`${manager}@background.test`})`;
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
    async function native<T>(name: string, args: unknown[]) {
      const result = await decodeResponse<ServerResult<T>>(
        await endpoint(await kabiroFunctionRequest(origin, name, args)),
      );
      if (!result) throw new Error("Owned Project function returned no result");
      return serverCall(Promise.resolve(result));
    }
    const create = async (index: number) => {
      return native<{ id: string; desktopBackgroundKey: string }>("registerProject", [
        {
          slug: `background-${index}`,
          name: `Background ${index}`,
          repositoryUrl: `https://forge.test/kabiro/background-${index}`,
          defaultBranch: "main",
          actorTemplatePath: ".kabiro/actor-template.json",
        },
      ]);
    };
    const first = [];
    for (let index = 0; index < 6; index++) first.push(await create(index));
    expect(new Set(first.map((project) => project.desktopBackgroundKey)).size).toBe(6);
    const concurrent = await Promise.all(
      Array.from({ length: 12 }, (_, index) => create(index + 6)),
    );
    const projects = [...first, ...concurrent];
    const memberships = await database.client<
      {
        project_id: string;
        user_id: string;
        role: string;
        manage_project: boolean;
        updated_by: string;
      }[]
    >`SELECT project_id,user_id,role,manage_project,updated_by
      FROM kabiro.project_membership`;
    expect(memberships).toHaveLength(projects.length);
    expect(memberships.map((membership) => membership.project_id).sort()).toEqual(
      projects.map((project) => project.id).sort(),
    );
    for (const membership of memberships)
      expect(membership).toMatchObject({
        user_id: manager,
        role: "developer",
        manage_project: true,
        updated_by: manager,
      });
    for (const key of desktopBackgroundKeys)
      expect(projects.filter((project) => project.desktopBackgroundKey === key)).toHaveLength(3);
    await database.client`UPDATE kabiro.project SET name=name || ' renamed'`;
    const body = await native<{ projects: typeof projects }>("getProjects", []);
    for (const project of projects)
      expect(body.projects.find((row) => row.id === project.id)?.desktopBackgroundKey).toBe(
        project.desktopBackgroundKey,
      );
    await expect(
      database.client`UPDATE kabiro.project SET desktop_background_key='https://example.invalid/art.jpg'
        WHERE id=${fixtureValue(first[0], "first[0]").id}`.execute(),
    ).rejects.toThrow("check constraint");
  } finally {
    await database.client.end();
    await owned.dispose();
  }
});

test("only active Project managers can change a shared background and unrelated Projects stay unchanged", async () => {
  const owned = await kabiroProcess();
  const database = owned.connect();
  const manager = crypto.randomUUID();
  const developer = crypto.randomUUID();
  const outsider = crypto.randomUUID();
  const administrator = crypto.randomUUID();
  const projectId = crypto.randomUUID();
  const otherProjectId = crypto.randomUUID();
  const zero = zeroDrizzle(zeroSchema, database.db);
  const setBackground = (userId: string, id: string, key: (typeof desktopBackgroundKeys)[number]) =>
    zero.transaction((tx) =>
      zeroServerMutators.projects.setBackground.fn({
        tx,
        ctx: { userId, systemManager: userId === outsider },
        args: { projectId: id, desktopBackgroundKey: key },
      }),
    );
  try {
    for (const user of [manager, developer, outsider, administrator])
      await database.client`INSERT INTO auth."user"(id,name,email)
        VALUES(${user},'Background member',${`${user}@background.test`})`;
    await database.client`UPDATE kabiro.account_access SET administrator_since=COALESCE(administrator_since,now()) WHERE user_id=${administrator}`;
    for (const id of [projectId, otherProjectId])
      await database.client`INSERT INTO kabiro.project(
        id,slug,name,repository_url,default_branch,actor_template_path,created_by,desktop_background_key)
        VALUES(${id},${`background-${id}`},'Shared background','https://example.invalid/background.git',
          'main','.kabiro/actor-template.json',${manager},'seaport-at-sunrise')`;
    await database.client`INSERT INTO kabiro.project_membership(project_id,user_id,role,manage_project,updated_by)
      VALUES(${projectId},${manager},'product-contributor',true,${manager}),
        (${projectId},${developer},'developer',false,${manager})`;
    const member = { userId: developer, systemManager: false };
    await setBackground(manager, projectId, "gulf-of-marseille");
    expect(
      (await zero.run(zeroQueries.projects.list.fn({ args: undefined, ctx: member })))[0]
        ?.desktopBackgroundKey,
    ).toBe("gulf-of-marseille");
    for (const user of [developer, outsider])
      await expect(setBackground(user, projectId, "grand-canal-venice")).rejects.toThrow(
        user === developer ? "Project Manager access required" : "Project not found",
      );
    await expect(setBackground(manager, otherProjectId, "grand-canal-venice")).rejects.toThrow(
      "Project not found",
    );
    await expect(
      setBackground(administrator, crypto.randomUUID(), "grand-canal-venice"),
    ).rejects.toThrow("Project not found");
    await setBackground(administrator, projectId, "keelmen-by-moonlight");
    await setBackground(administrator, projectId, "keelmen-by-moonlight");
    for (const column of ["disabled_at", "directory_disabled_at"]) {
      await database.client.unsafe(
        `UPDATE kabiro.account_access SET ${column}=now() WHERE user_id=$1`,
        [manager],
      );
      await expect(setBackground(manager, projectId, "the-harvesters")).rejects.toThrow(
        "Project not found",
      );
      await database.client.unsafe(
        `UPDATE kabiro.account_access SET ${column}=NULL WHERE user_id=$1`,
        [manager],
      );
    }
    await database.client`UPDATE kabiro.project_membership SET manage_project=false
      WHERE project_id=${projectId} AND user_id=${manager}`;
    await expect(setBackground(manager, projectId, "the-harvesters")).rejects.toThrow(
      "Project Manager access required",
    );
    const [shared, other] = await Promise.all(
      [projectId, otherProjectId].map(async (id) => {
        const [row] = await database.client<{ key: string }[]>`
          SELECT desktop_background_key AS key FROM kabiro.project WHERE id=${id}`;
        return row?.key;
      }),
    );
    expect(shared).toBe("keelmen-by-moonlight");
    expect(other).toBe("seaport-at-sunrise");
    expect(
      await database.client`SELECT * FROM kabiro.operation WHERE kind='user.ui_preference'`,
    ).toHaveLength(0);
  } finally {
    await database.client.end();
    await owned.dispose();
  }
});

test("new Projects receive catalogue backgrounds without changing identities or personal preferences", async () => {
  const owned = await kabiroProcess();
  const database = owned.connect(1);
  const creator = crypto.randomUUID();
  const anotherCreator = crypto.randomUUID();
  const projectId = crypto.randomUUID();
  const otherProjectId = crypto.randomUUID();
  try {
    for (const id of [creator, anotherCreator])
      await database.client`INSERT INTO auth."user"(id,name,email)
        VALUES(${id},'Existing owner',${`${id}@background.test`})`;
    await database.client`INSERT INTO kabiro.operation(
        id,kind,scope_type,scope_id,idempotency_key,active_key,state,payload,created_by)
      VALUES(${crypto.randomUUID()},'user.ui_preference','user',${creator},
        ${`user.ui_preference:${creator}`},NULL,'saved',
        jsonb_build_object('userId',${creator}::text,'desktopBackgroundKey','the-harvesters'),
        ${creator})`;
    for (const [id, user] of [
      [projectId, creator],
      [otherProjectId, anotherCreator],
    ] as const)
      await database.client`INSERT INTO kabiro.project(
        id,slug,name,repository_url,default_branch,actor_template_path,created_by)
        VALUES(${id},${`existing-${id}`},'Existing Project','https://example.invalid/existing.git',
          'main','.kabiro/actor-template.json',${user})`;
    const before = await database.client<{ project: { id: string; created_by: string } }[]>`
      SELECT to_jsonb(project) AS project FROM kabiro.project project ORDER BY id`;
    const preferences =
      await database.client`SELECT * FROM kabiro.operation WHERE kind='user.ui_preference'`;
    const backgrounds: string[] = [];
    for (const id of [projectId, otherProjectId]) {
      const [row] = await database.client<{ key: string }[]>`
        SELECT desktop_background_key AS key FROM kabiro.project WHERE id=${id}`;
      expect(desktopBackgroundKeys.some((key) => key === row?.key)).toBe(true);
      backgrounds.push(fixtureValue(row, "row").key);
    }
    // Direct database fixtures use a valid fixed default. Product registration
    // exercises the shared allocation policy in the first test above.
    expect(backgrounds).toHaveLength(2);
    expect(before.map((row) => row.project.id).sort()).toEqual([projectId, otherProjectId].sort());
    expect(before.map((row) => row.project.created_by).sort()).toEqual(
      [creator, anotherCreator].sort(),
    );
    expect(
      await database.client`SELECT project_id FROM kabiro.project_membership
        WHERE project_id IN (${projectId},${otherProjectId})`,
    ).toHaveLength(0);
    expect(
      await database.client`SELECT to_jsonb(project) AS project
        FROM kabiro.project project ORDER BY id`,
    ).toEqual(before);
    expect(
      await database.client`SELECT * FROM kabiro.operation WHERE kind='user.ui_preference'`,
    ).toEqual(preferences);
  } finally {
    await database.client.end();
    await owned.dispose();
  }
});
