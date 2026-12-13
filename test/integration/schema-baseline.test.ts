import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { eq, is, sql } from "drizzle-orm";
import { getTableConfig, PgTable } from "drizzle-orm/pg-core";
import postgres from "postgres";
import { createDatabase, drizzleTransaction } from "#db/client";
import { baselineDigest, readMigration, shippedMigrations } from "#db/migrations";
import * as schema from "#db/schema";
import { desktopBackgroundKeys } from "#domain/interface";
import { runtimeIdentity } from "#domain/runtime";
import { defaultExecutionPolicy } from "#domain/usage";
import { createUIPreferenceController } from "../../apps/kabiro/src/app/preferences/controller";
import { verificationEnvironment } from "../../scripts/testing/test-prerequisites";
import { ownedPostgresServer, ownedTestDatabase } from "../fixtures/postgres-server";

test("personal backgrounds save every catalog choice and reject unknown keys in PostgreSQL", async () => {
  const server = await ownedPostgresServer();
  const original = process.env["DATABASE_URL"];
  process.env["DATABASE_URL"] = server.identity.url;
  const database = createDatabase(1);
  if (original === undefined) delete process.env["DATABASE_URL"];
  else process.env["DATABASE_URL"] = original;
  const preferences = createUIPreferenceController(database);
  const userID = crypto.randomUUID();
  try {
    await database.db.insert(schema.authUser).values({
      id: userID,
      name: "Owned artwork catalog",
      email: `${userID}@artwork.test`,
    });
    const projectID = crypto.randomUUID();
    await database.db.insert(schema.project).values({
      id: projectID,
      slug: `artwork-${projectID.slice(0, 8)}`,
      name: "Owned artwork project",
      repositoryUrl: "https://example.invalid/artwork.git",
      defaultBranch: "main",
      actorTemplatePath: ".kabiro/actor-template.json",
      createdBy: userID,
    });
    for (const key of desktopBackgroundKeys) {
      await preferences.set(userID, key);
      expect(await preferences.get(userID)).toEqual({ desktopBackgroundKey: key });
    }
  } finally {
    await database.client.end({ timeout: 2 });
    await server.dispose();
  }
}, 60_000);

test("Runtime Attempt ownership keeps all thirty-two surviving NULL/value combinations equivalent", async () => {
  const server = await ownedPostgresServer();
  const client = postgres(server.identity.url, { max: 1 });
  let accepted = 0;
  try {
    // Copy the installed checks without foreign keys or lifecycle triggers so every
    // ownership shape reaches PostgreSQL's real CHECK evaluator independently.
    await client.unsafe(`CREATE TEMP TABLE runtime_attempt_owner_cases
      (LIKE kabiro.runtime_attempt INCLUDING DEFAULTS INCLUDING CONSTRAINTS)`);
    const checks = await client<{ name: string }[]>`
      SELECT conname AS name FROM pg_constraint
      WHERE conrelid='kabiro.runtime_attempt'::regclass AND contype='c'
        AND conname IN ('runtime_attempt_native_owner','runtime_attempt_owner_shape_check',
          'runtime_attempt_verification_shape_check') ORDER BY conname`;
    expect([...checks]).toEqual([{ name: "runtime_attempt_native_owner" }]);
    await expect(
      client`INSERT INTO runtime_attempt_owner_cases
        (id,project_id,workspace_id,change_id,isolated_kind,verification_id,generation,revision,
          state,created_by,meta)
        VALUES(${crypto.randomUUID()},${crypto.randomUUID()},NULL,NULL,'prebuild',
          NULL,1,${"a".repeat(40)},'create-intended',${crypto.randomUUID()},
          jsonb_build_object('parentConnectorTokenHash',${"b".repeat(64)}::text,'createIntendedAt',now()::text))`,
    ).rejects.toMatchObject({
      code: "23514",
      constraint_name: "runtime_attempt_native_owner",
    });
    for (const workspace of [null, crypto.randomUUID()])
      for (const change of [null, crypto.randomUUID()])
        for (const kind of [null, "verification", "staging", "publication"])
          for (const verification of [null, crypto.randomUUID()])
            for (const isolatedOwner of [null, crypto.randomUUID()]) {
              const allowed =
                workspace !== null
                  ? kind === null && verification === null && isolatedOwner === null
                  : change === null &&
                    (kind === "verification"
                      ? verification !== null && isolatedOwner === null
                      : kind !== null && verification === null && isolatedOwner !== null);
              const insert = async () => {
                await client`INSERT INTO runtime_attempt_owner_cases
                  (id,project_id,workspace_id,change_id,isolated_kind,isolated_owner_id,verification_id,generation,revision,
                    state,created_by,meta)
                  VALUES(${crypto.randomUUID()},${crypto.randomUUID()},${workspace},${change},${kind},
                    ${isolatedOwner},${verification},1,${"a".repeat(40)},'create-intended',${crypto.randomUUID()},
                    jsonb_build_object('parentConnectorTokenHash',${"b".repeat(64)}::text,'createIntendedAt',now()::text))`;
              };
              if (allowed) {
                await insert();
                accepted++;
              } else
                await expect(insert()).rejects.toMatchObject({
                  code: "23514",
                  constraint_name: "runtime_attempt_native_owner",
                });
            }
    expect(accepted).toBe(5);
    expect(await client`SELECT id FROM runtime_attempt_owner_cases`).toHaveLength(5);
  } finally {
    await client.end({ timeout: 2 });
    await server.dispose();
  }
}, 60_000);

