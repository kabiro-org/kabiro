import { expect, test } from "bun:test";
import { environmentManifest, environmentMetadata } from "#domain/project/environment";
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
  const projectID = uid(),
    manager = uid();
  const stored = new Map<string, StoredEnvironment>();
  const addMember = async (role: "developer" | "product-contributor" | null, manage = false) => {
    const id = uid();
    await database.client`INSERT INTO auth."user"(id, name, email, email_verified) VALUES (${id}, 'Owned environment test', ${`${id}@environment.test`}, true)`;
    if (role)
      await database.client`INSERT INTO kabiro.project_membership(project_id, user_id, role, manage_project, updated_by)
        VALUES (${projectID}, ${id}, ${role}, ${manage}, ${manager})`;
    return id;
  };
  try {
    await database.client.begin(async (sql) => {
      await sql`INSERT INTO auth."user"(id, name, email, email_verified) VALUES (${manager}, 'Owned environment manager', ${`${manager}@environment.test`}, true)`;
      await sql`INSERT INTO kabiro.project(id, slug, name, repository_url, default_branch, actor_template_path, created_by)
        VALUES (${projectID}, ${`environment-${projectID}`}, 'Owned environment', 'https://example.invalid/owned.git', 'main', '.kabiro/actor-template.json', ${manager})`;
      await sql`INSERT INTO kabiro.project_membership(project_id, user_id, role, manage_project, updated_by)
        VALUES (${projectID}, ${manager}, 'product-contributor', true, ${manager})`;
    });
    return await run({ database, projectID, manager, stored, addMember });
  } finally {
    await database.client.end();
    await host.dispose();
  }
}

