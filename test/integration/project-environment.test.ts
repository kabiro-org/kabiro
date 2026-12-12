import { expect, test } from "bun:test";
import { createEnvironmentController } from "../../apps/kabiro/src/coding/environments/controller";
import type {
  EnvironmentSecrets,
  StoredEnvironment,
} from "../../apps/kabiro/src/coding/environments/openbao";
import { kabiroProcess } from "../fixtures/kabiro-process";
import { fixtureValue } from "../fixtures/value";

const uid = () => crypto.randomUUID();
type Db = ReturnType<Awaited<ReturnType<typeof kabiroProcess>>["connect"]>;

async function withEnvDb<T>(
  run: (ctx: {
    database: Db;
    projectID: string;
    manager: string;
    stored: Map<string, StoredEnvironment>;
    addMember: (
      role: "developer" | "product-contributor" | null,
      manage?: boolean,
    ) => Promise<string>;
  }) => Promise<T>,
) {
  const host = await kabiroProcess();
  const database = host.connect();
  const projectID = uid();
  const manager = uid();
  const stored = new Map<string, StoredEnvironment>();
  const addMember = async (role: "developer" | "product-contributor" | null, manage = false) => {
    const id = uid();
    await database.client`INSERT INTO auth."user"(id, name, email, email_verified) VALUES (${id}, 'Env test', ${`${id}@environment.test`}, true)`;
    if (role)
      await database.client`INSERT INTO kabiro.project_membership(project_id, user_id, role, manage_project, updated_by)
        VALUES (${projectID}, ${id}, ${role}, ${manage}, ${manager})`;
    return id;
  };
  try {
    await database.client.begin(async (sql) => {
      await sql`INSERT INTO auth."user"(id, name, email, email_verified) VALUES (${manager}, 'Env manager', ${`${manager}@environment.test`}, true)`;
      await sql`INSERT INTO kabiro.project(id, slug, name, repository_url, default_branch, actor_template_path, created_by)
        VALUES (${projectID}, ${`env-${projectID}`}, 'Env project', 'https://example.invalid/owned.git', 'main', '.kabiro/actor-template.json', ${manager})`;
      await sql`INSERT INTO kabiro.project_membership(project_id, user_id, role, manage_project, updated_by)
        VALUES (${projectID}, ${manager}, 'product-contributor', true, ${manager})`;
    });
    return await run({ database, projectID, manager, stored, addMember });
  } finally {
    await database.client.end();
    await host.dispose();
  }
}

test("environment controller enforces scope, masks secrets, preserves masked values and fences concurrent versions", async () => {
  await withEnvDb(async ({ database, projectID, manager, stored, addMember }) => {
    const developer = await addMember("developer");
    const contributor = await addMember("product-contributor");
    const outsider = await addMember(null);
    const secrets: EnvironmentSecrets = {
      configured: true,
      read: async (k) => stored.get(k),
      create: async (k, v) => {
        stored.set(k, v);
      },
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
    await expect(controller.get(projectID, outsider, "development")).rejects.toThrow("not found");
    await expect(controller.get(projectID, contributor, "development")).rejects.toThrow(
      "Developer",
    );

    const saved = await controller.save(projectID, manager, "development", input);
    expect(saved).toMatchObject({ version: 1, pending: false });
    expect(JSON.stringify(saved)).not.toContain("secret-runtime-value");
    expect((await controller.get(projectID, developer, "development")).canManage).toBe(false);
    expect((await controller.get(projectID, manager, "main-preview")).variables).toEqual([]);
    expect(
      JSON.stringify(
        await database.client`SELECT row_to_json(row) AS value FROM kabiro.project_environment row
          WHERE project_id=${projectID}`,
      ),
    ).not.toContain("secret-runtime-value");

    // Stale version fails; concurrent saves at version 1 admit exactly one and preserve masked value.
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
    expect(concurrent.filter((i) => i.status === "fulfilled")).toHaveLength(1);
    expect(concurrent.filter((i) => i.status === "rejected")).toHaveLength(1);
    expect((await controller.get(projectID, manager, "development")).version).toBe(2);
    const [committed] = await database.client<Array<{ secretKey: string }>>`
      SELECT secret_key AS "secretKey" FROM kabiro.project_environment
      WHERE project_id=${projectID} AND environment='development'`;
    const winner = fixtureValue(
      committed?.secretKey ? stored.get(committed.secretKey) : undefined,
      "winner secret",
    );
    expect(winner.bundle.variables[0]?.value).toBe("secret-runtime-value");
    expect(winner.fingerprint).toMatch(/^[0-9a-f]{64}$/);

    // Authority revocation mid-save blocks commit; unconfigured store is rejected.
    const blocked = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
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

    await expect(controller.discard(projectID, developer, "development", uid())).rejects.toThrow(
      "Manager",
    );
    expect((await controller.discard(projectID, manager, "development", uid())).pending).toBe(
      false,
    );

    const unavailable = createEnvironmentController(
      database,
      { configured: false, read: secrets.read, create: secrets.create },
      "env-signing-key",
    );
    await expect(
      unavailable.save(projectID, manager, "main-preview", { ...input, commandID: uid() }),
    ).rejects.toThrow("not configured");
  });
}, 60_000);