for (const kind of ["staging", "publication", "verification"] as const)
  test(`native ${kind} keeps exact authority, binding dispatch and environment protections without producers`, async () => {
    const server = await ownedPostgresServer();
    const client = postgres(server.identity.url, { max: 1 });
    const actorID = crypto.randomUUID();
    const projectID = crypto.randomUUID();
    const revision = "a".repeat(40);
    const ownerID =
      kind === "staging"
        ? runtimeIdentity(`staging:${projectID}`, 1).attemptID
        : crypto.randomUUID();
    const attemptID = runtimeIdentity(ownerID, 1).attemptID;
    const environment = kind === "staging" ? "main-preview" : "development";
    const secretKey = `owned/${projectID}/${environment}`;
    const frozenEnvironment = {
      environment,
      version: kind === "publication" ? 0 : 7,
      secretKey: kind === "publication" ? null : secretKey,
    };
    const intent = {
      configuration: { projectID, database: "kabiro" },
      repository: "https://example.invalid/baseline.git",
      actorTemplatePath: ".kabiro/actor-template.json",
      createdBy: actorID,
      revision,
      environment: frozenEnvironment,
      templateSHA256: "d".repeat(64),
      ...(kind === "staging" ? { declaration: { apps: [] } } : {}),
      ...(kind !== "staging"
        ? { jobHandle: "owned_exact_job", runnerUUID: crypto.randomUUID() }
        : {}),
      ...(kind === "publication" ? { version: "1.0.0" } : {}),
    };
    const space = { metadata: { uid: crypto.randomUUID() } };
    const template = { metadata: { uid: crypto.randomUUID(), version: "1" } };
    const binding = {
      projectID,
      generation: 1,
      atespaceUID: space.metadata.uid,
      templateUID: template.metadata.uid,
      templateVersion: template.metadata.version,
      templateSHA256: intent.templateSHA256,
      environment: frozenEnvironment,
      ...(kind === "verification"
        ? { verificationID: ownerID }
        : { isolatedID: ownerID, isolatedKind: kind }),
    };
    try {
      await client.begin(async (tx) => {
        await tx`INSERT INTO auth."user"(id,name,email)
          VALUES(${actorID},'Owned schema authority',${`${actorID}@baseline.test`})`;
        await tx`INSERT INTO kabiro.project(id,slug,name,repository_url,default_branch,actor_template_path,created_by)
          VALUES(${projectID},${`baseline-${projectID}`},'Owned schema authority',
            ${intent.repository},'main',${intent.actorTemplatePath},${actorID})`;
        await tx`INSERT INTO kabiro.project_membership(project_id,user_id,role,updated_by)
          VALUES(${projectID},${actorID},'developer',${actorID})`;
        // Logical grants only: the fixture never reads secrets or creates native resources.
        const manifest = {
          variables: [{ name: "PRIVATE_VALUE", runtime: true, verification: false }],
        };
        await tx`UPDATE kabiro.project
          SET environments = jsonb_set(
            environments,
            ARRAY[${environment}::text],
            ${tx.json({ version: 7, manifest, secretKey, updatedBy: actorID, updatedAt: new Date().toISOString() })}::jsonb,
            true
          )
          WHERE id=${projectID}`;
        if (kind === "staging") {
          await tx`UPDATE kabiro.project
            SET staging_preview=${tx.json({ state: "pending", revision, runtimeAttemptId: null })}
            WHERE id=${projectID}`;
        } else if (kind === "publication") {
          const releaseID = crypto.randomUUID();
          const attemptCommandID = crypto.randomUUID();
          const nowIso = new Date().toISOString();
          await tx`INSERT INTO kabiro.project_release
            (id,project_id,command_id,version,commit_sha,notes,state,attempt,created_by)
            VALUES(${releaseID},${projectID},${crypto.randomUUID()},'1.0.0',${revision},'','running',
              ${tx.json({
                id: ownerID,
                releaseId: releaseID,
                commandId: attemptCommandID,
                ordinal: 1,
                state: "running",
                dispatchIntendedAt: nowIso,
                runId: 1,
                runnerId: null,
                runnerUuid: intent.runnerUUID ?? null,
                runnerToken: "owned-token",
                jobHandle: intent.jobHandle ?? null,
                runtimeAttemptId: null,
                cleanedAt: null,
                completedAt: null,
                updatedAt: nowIso,
              })},${actorID})`;
        } else {
          const ticketID = crypto.randomUUID();
          const changeID = crypto.randomUUID();
          const requirementID = crypto.randomUUID();
          const content = '{"summary":"Owned schema Verification"}';
          await tx`INSERT INTO kabiro.ticket(id,project_id,title,created_by)
            VALUES(${ticketID},${projectID},'Owned schema Verification',${actorID})`;
          await tx`INSERT INTO kabiro.ticket_revision
            (id,ticket_id,kind,ordinal,canonical_content,content_digest,created_by)
            VALUES(${requirementID},${ticketID},'requirement',1,${content},
              ${createHash("sha256").update(content).digest("hex")},${actorID})`;
          await tx`UPDATE kabiro.ticket
            SET approved_requirement_revision_id=${requirementID},requirement_approved_by=${actorID},requirement_approved_at=now()
            WHERE id=${ticketID}`;
          await tx`INSERT INTO kabiro.change
            (id,project_id,ticket_id,approved_requirement_revision_id,branch_name,base_sha,state,created_by)
            VALUES(${changeID},${projectID},${ticketID},${requirementID},
              ${`kabiro/change-${changeID.replaceAll("-", "").slice(0, 12)}`},${revision},'active',${actorID})`;
          await tx`INSERT INTO kabiro.verification
            (id,change_id,commit_sha,pull_request_number,action_run_id,created_by,meta)
            VALUES(${ownerID},${changeID},${revision},1,1,${actorID},
              ${tx.json({ runnerUuid: intent.runnerUUID ?? null, runnerToken: "owned-token", runnerJobHandle: intent.jobHandle ?? null })})`;
        }
        const provision = async (
          connection: postgres.TransactionSql,
          proposed: object = intent,
          id = attemptID,
        ) => {
          await connection`INSERT INTO kabiro.runtime_attempt
            (id,project_id,generation,revision,state,isolated_kind,isolated_owner_id,verification_id,
              created_by,provision_intent)
            VALUES(${id},${projectID},1,${revision},'provisioning',${kind},
              ${kind === "verification" ? null : ownerID},
              ${kind === "verification" ? ownerID : null},
              ${actorID},${connection.json(proposed)})`;
        };
        await provision(tx);
        const now = new Date().toISOString();
        await tx`UPDATE kabiro.runtime_attempt
          SET provision_resources=${tx.json({
            atespace: { attemptedAt: now, value: space },
            policy: { attemptedAt: now, value: {} },
            template: { attemptedAt: now, value: template },
          })}
          WHERE id=${attemptID}`;
        const bind = async (connection: postgres.TransactionSql, proposed: object = binding) => {
          await connection`UPDATE kabiro.runtime_attempt
            SET state='create-intended',
              atespace=${`fa-${attemptID.replaceAll("-", "")}`},
              meta=jsonb_build_object(
                'parentConnectorTokenHash',${"b".repeat(64)}::text,
                'createIntendedAt',now()::text,
                'actorName',${`runtime-${attemptID.replaceAll("-", "")}`}::text,
                'bindingIntent',${connection.json(proposed)}
              )
            WHERE id=${attemptID}`;
        };
        await bind(tx);
        await tx`SET CONSTRAINTS ALL IMMEDIATE`;
        const freeze = async (
          connection: postgres.TransactionSql,
          proposed = frozenEnvironment,
        ) => {
          await connection`UPDATE kabiro.runtime_attempt
            SET meta = meta || jsonb_build_object('environmentIntent', ${connection.json(proposed)})
            WHERE id = ${attemptID}`;
        };
        await freeze(tx);
        await tx`UPDATE kabiro.runtime_attempt SET actor_uid=${crypto.randomUUID()},meta=meta || jsonb_build_object('createAttemptedAt',now()::text)
          WHERE id=${attemptID}`;
        await tx`UPDATE kabiro.runtime_attempt SET state='ready' WHERE id=${attemptID}`;
      });
    } finally {
      await client.end({ timeout: 2 });
      await server.dispose();
    }
  }, 60_000);