test("environment writes persist intent, recover ambiguous outcomes, mask reads and enforce scope", async () => {
  await withEnvDb(async ({ database, projectID, manager, stored, addMember }) => {
    const developer = await addMember("developer");
    const contributor = await addMember("product-contributor");
    const outsider = await addMember(null);
    let loseResponse = true,
      writes = 0;
    const secrets: EnvironmentSecrets = {
      configured: true,
      read: async (k) => stored.get(k),
      async create(key, value) {
        const [intent] = await database.client`SELECT id FROM kabiro.operation
          WHERE kind='environments.write' AND idempotency_key=${`environments.write:${key}`}`;
        expect(intent).toBeDefined();
        writes += 1;
        stored.set(key, value);
        if (loseResponse) {
          loseResponse = false;
          throw new Error("Lost acknowledgement");
        }
      },
    };
    const controller = createEnvironmentController(
      database,
      secrets,
      "owned-environment-signing-key",
    );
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
    const result = await controller.save(projectID, manager, "development", input);
    expect(result).toMatchObject({ version: 1, pending: false });
    expect(result).not.toHaveProperty("preparation");
    expect(JSON.stringify(result)).not.toContain("secret-");
    expect(writes).toBe(1);
    expect((await controller.save(projectID, manager, "development", input)).version).toBe(1);
    expect(writes).toBe(1);
    expect((await controller.get(projectID, developer, "development")).canManage).toBe(false);
    expect((await controller.get(projectID, manager, "main-preview")).variables).toEqual([]);
    const rows = await database.client`SELECT row_to_json(row) AS value FROM kabiro.operation row
      WHERE kind='environments.write' AND scope_type='project_environment' AND scope_id LIKE ${`${projectID}:%`}`;
    expect(JSON.stringify(rows)).not.toContain("secret-runtime-value");

    const next = {
      ...input,
      commandID: uid(),
      version: 1,
      variables: input.variables.map(({ value: _v, ...meta }) => meta),
    };
    const concurrent = await Promise.allSettled([
      controller.save(projectID, manager, "development", next),
      controller.save(projectID, manager, "development", { ...next, commandID: uid() }),
    ]);
    expect(concurrent.filter((i) => i.status === "fulfilled")).toHaveLength(1);
    expect((await controller.get(projectID, manager, "development")).version).toBe(2);
    expect([...stored.values()].at(-1)?.bundle.variables[0]?.value).toBe("secret-runtime-value");
    const [winner] = await database.client<Array<{ commandID: string }>>`
      SELECT id AS "commandID" FROM kabiro.operation
      WHERE kind='environments.write' AND scope_type='project_environment' AND scope_id=${`${projectID}:development`}
        AND (payload->>'baseVersion')::bigint=1 AND state='committed'`;
    if (!winner) throw new Error("Concurrent winner missing");

    await database.client`UPDATE kabiro.operation SET state='write-intended', active_key=${`environments.write:${projectID}:development`}, completed_at=NULL
      WHERE id=${winner.commandID} AND kind='environments.write'`;
    await database.client`UPDATE kabiro.project_environment SET version=1, updated_at=now() WHERE project_id=${projectID} AND environment='development'`;
    const recovered = createEnvironmentController(
      database,
      secrets,
      "owned-environment-signing-key",
    );
    await recovered.recover();
    expect((await recovered.get(projectID, manager, "development")).version).toBe(2);

    const blocked = Promise.withResolvers<void>(),
      release = Promise.withResolvers<void>();
    const delayed = createEnvironmentController(
      database,
      {
        ...secrets,
        async create(key, value) {
          blocked.resolve();
          await release.promise;
          stored.set(key, value);
        },
      },
      "owned-environment-signing-key",
    );
    const delayedInput = { ...next, version: 2, commandID: uid() };
    const saving = delayed.save(projectID, manager, "development", delayedInput).then(
      () => "saved",
      () => "discarded",
    );
    await blocked.promise;
    expect((await controller.get(projectID, manager, "development")).pendingCommandID).toBe(
      delayedInput.commandID,
    );
    await expect(
      controller.discard(projectID, developer, "development", delayedInput.commandID),
    ).rejects.toThrow("Manager");
    expect(
      (await controller.discard(projectID, manager, "development", delayedInput.commandID)).pending,
    ).toBe(false);
    release.resolve();
    expect(await saving).toBe("discarded");
    await recovered.recover();
    expect((await controller.get(projectID, manager, "development")).version).toBe(2);
    await expect(controller.save(projectID, manager, "development", delayedInput)).rejects.toThrow(
      "changed",
    );

    for (const revoked of ["management", "account"] as const) {
      const commandID = uid();
      const secretKey = `projects/${projectID}/development/${commandID}`;
      const previous = fixtureValue(
        stored.get(`projects/${projectID}/development/${winner.commandID}`),
        "winner secret",
      );
      stored.set(secretKey, { ...previous, commandID });
      await database.client`INSERT INTO kabiro.operation(id,kind,scope_type,scope_id,idempotency_key,active_key,state,payload,created_by)
        SELECT ${commandID},kind,scope_type,scope_id,${`environments.write:${secretKey}`},${`environments.write:${projectID}:development`},'write-intended',
          jsonb_set(jsonb_set(payload,'{baseVersion}','2'::jsonb),'{secretKey}',to_jsonb(${secretKey}::text)),created_by
        FROM kabiro.operation WHERE id=${winner.commandID} AND kind='environments.write'`;
      if (revoked === "management")
        await database.client`UPDATE kabiro.project_membership SET manage_project=false WHERE project_id=${projectID} AND user_id=${manager}`;
      else
        await database.client`UPDATE kabiro.account_access SET disabled_at=now() WHERE user_id=${manager}`;
      await recovered.recover();
      const [env] = await database.client<
        Array<{ version: number }>
      >`SELECT version FROM kabiro.project_environment WHERE project_id=${projectID} AND environment='development'`;
      expect(Number(env?.version)).toBe(2);
      const [intent] = await database.client<
        Array<{ state: string }>
      >`SELECT state FROM kabiro.operation WHERE id=${commandID} AND kind='environments.write'`;
      expect(intent?.state).toBe("discarded");
      await database.client`UPDATE kabiro.project_membership SET manage_project=true WHERE project_id=${projectID} AND user_id=${manager}`;
      await database.client`UPDATE kabiro.account_access SET disabled_at=NULL WHERE user_id=${manager}`;
    }
    const unavailable = createEnvironmentController(
      database,
      { configured: false, read: secrets.read, create: secrets.create },
      "owned-environment-signing-key",
    );
    await expect(
      unavailable.save(projectID, manager, "main-preview", { ...input, commandID: uid() }),
    ).rejects.toThrow("not configured");
  });
}, 60_000);