test("typed and native queries share commit, rollback and nested savepoints on the same connection", async () => {
  const server = await ownedPostgresServer();
  const client = postgres(server.identity.url, { max: 2 });
  const id = crypto.randomUUID();
  try {
    await expect(
      client.begin(async (transaction) => {
        const db = drizzleTransaction(transaction);
        await db.insert(schema.authUser).values({
          id,
          name: "Typed transaction",
          email: `typed-${id}@baseline.test`,
        });
        expect([...(await transaction`SELECT name FROM auth."user" WHERE id=${id}`)]).toEqual([
          { name: "Typed transaction" },
        ]);
        await expect(
          db.transaction(async (nested) => {
            await nested
              .update(schema.authUser)
              .set({ name: "Rolled-back savepoint" })
              .where(eq(schema.authUser.id, id));
            throw new Error("Owned savepoint rollback");
          }),
        ).rejects.toThrow("Owned savepoint rollback");
        expect(await db.select({ name: schema.authUser.name }).from(schema.authUser)).toEqual([
          { name: "Typed transaction" },
        ]);
        throw new Error("Owned outer rollback");
      }),
    ).rejects.toThrow("Owned outer rollback");
    expect(await client`SELECT id FROM auth."user" WHERE id=${id}`).toHaveLength(0);
    await client.begin(async (transaction) => {
      const db = drizzleTransaction(transaction);
      await db.insert(schema.authUser).values({
        id,
        name: "Committed transaction",
        email: `typed-${id}@baseline.test`,
      });
      await transaction`UPDATE auth."user" SET name='Native update' WHERE id=${id}`;
      expect(
        await db
          .select({ name: schema.authUser.name })
          .from(schema.authUser)
          .where(eq(schema.authUser.id, id)),
      ).toEqual([{ name: "Native update" }]);
    });
    expect([...(await client`SELECT name FROM auth."user" WHERE id=${id}`)]).toEqual([
      { name: "Native update" },
    ]);
  } finally {
    await client.end({ timeout: 2 });
    await server.dispose();
  }
});

test("reserved connection queries retain the owning connection and manual rollback/commit", async () => {
  const server = await ownedPostgresServer();
  const client = postgres(server.identity.url, { max: 1 });
  drizzleTransaction(client);
  const reserved = await client.reserve();
  const id = crypto.randomUUID();
  const db = drizzleTransaction(reserved);
  try {
    const [original] = await reserved<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
    if (!original) throw new Error("Owned reserved PostgreSQL connection is missing");
    await reserved`BEGIN`;
    await db.insert(schema.authUser).values({ id, name: "Reserved", email: `${id}@reserved.test` });
    const [observed] = await db.execute<{ pid: number }>(sql`SELECT pg_backend_pid() AS pid`);
    expect(observed?.pid).toBe(original.pid);
    expect(await db.select({ name: schema.authUser.name }).from(schema.authUser)).toEqual([
      { name: "Reserved" },
    ]);
    await reserved`ROLLBACK`;
    expect(await db.select({ id: schema.authUser.id }).from(schema.authUser)).toHaveLength(0);
    await reserved`BEGIN`;
    await db
      .insert(schema.authUser)
      .values({ id, name: "Committed", email: `${id}@reserved.test` });
    await reserved`COMMIT`;
    expect([...(await reserved`SELECT name FROM auth."user" WHERE id=${id}`)]).toEqual([
      { name: "Committed" },
    ]);
  } finally {
    await reserved`ROLLBACK`.catch(() => {});
    reserved.release();
    await client.end({ timeout: 2 });
    await server.dispose();
  }
});

test("a fresh coordination pool retains native JSON objects in its first typed transaction", async () => {
  const server = await ownedPostgresServer();
  const original = process.env["DATABASE_URL"];
  process.env["DATABASE_URL"] = server.identity.url;
  const database = createDatabase(1);
  if (original === undefined) delete process.env["DATABASE_URL"];
  else process.env["DATABASE_URL"] = original;
  const connection = database.coordination();
  const id = crypto.randomUUID();
  const policy = { ...defaultExecutionPolicy(), codingUSD: 2, values: ["α", "second"] };
  try {
    await connection.begin(async (transaction) => {
      const db = drizzleTransaction(transaction);
      await db
        .insert(schema.authUser)
        .values({ id, name: "Coordination", email: `${id}@test.invalid` });
      await db
        .insert(schema.installationSetting)
        .values({
          key: "execution_policy",
          state: "ready",
          payload: { version: 1, policy, timezone: "UTC", updatedBy: id },
          updatedBy: id,
        })
        .onConflictDoUpdate({
          target: schema.installationSetting.key,
          set: {
            state: "ready",
            payload: { version: 1, policy, timezone: "UTC", updatedBy: id },
            updatedBy: id,
          },
        });
      const [native] = await transaction<{ kind: string; policy: unknown }[]>`
        SELECT jsonb_typeof(payload->'policy') AS kind, payload->'policy' AS policy
        FROM kabiro.installation_setting WHERE key = 'execution_policy'`;
      expect(native).toEqual({ kind: "object", policy });
      const [typed] = await db
        .select({ payload: schema.installationSetting.payload })
        .from(schema.installationSetting)
        .where(eq(schema.installationSetting.key, "execution_policy"));
      expect(typed?.payload["policy"]).toEqual(policy);
    });
  } finally {
    await connection.end({ timeout: 2 });
    await database.client.end({ timeout: 2 });
    await server.dispose();
  }
});