test("environment retries preserve exact versions and manifests, and settlement rolls back on the locked transaction", async () => {
  await withEnvDb(async ({ database, projectID, manager, stored }) => {
    const writes: string[] = [];
    let unconfirmed = false;
    const secrets: EnvironmentSecrets = {
      configured: true,
      read: async (k) => stored.get(k),
      async create(key, value) {
        const [intent] = await database.client<
          Array<{ state: string; manifest: unknown; secretKey: string }>
        >`
          SELECT state, payload->'manifest' AS manifest, payload->>'secretKey' AS "secretKey"
          FROM kabiro.operation WHERE id=${value.commandID} AND kind='environments.write'`;
        expect(intent?.state).toBe("write-intended");
        expect(intent?.secretKey).toBe(key);
        expect(intent?.manifest).toEqual(environmentMetadata(value.bundle));
        expect(typeof intent?.manifest).toBe("object");
        writes.push(key);
        if (unconfirmed) throw new Error("Write outcome unknown");
        stored.set(key, value);
      },
    };
    const controller = createEnvironmentController(database, secrets, "owned-retry-signing-key");
    const initial = {
      commandID: uid(),
      version: 0,
      variables: [
        {
          name: "RUNTIME_KEY",
          value: "protected-runtime-value",
          runtime: true,
          verification: false,
        },
        {
          name: "VERIFICATION_KEY",
          value: "protected-verification-value",
          runtime: false,
          verification: true,
        },
      ],
    };
    await controller.save(projectID, manager, "development", initial);
    const originalKey = `projects/${projectID}/development/${initial.commandID}`;
    const original = fixtureValue(stored.get(originalKey), "original stored environment");
    const version = 2_147_483_640;
    await database.client`UPDATE kabiro.project_environment SET version=${version}, updated_at=now() WHERE project_id=${projectID} AND environment='development'`;
    const active = await controller.get(projectID, manager, "development");
    expect(active.version).toBe(version);
    expect(active).not.toHaveProperty("preparation");
    expect(active.variables).toEqual(environmentMetadata(original.bundle).variables);

    const next = {
      commandID: uid(),
      version,
      variables: initial.variables.map(({ value: _v, ...meta }) => meta),
    };
    await expect(
      controller.save(projectID, manager, "development", { ...next, version: version - 1 }),
    ).rejects.toThrow("changed");
    expect(writes).toHaveLength(1);
    unconfirmed = true;
    await expect(controller.save(projectID, manager, "development", next)).rejects.toThrow(
      "unconfirmed",
    );
    const pending = await controller.get(projectID, manager, "development");
    expect(pending).toMatchObject({ version, pendingCommandID: next.commandID });
    expect(pending).not.toHaveProperty("preparation");
    expect((await controller.get(projectID, manager, "main-preview")).pending).toBe(false);
    await controller.recover();
    expect(writes).toHaveLength(2);
    await expect(
      controller.save(projectID, manager, "development", {
        ...next,
        variables: next.variables.map((v) => ({ ...v, verification: false })),
      }),
    ).rejects.toThrow("changed");
    await expect(
      controller.save(projectID, manager, "development", { ...next, commandID: uid() }),
    ).rejects.toThrow("changed");
    await expect(
      controller.discard(projectID, manager, "main-preview", next.commandID),
    ).rejects.toThrow("changed");
    expect(writes).toHaveLength(2);

    await database.client`CREATE FUNCTION kabiro.reject_environment_commit() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
      IF NEW.kind = 'environments.write' AND NEW.state = 'committed' THEN RAISE EXCEPTION 'owned settlement rollback'; END IF;
      RETURN NEW; END $$`;
    await database.client`CREATE TRIGGER owned_environment_commit_failure BEFORE UPDATE ON kabiro.operation
      FOR EACH ROW EXECUTE FUNCTION kabiro.reject_environment_commit()`;
    unconfirmed = false;
    const replay = {
      variables: next.variables.map(({ name, runtime, verification }) => ({
        name,
        verification,
        runtime,
      })),
      version,
      commandID: next.commandID,
    };
    await expect(controller.save(projectID, manager, "development", replay)).rejects.toMatchObject({
      cause: { message: "owned settlement rollback" },
    });
    const nextKey = `projects/${projectID}/development/${next.commandID}`;
    expect(writes).toEqual([originalKey, nextKey, nextKey]);
    expect(stored.get(nextKey)?.bundle).toEqual(original.bundle);
    const [unchanged] = await database.client<
      Array<{ version: number; secretKey: string; manifest: unknown }>
    >`
      SELECT version, secret_key AS "secretKey", manifest FROM kabiro.project_environment WHERE project_id=${projectID} AND environment='development'`;
    expect(Number(unchanged?.version)).toBe(version);
    expect(unchanged?.secretKey).toBe(originalKey);
    expect(environmentManifest.parse(unchanged?.manifest)).toEqual(
      environmentMetadata(original.bundle),
    );
    const [intent] = await database.client<Array<{ state: string; committedAt: Date | null }>>`
      SELECT state, completed_at AS "committedAt" FROM kabiro.operation WHERE id=${next.commandID} AND kind='environments.write'`;
    expect(intent).toEqual({ state: "write-intended", committedAt: null });
    await database.client`DROP TRIGGER owned_environment_commit_failure ON kabiro.operation`;
    await database.client`DROP FUNCTION kabiro.reject_environment_commit()`;
    await controller.recover();

    const result = await controller.get(projectID, manager, "development");
    expect(result).toMatchObject({
      version: version + 1,
      pending: false,
      variables: active.variables,
    });
    expect(result).not.toHaveProperty("preparation");
    expect(JSON.stringify(result)).not.toContain("protected-");
    expect((await controller.save(projectID, manager, "development", replay)).version).toBe(
      version + 1,
    );
    expect(writes).toHaveLength(3);
    expect(stored.get(originalKey)).toEqual(original);
    const [committed] = await database.client<Array<{ state: string; committedAt: Date | null }>>`
      SELECT state, completed_at AS "committedAt" FROM kabiro.operation WHERE id=${next.commandID} AND kind='environments.write'`;
    expect(committed?.state).toBe("committed");
    expect(committed?.committedAt).not.toBeNull();
  });
}, 60_000);