async function initialize(url: string) {
  const child = Bun.spawn([process.execPath, "--no-env-file", "packages/db/src/migrate.ts"], {
    env: { ...verificationEnvironment(process.env), DATABASE_URL: url },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [status, stderr, stdout] = await Promise.all([
    child.exited,
    new Response(child.stderr).text(),
    new Response(child.stdout).text(),
  ]);
  return { status, stderr, stdout };
}

async function dump(container: string, database: string) {
  const child = Bun.spawn(
    [
      "docker",
      "exec",
      container,
      "pg_dump",
      "-U",
      "kabiro",
      "-d",
      database,
      "--schema-only",
      "--schema=auth",
      "--schema=kabiro",
      "--no-owner",
      "--no-acl",
    ],
    { stdout: "pipe", stderr: "pipe" },
  );
  const [output, error, status] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  if (status !== 0) throw new Error(`Owned schema dump failed: ${error}`);
  return output
    .split("\n")
    .filter((line) => !line.startsWith("--") && !line.startsWith("\\") && !line.startsWith("SET "))
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

async function fingerprint() {
  const file = (await shippedMigrations())[0];
  if (!file) throw new Error("Missing native baseline");
  return baselineDigest(await readMigration(file));
}

test("fresh concurrent initialization and repeated startup preserve the native schema, Source and approvals", async () => {
  const server = await ownedPostgresServer();
  const target = await ownedTestDatabase(server.identity, crypto.randomUUID(), false, "template0");
  const sql = postgres(target.url, { max: 1 });
  const container = `kabiro-test-postgres-${server.identity.owner}`;
  const name = new URL(target.url).pathname.slice(1);
  const actorID = crypto.randomUUID(),
    projectID = crypto.randomUUID();
  const workspaceID = crypto.randomUUID(),
    actorUID = crypto.randomUUID();
  const ticketID = crypto.randomUUID(),
    revisionID = crypto.randomUUID();
  const attemptID = runtimeIdentity(workspaceID, 1).attemptID;
  try {
    const installs = await Promise.all([initialize(target.url), initialize(target.url)]);
    for (const install of installs) expect(install).toEqual({ status: 0, stderr: "", stdout: "" });
    const originalSchema = await dump(container, name);
    expect([...(await sql`SELECT version,source_digest FROM kabiro.schema_migration`)]).toEqual([
      { version: 1, source_digest: await fingerprint() },
    ]);
    expect(await sql`SELECT pubname FROM pg_publication`).toHaveLength(0);
    const retiredProjectionTriggers = await sql<{ table: string; name: string }[]>`
      SELECT n.nspname || '.' || c.relname AS "table", t.tgname AS name
      FROM pg_trigger t
      JOIN pg_class c ON c.oid = t.tgrelid
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE NOT t.tgisinternal
        AND t.tgname IN ('read_version', 'settings_read_version')
        AND n.nspname = 'kabiro'
      ORDER BY n.nspname, c.relname, t.tgname`;
    expect([...retiredProjectionTriggers]).toEqual([]);
    const modeledColumns: string[] = [];
    const modeledForeignKeys: string[] = [];
    for (const table of Object.values(schema)) {
      if (!is(table, PgTable)) continue;
      const config = getTableConfig(table);
      modeledColumns.push(
        ...config.columns.map((column) => `${config.schema}.${config.name}.${column.name}`),
      );
      for (const key of config.foreignKeys) {
        const reference = key.reference();
        const target = getTableConfig(reference.foreignTable);
        modeledForeignKeys.push(
          `${config.schema}.${config.name}.${key.getName()}:${reference.columns
            .map((column) => column.name)
            .join(",")}=>${target.schema}.${target.name}:${reference.foreignColumns
            .map((column) => column.name)
            .join(",")}`,
        );
      }
      await sql.unsafe(
        `SELECT ${config.columns.map((column) => `"${column.name}"`).join(",")} FROM "${config.schema}"."${config.name}" LIMIT 0`,
      );
    }
    const catalogColumns = await sql<{ schema: string; table: string; name: string }[]>`
      SELECT n.nspname AS schema,c.relname AS "table",a.attname AS name
      FROM pg_attribute a JOIN pg_class c ON c.oid=a.attrelid
      JOIN pg_namespace n ON n.oid=c.relnamespace
      WHERE n.nspname IN ('auth','kabiro') AND c.relkind='r'
        AND a.attnum>0 AND NOT a.attisdropped`;
    expect(modeledColumns.sort()).toEqual(
      catalogColumns.map((column) => `${column.schema}.${column.table}.${column.name}`).sort(),
    );
    const catalogForeignKeys = await sql<
      {
        schema: string;
        table: string;
        name: string;
        columns: string[];
        targetSchema: string;
        targetTable: string;
        targetColumns: string[];
      }[]
    >`
      SELECT n.nspname AS schema,t.relname AS "table",c.conname AS name,
        ARRAY(SELECT a.attname FROM unnest(c.conkey) WITH ORDINALITY k(id,ordinal)
          JOIN pg_attribute a ON a.attrelid=c.conrelid AND a.attnum=k.id ORDER BY k.ordinal) AS columns,
        rn.nspname AS "targetSchema",rt.relname AS "targetTable",
        ARRAY(SELECT a.attname FROM unnest(c.confkey) WITH ORDINALITY k(id,ordinal)
          JOIN pg_attribute a ON a.attrelid=c.confrelid AND a.attnum=k.id ORDER BY k.ordinal) AS "targetColumns"
      FROM pg_constraint c JOIN pg_class t ON t.oid=c.conrelid
      JOIN pg_namespace n ON n.oid=t.relnamespace
      JOIN pg_class rt ON rt.oid=c.confrelid JOIN pg_namespace rn ON rn.oid=rt.relnamespace
      WHERE n.nspname IN ('auth','kabiro') AND c.contype='f'`;
    expect(modeledForeignKeys.sort()).toEqual(
      catalogForeignKeys
        .map(
          (key) =>
            `${key.schema}.${key.table}.${key.name}:${key.columns.join(",")}=>${key.targetSchema}.${key.targetTable}:${key.targetColumns.join(",")}`,
        )
        .sort(),
    );
    expect(
      await sql`SELECT key FROM kabiro.installation_setting WHERE key='maintenance'`,
    ).toHaveLength(1);
    expect(
      await sql`SELECT table_name FROM information_schema.columns
      WHERE table_schema='kabiro' AND table_name IN ('runtime_attempt','development_workspace')
      AND column_name='substrate'`,
    ).toHaveLength(0);
    expect(
      await sql`SELECT key FROM kabiro.installation_setting WHERE key='attachment_storage'`,
    ).toHaveLength(1);

    await sql.begin(async (tx) => {
      await tx`INSERT INTO auth."user"(id,name,email)
        VALUES(${actorID},'Owned native baseline',${`${actorID}@baseline.test`})`;
      await tx`INSERT INTO kabiro.project(id,slug,name,repository_url,default_branch,actor_template_path,created_by)
        VALUES(${projectID},${`baseline-${projectID}`},'Owned native baseline',
          'https://example.invalid/baseline.git','main','.kabiro/actor-template.json',${actorID})`;
      const now = new Date().toISOString();
      const readiness = Object.fromEntries(
        [
          "configuration",
          "development-secrets",
          "preview-secrets",
          "protection",
          "hook",
          "wiki",
          "main-preview",
        ].map((task) => [
          task,
          {
            id: crypto.randomUUID(),
            state: "pending",
            payload: { task, commandId: crypto.randomUUID() },
            result: null,
            error: null,
            createdBy: actorID,
            createdAt: now,
            updatedAt: now,
            completedAt: null,
          },
        ]),
      );
      await tx`UPDATE kabiro.project SET setup_readiness = ${tx.json(readiness)} WHERE id=${projectID}`;
      await tx`INSERT INTO kabiro.development_workspace(id,project_id,kind,owner_user_id,source_branch,source_revision,created_by)
        VALUES(${workspaceID},${projectID},'personal',${actorID},'main',${"a".repeat(40)},${actorID})`;
      await tx`INSERT INTO kabiro.runtime_attempt(id,project_id,workspace_id,generation,revision,state,
        created_by,atespace,actor_uid,meta,provision_intent)
        VALUES(${attemptID},${projectID},${workspaceID},1,${"a".repeat(40)},'create-intended',
          ${actorID},${`fa-${attemptID.replaceAll("-", "")}`},${actorUID},
          jsonb_build_object(
            'parentConnectorTokenHash',${"b".repeat(64)}::text,
            'createIntendedAt',now()::text,
            'actorName',${`runtime-${attemptID.replaceAll("-", "")}`}::text,
            'bindingIntent','{}'::jsonb,
            'createAttemptedAt',now()::text
          ),'{}'::jsonb)`;
      await tx`UPDATE kabiro.runtime_attempt SET state='ready' WHERE id=${attemptID}`;
      await tx`INSERT INTO kabiro.ticket(id,project_id,title,created_by)
        VALUES(${ticketID},${projectID},'Approved saved requirement',${actorID})`;
      const content = '{"summary":"Keep this approval pinned"}';
      await tx`INSERT INTO kabiro.ticket_revision(id,ticket_id,kind,ordinal,canonical_content,content_digest,created_by)
        VALUES(${revisionID},${ticketID},'requirement',1,${content},${createHash("sha256").update(content).digest("hex")},${actorID})`;
      await tx`UPDATE kabiro.ticket
        SET approved_requirement_revision_id=${revisionID},requirement_approved_by=${actorID},requirement_approved_at=now()
        WHERE id=${ticketID}`;
    });
    const records = () => sql`SELECT 'account' AS kind,to_jsonb(a) AS value FROM auth."user" a
      UNION ALL SELECT 'project',to_jsonb(p) FROM kabiro.project p
      UNION ALL SELECT 'workspace',to_jsonb(w) FROM kabiro.development_workspace w
      UNION ALL SELECT 'attempt',to_jsonb(a) FROM kabiro.runtime_attempt a
      UNION ALL SELECT 'requirement',to_jsonb(r) FROM kabiro.ticket_revision r WHERE r.kind='requirement'
      UNION ALL SELECT 'ticket',to_jsonb(t) FROM kabiro.ticket t
      UNION ALL SELECT 'attachment-storage',to_jsonb(s) FROM kabiro.installation_setting s WHERE s.key='attachment_storage'
      ORDER BY kind`;
    const retained = await records();
    for (let run = 0; run < 2; run++) {
      expect(await initialize(target.url)).toEqual({ status: 0, stderr: "", stdout: "" });
      expect(await dump(container, name)).toBe(originalSchema);
      expect(await records()).toEqual(retained);
      expect([...(await sql`SELECT version,source_digest FROM kabiro.schema_migration`)]).toEqual([
        { version: 1, source_digest: await fingerprint() },
      ]);
    }
  } finally {
    await sql.end({ timeout: 2 });
    await target.dispose();
    await server.dispose();
  }
}, 60_000);

test("unknown history, missing registration and mismatched fingerprints refuse startup without modifying retained data", async () => {
  const server = await ownedPostgresServer();
  try {
    for (const state of [
      "historical versions",
      "missing fingerprint",
      "partial schema",
      "mismatched fingerprint",
    ]) {
      const target = await ownedTestDatabase(
        server.identity,
        crypto.randomUUID(),
        false,
        "template0",
      );
      const sql = postgres(target.url, { max: 1 });
      const container = `kabiro-test-postgres-${server.identity.owner}`;
      const name = new URL(target.url).pathname.slice(1);
      try {
        if (state === "mismatched fingerprint") {
          expect((await initialize(target.url)).status).toBe(0);
          await sql`UPDATE kabiro.schema_migration SET source_digest=${"0".repeat(64)} WHERE version=1`;
          await sql`INSERT INTO auth."user"(id,name,email)
            VALUES(${crypto.randomUUID()},'Retained owner','retained@baseline.test')`;
        } else {
          // A stand-in for unknown history, not a supported upgrade fixture.
          await sql.unsafe(`CREATE SCHEMA auth; CREATE SCHEMA kabiro;
            CREATE TABLE auth."user"(id text PRIMARY KEY,name text);
            INSERT INTO auth."user" VALUES('retained','Retained owner');`);
          if (state === "historical versions") {
            await sql.unsafe(
              "CREATE TABLE kabiro.schema_migration(version integer,source_digest text)",
            );
            await sql`INSERT INTO kabiro.schema_migration(version,source_digest) VALUES(1,${await fingerprint()}),(37,'unknown')`;
          } else if (state === "missing fingerprint") {
            await sql.unsafe(
              "CREATE TABLE kabiro.schema_migration(version integer); INSERT INTO kabiro.schema_migration VALUES(1)",
            );
          }
        }
        const before = await dump(container, name);
        const account = await sql`SELECT * FROM auth."user"`;
        const registered =
          state === "partial schema" ? [] : [...(await sql`SELECT * FROM kabiro.schema_migration`)];
        for (let run = 0; run < 2; run++) {
          const result = await initialize(target.url);
          expect(result.status).not.toBe(0);
          expect(result.stderr).toContain(
            state === "mismatched fingerprint" ? "baseline differs" : "Greenfield baseline",
          );
          expect(await sql`SELECT * FROM auth."user"`).toEqual(account);
          expect(await dump(container, name)).toBe(before);
          if (state !== "partial schema")
            expect([...(await sql`SELECT * FROM kabiro.schema_migration`)]).toEqual(registered);
        }
      } finally {
        await sql.end({ timeout: 2 });
        await target.dispose();
      }
    }
  } finally {
    await server.dispose();
  }
}, 60_000);

async function expectSavepointRejected(
  transaction: postgres.TransactionSql,
  operation: (savepoint: postgres.TransactionSql) => Promise<void>,
  code: string,
  message: string,
) {
  try {
    await transaction.savepoint(operation);
  } catch (cause) {
    if (cause instanceof Error && "code" in cause && cause.code === code) return;
    throw cause;
  }
  throw new Error(message);
}

test("PostgreSQL enforces relational constraints, unique active scopes, JSONB checks, cascades and concurrent Ticket CAS", async () => {
  const owned = await ownedPostgresServer();
  const previousURL = process.env["DATABASE_URL"];
  let database: ReturnType<typeof createDatabase>;
  try {
    process.env["DATABASE_URL"] = owned.identity.url;
    database = createDatabase(2);
  } catch (cause) {
    await owned.dispose();
    throw cause;
  } finally {
    if (previousURL === undefined) delete process.env["DATABASE_URL"];
    else process.env["DATABASE_URL"] = previousURL;
  }
  const { client } = database;
  const suffix = crypto.randomUUID().slice(0, 8);
  const userID = crypto.randomUUID();
  const otherUserID = crypto.randomUUID();
  const projectID = crypto.randomUUID();
  const personalWorkspaceID = crypto.randomUUID();
  const otherPersonalWorkspaceID = crypto.randomUUID();
  const firstAttempt = crypto.randomUUID();
  const secondAttempt = crypto.randomUUID();
  const otherPersonalAttempt = crypto.randomUUID();

  try {
    await client`INSERT INTO auth."user"(id, name, email, email_verified)
      VALUES (${userID}, 'Owned database probe', ${`probe-${suffix}@kabiro.invalid`}, true)`;
    await expect(
      client.begin(async (transaction) => {
        await transaction`
          INSERT INTO auth."user"(id, name, email, email_verified)
          VALUES (${otherUserID}, 'Other Developer', ${`other-${suffix}@kabiro.local`}, true)
        `;
        await transaction`
          INSERT INTO kabiro.project(
            id, slug, name, repository_url, default_branch, actor_template_path, created_by
          ) VALUES (
            ${projectID}, ${`integration-${suffix}`}, 'Integration Project',
            'https://example.invalid/project.git', 'main', '.kabiro/actor-template.json', ${userID}
          )
        `;
        await transaction`
          UPDATE kabiro.account_access
          SET desktop_background_key = 'the-harvesters', updated_at = now()
          WHERE user_id = ${userID}
        `;
        await transaction`
          UPDATE kabiro.account_access
          SET desktop_background_key = 'vesuvius-from-portici', updated_at = now()
          WHERE user_id = ${otherUserID}
        `;
        await transaction`
          UPDATE kabiro.account_access
          SET desktop_background_key = 'seaport-at-sunrise', updated_at = now()
          WHERE user_id = ${userID}
        `;
        const preferences = await transaction<
          Array<{ userID: string; desktopBackgroundKey: string }>
        >`
          SELECT user_id AS "userID", desktop_background_key AS "desktopBackgroundKey"
          FROM kabiro.account_access
          WHERE user_id IN (${userID}, ${otherUserID})
          ORDER BY user_id
        `;
        expect(
          preferences.find((preference) => preference.userID === otherUserID)?.desktopBackgroundKey,
        ).toBe("vesuvius-from-portici");

        await transaction`
          INSERT INTO kabiro.development_workspace(
            id, project_id, kind, owner_user_id, source_branch, source_revision, created_by
          ) VALUES
            (
              ${personalWorkspaceID}, ${projectID}, 'personal', ${userID}, 'main', ${"9".repeat(40)}, ${userID}
            ),
            (
              ${otherPersonalWorkspaceID}, ${projectID}, 'personal', ${otherUserID}, 'main',
              ${"9".repeat(40)}, ${otherUserID}
            )
        `;
        await expectSavepointRejected(
          transaction,
          async (savepoint) => {
            await savepoint`
              INSERT INTO kabiro.development_workspace(
                id, project_id, kind, owner_user_id, source_branch, source_revision, created_by
              ) VALUES (
                ${crypto.randomUUID()}, ${projectID}, 'personal', ${userID}, 'main',
                ${"9".repeat(40)}, ${userID}
              )
            `;
          },
          "23505",
          "PostgreSQL allowed two Personal Development Workspaces for one developer and Project",
        );
        await transaction`
          INSERT INTO kabiro.runtime_attempt(
            id, project_id, workspace_id, generation, revision, state, created_by, atespace, meta
          ) VALUES (
            ${firstAttempt}, ${projectID}, ${personalWorkspaceID}, 1, ${"9".repeat(40)}, 'create-intended',
            ${userID}, ${`fa-${firstAttempt.replaceAll("-", "")}`},
            jsonb_build_object(
              'parentConnectorTokenHash', ${"a".repeat(64)}::text,
              'createIntendedAt', now()::text,
              'actorName', ${`runtime-${firstAttempt.replaceAll("-", "")}`}::text,
              'bindingIntent', '{}'::jsonb
            )
          )
        `;
        await transaction`
          UPDATE kabiro.runtime_attempt SET state = 'stopping' WHERE id = ${firstAttempt}
        `;
        await expectSavepointRejected(
          transaction,
          async (savepoint) => {
            await savepoint`
              INSERT INTO kabiro.runtime_attempt(
                id, project_id, workspace_id, generation, revision, state, created_by, meta
              ) VALUES (
                ${secondAttempt}, ${projectID}, ${personalWorkspaceID}, 2, ${"9".repeat(40)}, 'starting',
                ${userID},
                jsonb_build_object(
                  'parentConnectorTokenHash', ${"b".repeat(64)}::text,
                  'createIntendedAt', now()::text
                )
              )
            `;
          },
          "23505",
          "PostgreSQL allowed two active Runtime Attempts for one Workspace",
        );
        await transaction`
          INSERT INTO kabiro.runtime_attempt(
            id, project_id, workspace_id, generation, revision, state, created_by, atespace, meta
          ) VALUES (
            ${otherPersonalAttempt}, ${projectID}, ${otherPersonalWorkspaceID}, 1,
            ${"9".repeat(40)}, 'create-intended', ${otherUserID},
            ${`fa-${otherPersonalAttempt.replaceAll("-", "")}`},
            jsonb_build_object(
              'parentConnectorTokenHash', ${"7".repeat(64)}::text,
              'createIntendedAt', now()::text,
              'actorName', ${`runtime-${otherPersonalAttempt.replaceAll("-", "")}`}::text,
              'bindingIntent', '{}'::jsonb
            )
          )
        `;

        const secondProjectID = crypto.randomUUID();
        const ticketID = crypto.randomUUID();
        const otherTicketID = crypto.randomUUID();
        const revisionID = crypto.randomUUID();
        const otherRevisionID = crypto.randomUUID();
        const mismatchedRevisionID = crypto.randomUUID();
        const changeID = crypto.randomUUID();
        const ticketWorkspaceID = crypto.randomUUID();
        const changeAttemptID = crypto.randomUUID();
        const canonicalContent = JSON.stringify({ summary: "PostgreSQL integration requirement" });
        const otherCanonicalContent = JSON.stringify({ summary: "Other requirement" });
        const mismatchedCanonicalContent = JSON.stringify({ summary: "Mismatched requirement" });
        const contentDigest = createHash("sha256").update(canonicalContent).digest("hex");
        const otherContentDigest = createHash("sha256").update(otherCanonicalContent).digest("hex");
        const mismatchedContentDigest = createHash("sha256")
          .update(mismatchedCanonicalContent)
          .digest("hex");
        const baseSHA = "e".repeat(40);
        const branchName = `kabiro/change-${suffix.padEnd(12, "0")}`;

        await transaction`
          INSERT INTO kabiro.project(
            id, slug, name, repository_url, default_branch, actor_template_path, created_by
          ) VALUES (
            ${secondProjectID}, ${`integration-other-${suffix}`}, 'Other Integration Project',
            'https://example.invalid/other.git', 'main', '.kabiro/actor-template.json', ${userID}
          )
        `;
        await transaction`
          INSERT INTO kabiro.ticket(id, project_id, title, created_by)
          VALUES
            (${ticketID}, ${projectID}, 'Integration Ticket', ${userID}),
            (${otherTicketID}, ${secondProjectID}, 'Other Integration Ticket', ${userID})
        `;
        await transaction`
          INSERT INTO kabiro.ticket_revision(
            id, ticket_id, kind, ordinal, canonical_content, content_digest, created_by
          ) VALUES
            (${revisionID}, ${ticketID}, 'requirement', 1, ${canonicalContent}, ${contentDigest}, ${userID}),
            (${otherRevisionID}, ${otherTicketID}, 'requirement', 1, ${otherCanonicalContent}, ${otherContentDigest}, ${userID}),
            (${mismatchedRevisionID}, ${otherTicketID}, 'requirement', 2, ${mismatchedCanonicalContent}, ${mismatchedContentDigest}, ${userID})
        `;
        await transaction`
          UPDATE kabiro.ticket
          SET approved_requirement_revision_id = ${otherRevisionID},
              requirement_approved_by = ${userID},
              requirement_approved_at = now()
          WHERE id = ${otherTicketID}
        `;
        await expectSavepointRejected(
          transaction,
          async (savepoint) => {
            await savepoint`
              UPDATE kabiro.ticket
              SET approved_requirement_revision_id = ${mismatchedRevisionID},
                  requirement_approved_by = ${userID},
                  requirement_approved_at = now()
              WHERE id = ${ticketID}
            `;
          },
          "23503",
          "PostgreSQL allowed Approval and Requirement Revision from different Tickets",
        );
        await transaction`
          UPDATE kabiro.ticket
          SET approved_requirement_revision_id = ${revisionID},
              requirement_approved_by = ${userID},
              requirement_approved_at = now()
          WHERE id = ${ticketID}
        `;
        await expectSavepointRejected(
          transaction,
          async (savepoint) => {
            await savepoint`
              INSERT INTO kabiro.change(
                id, project_id, ticket_id, approved_requirement_revision_id, branch_name, base_sha,
                state, created_by
              ) VALUES (
                ${crypto.randomUUID()}, ${secondProjectID}, ${ticketID}, ${revisionID},
                'kabiro/change-111111111111', ${baseSHA}, 'starting', ${userID}
              )
            `;
          },
          "23503",
          "PostgreSQL allowed Change and Ticket from different Projects",
        );
        await expectSavepointRejected(
          transaction,
          async (savepoint) => {
            await savepoint`
              INSERT INTO kabiro.change(
                id, project_id, ticket_id, approved_requirement_revision_id, branch_name, base_sha,
                state, created_by
              ) VALUES (
                ${crypto.randomUUID()}, ${projectID}, ${ticketID}, ${otherRevisionID},
                'kabiro/change-222222222222', ${baseSHA}, 'starting', ${userID}
              )
            `;
          },
          "23503",
          "PostgreSQL allowed Change and Approval from different Tickets",
        );
        await transaction`
          INSERT INTO kabiro.change(
            id, project_id, ticket_id, approved_requirement_revision_id, branch_name, base_sha,
            state, created_by
          ) VALUES (
            ${changeID}, ${projectID}, ${ticketID}, ${revisionID}, ${branchName}, ${baseSHA},
            'starting', ${userID}
          )
        `;
        await transaction`
          INSERT INTO kabiro.development_workspace(
            id, project_id, kind, ticket_id, change_id, source_branch, source_revision, created_by
          ) VALUES (
            ${ticketWorkspaceID}, ${projectID}, 'ticket', ${ticketID}, ${changeID}, ${branchName},
            ${baseSHA}, ${userID}
          )
        `;
        await expectSavepointRejected(
          transaction,
          async (savepoint) => {
            await savepoint`
              INSERT INTO kabiro.development_workspace(
                id, project_id, kind, ticket_id, change_id, source_branch, source_revision, created_by
              ) VALUES (
                ${crypto.randomUUID()}, ${projectID}, 'ticket', ${ticketID}, ${changeID},
                ${branchName}, ${baseSHA}, ${userID}
              )
            `;
          },
          "23505",
          "PostgreSQL allowed two Ticket Workspaces for one Ticket",
        );
        await expectSavepointRejected(
          transaction,
          async (savepoint) => {
            await savepoint`
              INSERT INTO kabiro.change(
                id, project_id, ticket_id, approved_requirement_revision_id, branch_name, base_sha,
                state, created_by
              ) VALUES (
                ${crypto.randomUUID()}, ${projectID}, ${ticketID}, ${revisionID},
                'kabiro/change-333333333333', ${baseSHA}, 'starting', ${userID}
              )
            `;
          },
          "23505",
          "PostgreSQL allowed a second active Change for one Ticket",
        );
        await expectSavepointRejected(
          transaction,
          async (savepoint) => {
            await savepoint`
              INSERT INTO kabiro.runtime_attempt(
                id, project_id, change_id, workspace_id, generation, revision, state, created_by, meta
              ) VALUES (
                ${crypto.randomUUID()}, ${secondProjectID}, ${changeID}, ${ticketWorkspaceID}, 1,
                ${baseSHA}, 'create-intended', ${userID},
                jsonb_build_object(
                  'parentConnectorTokenHash', ${"1".repeat(64)}::text,
                  'createIntendedAt', now()::text
                )
              )
            `;
          },
          "23503",
          "PostgreSQL allowed a Change Runtime Attempt in another Project",
        );
        await transaction`
          INSERT INTO kabiro.runtime_attempt(
            id, project_id, change_id, workspace_id, generation, revision, state, created_by, atespace, meta
          ) VALUES (
            ${changeAttemptID}, ${projectID}, ${changeID}, ${ticketWorkspaceID}, 1, ${baseSHA},
            'create-intended', ${userID}, ${`fa-${changeAttemptID.replaceAll("-", "")}`},
            jsonb_build_object(
              'parentConnectorTokenHash', ${"3".repeat(64)}::text,
              'createIntendedAt', now()::text,
              'actorName', ${`runtime-${changeAttemptID.replaceAll("-", "")}`}::text,
              'bindingIntent', '{}'::jsonb
            )
          )
        `;
        await expectSavepointRejected(
          transaction,
          async (savepoint) => {
            await savepoint`
              INSERT INTO kabiro.runtime_attempt(
                id, project_id, change_id, workspace_id, generation, revision, state, created_by, meta
              ) VALUES (
                ${crypto.randomUUID()}, ${projectID}, ${changeID}, ${ticketWorkspaceID}, 2, ${baseSHA},
                'starting', ${userID},
                jsonb_build_object(
                  'parentConnectorTokenHash', ${"5".repeat(64)}::text,
                  'createIntendedAt', now()::text
                )
              )
            `;
          },
          "23505",
          "PostgreSQL allowed two active Runtime Attempts for one Change",
        );

        const candidateSHA = "d".repeat(40);
        const verificationID = crypto.randomUUID();
        await transaction`
          INSERT INTO kabiro.verification(
            id, change_id, commit_sha, pull_request_number, action_run_id, action_run_url,
            state, summary, completed_at, created_by
          ) VALUES (
            ${verificationID}, ${changeID}, ${candidateSHA}, 1, 9,
            'https://example.invalid/actions/9', 'succeeded',
            'passed', now(), ${userID}
          )
        `;
        await expectSavepointRejected(
          transaction,
          async (savepoint) => {
            await savepoint`
              UPDATE kabiro.change SET delivery_approvals = '{}'::jsonb WHERE id = ${changeID}
            `;
          },
          "23514",
          "PostgreSQL allowed non-array JSONB in change.delivery_approvals",
        );
        const deliveryApprovalID = crypto.randomUUID();
        await transaction`
          UPDATE kabiro.change
          SET delivery_approvals = ${JSON.stringify([
            {
              id: deliveryApprovalID,
              verificationId: verificationID,
              commitSha: candidateSHA,
              approvedBy: userID,
              approvedAt: new Date().toISOString(),
              candidateReviewId: null,
            },
          ])}::jsonb
          WHERE id = ${changeID}
        `;

        const generationID = crypto.randomUUID();
        const pageID = crypto.randomUUID();
        const knowledgeRevisionID = crypto.randomUUID();
        const sourceCommitSHA = "a".repeat(40);
        const citationsList = [{ path: "README.md", commitSha: sourceCommitSHA }];
        const citations = JSON.stringify(citationsList);
        const revisions = JSON.stringify([
          {
            id: knowledgeRevisionID,
            ordinal: 1,
            kind: "generated",
            title: "Overview",
            body: "# Overview",
            sourceCommitSha: sourceCommitSHA,
            citations: citationsList,
            generationId: generationID,
            createdBy: userID,
            createdAt: new Date().toISOString(),
          },
        ]);
        await transaction`
          INSERT INTO kabiro.knowledge_page(
            id, project_id, slug, title, current_revision_id, current_body, generated_body,
            source_commit_sha, citations, revisions, created_by
          ) VALUES (
            ${pageID}, ${projectID}, 'overview', 'Overview', ${knowledgeRevisionID}, '# Overview', '# Overview',
            ${sourceCommitSHA}, ${citations}::jsonb, ${revisions}::jsonb, ${userID}
          )
        `;

        const conversationProjectID = crypto.randomUUID();
        const conversationID = crypto.randomUUID();
        const conversationEntryID = crypto.randomUUID();
        await transaction`
          INSERT INTO kabiro.project(
            id, slug, name, repository_url, default_branch, actor_template_path, created_by
          ) VALUES (
            ${conversationProjectID}, ${`integration-conversation-${suffix}`},
            'Conversation Project', 'https://example.invalid/conversation.git', 'main',
            '.kabiro/actor-template.json', ${userID}
          )
        `;
        await transaction`
          INSERT INTO kabiro.ticket_conversation(id, project_id, created_by)
          VALUES (${conversationID}, ${conversationProjectID}, ${userID})
        `;
        await transaction`
          INSERT INTO kabiro.conversation_entry(
            id, conversation_id, ordinal, kind, actor, mode, body, created_by
          ) VALUES (
            ${conversationEntryID}, ${conversationID}, 1, 'user-message', 'user', 'plan',
            'Immutable conversation entry', ${userID}
          )
        `;
        await transaction`DELETE FROM kabiro.project WHERE id = ${conversationProjectID}`;
        const deletedEntries = await transaction<Array<{ count: number }>>`
          SELECT count(*)::integer AS count FROM kabiro.conversation_entry
          WHERE id = ${conversationEntryID}
        `;
        expect(deletedEntries[0]?.count).toBe(0);
        await transaction`SET CONSTRAINTS ALL IMMEDIATE`;
        throw new Error("ROLLBACK_INTEGRATION_PROBE");
      }),
    ).rejects.toThrow("ROLLBACK_INTEGRATION_PROBE");

    const concurrencyProjectID = crypto.randomUUID();
    const concurrencyTicketID = crypto.randomUUID();
    try {
      await client`
        INSERT INTO kabiro.project(
          id, slug, name, repository_url, default_branch, actor_template_path, created_by
        ) VALUES (
          ${concurrencyProjectID}, ${`integration-cas-${suffix}`}, 'Concurrency Project',
          'https://example.invalid/concurrency.git', 'main', '.kabiro/actor-template.json',
          ${userID}
        )
      `;
      await client`
        INSERT INTO kabiro.ticket(id, project_id, title, created_by)
        VALUES (${concurrencyTicketID}, ${concurrencyProjectID}, 'Concurrent Ticket', ${userID})
      `;
      const entered = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const firstUpdate = client.begin(async (sql) => {
        const [session] = await sql<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
        const changed = await sql`
          UPDATE kabiro.ticket SET description = 'first', version = version + 1
          WHERE id = ${concurrencyTicketID} AND project_id = ${concurrencyProjectID} AND version = 1
          RETURNING id
        `;
        entered.resolve();
        await release.promise;
        return { changed, pid: session?.pid };
      });
      await entered.promise;
      const secondEntered = Promise.withResolvers<number>();
      const secondUpdate = client.begin(async (sql) => {
        const [session] = await sql<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
        if (!session) throw new Error("The competing SQL session did not identify itself");
        secondEntered.resolve(session.pid);
        return sql`
          UPDATE kabiro.ticket SET description = 'second', version = version + 1
          WHERE id = ${concurrencyTicketID} AND project_id = ${concurrencyProjectID} AND version = 1
          RETURNING id
        `;
      });
      const secondPID = await secondEntered.promise;
      const observer = database.coordination();
      try {
        const deadline = Date.now() + 3_000;
        let contended = false;
        while (Date.now() < deadline) {
          const [activity] = await observer<{ waiting: boolean }[]>`
            SELECT wait_event_type='Lock' AS waiting FROM pg_stat_activity WHERE pid=${secondPID}`;
          if (activity?.waiting) {
            contended = true;
            break;
          }
          await Bun.sleep(10);
        }
        expect(contended).toBe(true);
      } finally {
        release.resolve();
        await observer.end();
      }
      const [first, second] = await Promise.all([firstUpdate, secondUpdate]);
      expect(first.pid).not.toBe(secondPID);
      expect(first.changed.length + second.length).toBe(1);
    } finally {
      await client`DELETE FROM kabiro.ticket WHERE id = ${concurrencyTicketID}`;
      await client`DELETE FROM kabiro.project WHERE id = ${concurrencyProjectID}`;
    }
  } finally {
    try {
      await client.end({ timeout: 2 });
    } finally {
      await owned.dispose();
    }
  }
}, 60_000);
