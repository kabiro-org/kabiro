import { afterAll, beforeAll, expect, test } from "bun:test";
import { eq, is, sql } from "drizzle-orm";
import { getTableConfig, PgTable } from "drizzle-orm/pg-core";
import postgres from "postgres";
import { createDatabase, drizzleTransaction } from "#db/client";
import { baselineDigest, readMigration, shippedMigrations } from "#db/migrations";
import * as schema from "#db/schema";
import { runtimeIdentity } from "#domain/runtime";
import { verificationEnvironment } from "../../scripts/testing/test-prerequisites";
import {
  approveTicketRequirement,
  type SqlExecutor,
  seedProjectGraph,
  seedRequirement,
  seedTicket,
  seedUser,
  sha,
  spawnText,
  uid,
  withEnv,
} from "../fixtures/integration-helpers";
import { ownedPostgresServer, ownedTestDatabase } from "../fixtures/postgres-server";

let sharedServer: Awaited<ReturnType<typeof ownedPostgresServer>> | undefined;
beforeAll(async () => {
  sharedServer = await ownedPostgresServer();
}, 60_000);
afterAll(async () => {
  const server = sharedServer;
  sharedServer = undefined;
  await server?.dispose();
}, 60_000);

function postgresServer() {
  if (!sharedServer) throw new Error("Owned test PostgreSQL server is not initialized");
  return sharedServer;
}

async function withOwnedClient<T>(
  run: (ctx: { client: postgres.Sql; url: string; container: string; name: string }) => Promise<T>,
  opts: { max?: number; template?: "template0" } = {},
) {
  const server = postgresServer();
  const target = opts.template
    ? await ownedTestDatabase(server.identity, uid(), false, opts.template)
    : await ownedTestDatabase(server.identity, uid());
  const client = postgres(target.url, { max: opts.max ?? 1 });
  try {
    return await run({
      client,
      url: target.url,
      container: `kabiro-test-postgres-${server.identity.owner}`,
      name: new URL(target.url).pathname.slice(1),
    });
  } finally {
    await client.end({ timeout: 2 });
    await target.dispose();
  }
}

const initialize = async (url: string) => {
  const {
    stdout,
    stderr,
    exitCode: status,
  } = await spawnText([process.execPath, "--no-env-file", "packages/db/src/migrate.ts"], {
    env: { ...verificationEnvironment(process.env), DATABASE_URL: url },
  });
  return { status, stderr, stdout };
};

async function dump(container: string, database: string) {
  const { stdout, stderr, exitCode } = await spawnText([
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
  ]);
  if (exitCode !== 0) throw new Error(`Owned schema dump failed: ${stderr}`);
  return stdout
    .split("\n")
    .filter((l) => !l.startsWith("--") && !l.startsWith("\\") && !l.startsWith("SET "))
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

async function fingerprint() {
  const file = (await shippedMigrations())[0];
  if (!file) throw new Error("Missing native baseline");
  return baselineDigest(await readMigration(file));
}

const insertAttempt = (
  tx: SqlExecutor,
  id: string,
  projectId: string,
  workspaceId: string,
  userId: string,
  opts: {
    changeId?: string | null;
    generation?: number;
    revision?: string;
    state?: string;
    hashChar?: string;
    withActor?: boolean;
  } = {},
) => {
  const hash = (opts.hashChar ?? "a").repeat(64);
  const rev = opts.revision ?? sha("9");
  const gen = opts.generation ?? 1;
  const state = opts.state ?? "create-intended";
  return opts.withActor
    ? tx`INSERT INTO kabiro.runtime_attempt(id,project_id,change_id,workspace_id,generation,revision,state,created_by,atespace,meta)
        VALUES(${id},${projectId},${opts.changeId ?? null},${workspaceId},${gen},${rev},${state},${userId},${`fa-${id.replaceAll("-", "")}`},
          jsonb_build_object('parentConnectorTokenHash',${hash}::text,'createIntendedAt',now()::text,'actorName',${`runtime-${id.replaceAll("-", "")}`}::text,'bindingIntent','{}'::jsonb))`
    : tx`INSERT INTO kabiro.runtime_attempt(id,project_id,change_id,workspace_id,generation,revision,state,created_by,meta)
        VALUES(${id},${projectId},${opts.changeId ?? null},${workspaceId},${gen},${rev},${state},${userId},
          jsonb_build_object('parentConnectorTokenHash',${hash}::text,'createIntendedAt',now()::text))`;
};

const insertChange = (
  tx: SqlExecutor,
  id: string,
  projectId: string,
  ticketId: string,
  revId: string,
  branch: string,
  baseSha: string,
  userId: string,
) =>
  tx`INSERT INTO kabiro.change(id,project_id,ticket_id,approved_requirement_revision_id,branch_name,base_sha,state,created_by)
    VALUES(${id},${projectId},${ticketId},${revId},${branch},${baseSha},'starting',${userId})`;

async function expectSavepointRejected(
  tx: postgres.TransactionSql,
  op: (sp: postgres.TransactionSql) => Promise<unknown>,
  code: string,
  message: string,
) {
  try {
    await tx.savepoint(op);
  } catch (cause) {
    if (cause instanceof Error && "code" in cause && cause.code === code) return;
    throw cause;
  }
  throw new Error(message);
}

test(
  "Runtime Attempt ownership keeps all thirty-two surviving NULL/value combinations equivalent",
  () =>
    withOwnedClient(async ({ client }) => {
      let accepted = 0;
      await client.unsafe(
        "CREATE TEMP TABLE runtime_attempt_owner_cases (LIKE kabiro.runtime_attempt INCLUDING DEFAULTS INCLUDING CONSTRAINTS)",
      );
      const checks = await client<{ name: string }[]>`
      SELECT conname AS name FROM pg_constraint WHERE conrelid='kabiro.runtime_attempt'::regclass AND contype='c'
        AND conname IN ('runtime_attempt_native_owner','runtime_attempt_owner_shape_check','runtime_attempt_verification_shape_check') ORDER BY conname`;
      expect([...checks]).toEqual([{ name: "runtime_attempt_native_owner" }]);
      const meta = () =>
        client`jsonb_build_object('parentConnectorTokenHash',${"b".repeat(64)}::text,'createIntendedAt',now()::text)`;
      await expect(
        client`INSERT INTO runtime_attempt_owner_cases(id,project_id,workspace_id,change_id,isolated_kind,verification_id,generation,revision,state,created_by,meta)
        VALUES(${uid()},${uid()},NULL,NULL,'prebuild',NULL,1,${sha("a")},'create-intended',${uid()},${meta()})`,
      ).rejects.toMatchObject({ code: "23514", constraint_name: "runtime_attempt_native_owner" });
      for (const workspace of [null, uid()])
        for (const change of [null, uid()])
          for (const kind of [null, "verification", "staging", "publication"])
            for (const verification of [null, uid()])
              for (const isolatedOwner of [null, uid()]) {
                const allowed =
                  workspace !== null
                    ? kind === null && verification === null && isolatedOwner === null
                    : change === null &&
                      (kind === "verification"
                        ? verification !== null && isolatedOwner === null
                        : kind !== null && verification === null && isolatedOwner !== null);
                const ins = () =>
                  client`INSERT INTO runtime_attempt_owner_cases(id,project_id,workspace_id,change_id,isolated_kind,isolated_owner_id,verification_id,generation,revision,state,created_by,meta)
                  VALUES(${uid()},${uid()},${workspace},${change},${kind},${isolatedOwner},${verification},1,${sha("a")},'create-intended',${uid()},${meta()})`;
                if (allowed) {
                  await ins();
                  accepted++;
                } else {
                  await expect(ins()).rejects.toMatchObject({
                    code: "23514",
                    constraint_name: "runtime_attempt_native_owner",
                  });
                }
              }
      expect(accepted).toBe(5);
      expect(await client`SELECT id FROM runtime_attempt_owner_cases`).toHaveLength(5);
    }),
  60_000,
);

test("typed and native queries share commit, rollback and nested savepoints on the same connection", () =>
  withOwnedClient(
    async ({ client }) => {
      const id = uid();
      await expect(
        client.begin(async (tx) => {
          const db = drizzleTransaction(tx);
          await db.insert(schema.authUser).values({
            id,
            name: "Typed transaction",
            email: `typed-${id}@baseline.test`,
          });
          expect([...(await tx`SELECT name FROM auth."user" WHERE id=${id}`)]).toEqual([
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
      await client.begin(async (tx) => {
        const db = drizzleTransaction(tx);
        await db.insert(schema.authUser).values({
          id,
          name: "Committed transaction",
          email: `typed-${id}@baseline.test`,
        });
        await tx`UPDATE auth."user" SET name='Native update' WHERE id=${id}`;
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
    },
    { max: 2 },
  ));

test("reserved connection queries retain the owning connection and manual rollback/commit", () =>
  withOwnedClient(async ({ client }) => {
    drizzleTransaction(client);
    const reserved = await client.reserve();
    const id = uid();
    const db = drizzleTransaction(reserved);
    try {
      const [original] = await reserved<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
      if (!original) throw new Error("Owned reserved PostgreSQL connection is missing");
      await reserved`BEGIN`;
      await db
        .insert(schema.authUser)
        .values({ id, name: "Reserved", email: `${id}@reserved.test` });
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
    }
  }));

test(
  "fresh concurrent initialization and repeated startup preserve the native schema, Source and approvals",
  () =>
    withOwnedClient(
      async ({ client: db, url, container, name }) => {
        const [workspaceID, actorUID] = [uid(), uid()];
        const attemptID = runtimeIdentity(workspaceID, 1).attemptID;
        for (const install of await Promise.all([initialize(url), initialize(url)]))
          expect(install).toEqual({ status: 0, stderr: "", stdout: "" });
        const originalSchema = await dump(container, name);
        expect([...(await db`SELECT version,source_digest FROM kabiro.schema_migration`)]).toEqual([
          { version: 1, source_digest: await fingerprint() },
        ]);
        expect(await db`SELECT pubname FROM pg_publication`).toHaveLength(0);

        const modeledColumns: string[] = [];
        const modeledForeignKeys: string[] = [];
        for (const table of Object.values(schema)) {
          if (!is(table, PgTable)) continue;
          const cfg = getTableConfig(table);
          modeledColumns.push(...cfg.columns.map((c) => `${cfg.schema}.${cfg.name}.${c.name}`));
          for (const key of cfg.foreignKeys) {
            const ref = key.reference();
            const target = getTableConfig(ref.foreignTable);
            modeledForeignKeys.push(
              `${cfg.schema}.${cfg.name}.${key.getName()}:${ref.columns.map((c) => c.name).join(",")}=>${target.schema}.${target.name}:${ref.foreignColumns.map((c) => c.name).join(",")}`,
            );
          }
          await db.unsafe(
            `SELECT ${cfg.columns.map((c) => `"${c.name}"`).join(",")} FROM "${cfg.schema}"."${cfg.name}" LIMIT 0`,
          );
        }
        const catalogColumns = await db<{ schema: string; table: string; name: string }[]>`
        SELECT n.nspname AS schema,c.relname AS "table",a.attname AS name FROM pg_attribute a
        JOIN pg_class c ON c.oid=a.attrelid JOIN pg_namespace n ON n.oid=c.relnamespace
        WHERE n.nspname IN ('auth','kabiro') AND c.relkind='r' AND a.attnum>0 AND NOT a.attisdropped`;
        expect(modeledColumns.sort()).toEqual(
          catalogColumns.map((c) => `${c.schema}.${c.table}.${c.name}`).sort(),
        );
        const catalogFKs = await db<
          {
            schema: string;
            table: string;
            name: string;
            columns: string[];
            targetSchema: string;
            targetTable: string;
            targetColumns: string[];
          }[]
        >`SELECT n.nspname AS schema,t.relname AS "table",c.conname AS name,
          ARRAY(SELECT a.attname FROM unnest(c.conkey) WITH ORDINALITY k(id,ordinal) JOIN pg_attribute a ON a.attrelid=c.conrelid AND a.attnum=k.id ORDER BY k.ordinal) AS columns,
          rn.nspname AS "targetSchema",rt.relname AS "targetTable",
          ARRAY(SELECT a.attname FROM unnest(c.confkey) WITH ORDINALITY k(id,ordinal) JOIN pg_attribute a ON a.attrelid=c.confrelid AND a.attnum=k.id ORDER BY k.ordinal) AS "targetColumns"
        FROM pg_constraint c JOIN pg_class t ON t.oid=c.conrelid JOIN pg_namespace n ON n.oid=t.relnamespace
        JOIN pg_class rt ON rt.oid=c.confrelid JOIN pg_namespace rn ON rn.oid=rt.relnamespace
        WHERE n.nspname IN ('auth','kabiro') AND c.contype='f'`;
        expect(modeledForeignKeys.sort()).toEqual(
          catalogFKs
            .map(
              (k) =>
                `${k.schema}.${k.table}.${k.name}:${k.columns.join(",")}=>${k.targetSchema}.${k.targetTable}:${k.targetColumns.join(",")}`,
            )
            .sort(),
        );
        expect(
          await db`SELECT key FROM kabiro.installation_setting WHERE key='maintenance'`,
        ).toHaveLength(1);
        expect(
          await db`SELECT table_name FROM information_schema.columns WHERE table_schema='kabiro' AND table_name IN ('runtime_attempt','development_workspace') AND column_name='substrate'`,
        ).toHaveLength(0);
        expect(
          await db`SELECT key FROM kabiro.installation_setting WHERE key='attachment_storage'`,
        ).toHaveLength(1);

        await db.begin(async (tx) => {
          const {
            userId: actorID,
            projectId: projectID,
            ticketId,
          } = await seedProjectGraph(tx, {
            userName: "Owned native baseline",
            projectName: "Owned native baseline",
            repositoryUrl: "https://example.invalid/baseline.git",
            membership: false,
            ticket: { title: "Approved saved requirement" },
          });
          const now = new Date().toISOString();
          const tasks =
            "configuration development-secrets preview-secrets protection hook wiki main-preview".split(
              " ",
            );
          const readiness = Object.fromEntries(
            tasks.map((task) => [
              task,
              {
                id: uid(),
                state: "pending",
                payload: { task, commandId: uid() },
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
          VALUES(${workspaceID},${projectID},'personal',${actorID},'main',${sha("a")},${actorID})`;
          await insertAttempt(tx, attemptID, projectID, workspaceID, actorID, {
            revision: sha("a"),
            hashChar: "b",
            withActor: true,
          });
          await tx`UPDATE kabiro.runtime_attempt SET actor_uid=${actorUID},provision_intent='{}'::jsonb,state='ready' WHERE id=${attemptID}`;
          await approveTicketRequirement(
            tx,
            ticketId ?? "",
            actorID,
            '{"summary":"Keep this approval pinned"}',
          );
        });
        const records = () => db`SELECT 'account' AS kind,to_jsonb(a) AS value FROM auth."user" a
        UNION ALL SELECT 'project',to_jsonb(p) FROM kabiro.project p
        UNION ALL SELECT 'workspace',to_jsonb(w) FROM kabiro.development_workspace w
        UNION ALL SELECT 'attempt',to_jsonb(a) FROM kabiro.runtime_attempt a
        UNION ALL SELECT 'requirement',to_jsonb(r) FROM kabiro.ticket_revision r WHERE r.kind='requirement'
        UNION ALL SELECT 'ticket',to_jsonb(t) FROM kabiro.ticket t
        UNION ALL SELECT 'attachment-storage',to_jsonb(s) FROM kabiro.installation_setting s WHERE s.key='attachment_storage'
        ORDER BY kind`;
        const retained = await records();
        for (let run = 0; run < 2; run++) {
          expect(await initialize(url)).toEqual({ status: 0, stderr: "", stdout: "" });
          expect(await dump(container, name)).toBe(originalSchema);
          expect(await records()).toEqual(retained);
          expect([
            ...(await db`SELECT version,source_digest FROM kabiro.schema_migration`),
          ]).toEqual([{ version: 1, source_digest: await fingerprint() }]);
        }
      },
      { template: "template0" },
    ),
  60_000,
);

test.each([
  "historical versions",
  "missing fingerprint",
  "partial schema",
  "mismatched fingerprint",
] as const)(
  "invalid baseline state (%s) refuses startup without modifying retained data",
  (state) =>
    withOwnedClient(
      async ({ client: db, url, container, name }) => {
        if (state === "mismatched fingerprint") {
          expect((await initialize(url)).status).toBe(0);
          await db`UPDATE kabiro.schema_migration SET source_digest=${"0".repeat(64)} WHERE version=1`;
          await seedUser(db, { name: "Retained owner", email: "retained@baseline.test" });
        } else {
          await db.unsafe(
            `CREATE SCHEMA auth; CREATE SCHEMA kabiro; CREATE TABLE auth."user"(id text PRIMARY KEY,name text); INSERT INTO auth."user" VALUES('retained','Retained owner');`,
          );
          if (state === "historical versions") {
            await db.unsafe(
              "CREATE TABLE kabiro.schema_migration(version integer,source_digest text)",
            );
            await db`INSERT INTO kabiro.schema_migration(version,source_digest) VALUES(1,${await fingerprint()}),(37,'unknown')`;
          } else if (state === "missing fingerprint") {
            await db.unsafe(
              "CREATE TABLE kabiro.schema_migration(version integer); INSERT INTO kabiro.schema_migration VALUES(1)",
            );
          }
        }
        const before = await dump(container, name);
        const account = await db`SELECT * FROM auth."user"`;
        const registered =
          state === "partial schema" ? [] : [...(await db`SELECT * FROM kabiro.schema_migration`)];
        for (let run = 0; run < 2; run++) {
          const result = await initialize(url);
          expect(result.status).not.toBe(0);
          expect(result.stderr).toContain(
            state === "mismatched fingerprint" ? "baseline differs" : "Greenfield baseline",
          );
          expect(await db`SELECT * FROM auth."user"`).toEqual(account);
          expect(await dump(container, name)).toBe(before);
          if (state !== "partial schema")
            expect([...(await db`SELECT * FROM kabiro.schema_migration`)]).toEqual(registered);
        }
      },
      { template: "template0" },
    ),
  60_000,
);

test("PostgreSQL enforces relational constraints, unique active scopes, JSONB checks, cascades and concurrent Ticket CAS", async () => {
  const target = await ownedTestDatabase(postgresServer().identity, uid());
  const database = await withEnv({ DATABASE_URL: target.url }, () => createDatabase(2)).catch(
    async (cause) => {
      await target.dispose();
      throw cause;
    },
  );
  const { client } = database;
  const suffix = uid().slice(0, 8);
  const [personalWs, otherPersonalWs, firstAttempt, secondAttempt, otherAttempt] = [
    uid(),
    uid(),
    uid(),
    uid(),
    uid(),
  ];

  try {
    const userID = await seedUser(client, { name: "Owned database probe" });
    await expect(
      client.begin(async (tx) => {
        const otherUserID = await seedUser(tx, { name: "Other Developer" });
        const { projectId: projectID, ticketId } = await seedProjectGraph(tx, {
          existingUserId: userID,
          projectSlug: `integration-${suffix}`,
          projectName: "Integration Project",
          membership: false,
          ticket: { title: "Integration Ticket" },
        });
        const ticketID = ticketId ?? "";
        await tx`UPDATE kabiro.account_access SET desktop_background_key='the-harvesters',updated_at=now() WHERE user_id=${userID}`;
        await tx`UPDATE kabiro.account_access SET desktop_background_key='vesuvius-from-portici',updated_at=now() WHERE user_id=${otherUserID}`;
        await tx`UPDATE kabiro.account_access SET desktop_background_key='seaport-at-sunrise',updated_at=now() WHERE user_id=${userID}`;
        const prefs = await tx<{ userID: string; desktopBackgroundKey: string }[]>`
          SELECT user_id AS "userID",desktop_background_key AS "desktopBackgroundKey" FROM kabiro.account_access WHERE user_id IN (${userID},${otherUserID}) ORDER BY user_id`;
        expect(prefs.find((p) => p.userID === otherUserID)?.desktopBackgroundKey).toBe(
          "vesuvius-from-portici",
        );

        await tx`INSERT INTO kabiro.development_workspace(id,project_id,kind,owner_user_id,source_branch,source_revision,created_by)
          VALUES(${personalWs},${projectID},'personal',${userID},'main',${sha("9")},${userID}),(${otherPersonalWs},${projectID},'personal',${otherUserID},'main',${sha("9")},${otherUserID})`;
        await expectSavepointRejected(
          tx,
          (sp) =>
            sp`INSERT INTO kabiro.development_workspace(id,project_id,kind,owner_user_id,source_branch,source_revision,created_by) VALUES(${uid()},${projectID},'personal',${userID},'main',${sha("9")},${userID})`,
          "23505",
          "PostgreSQL allowed two Personal Development Workspaces for one developer and Project",
        );
        await insertAttempt(tx, firstAttempt, projectID, personalWs, userID, { withActor: true });
        await tx`UPDATE kabiro.runtime_attempt SET state='stopping' WHERE id=${firstAttempt}`;
        await expectSavepointRejected(
          tx,
          (sp) =>
            insertAttempt(sp, secondAttempt, projectID, personalWs, userID, {
              generation: 2,
              state: "starting",
              hashChar: "b",
            }),
          "23505",
          "PostgreSQL allowed two active Runtime Attempts for one Workspace",
        );
        await insertAttempt(tx, otherAttempt, projectID, otherPersonalWs, otherUserID, {
          hashChar: "7",
          withActor: true,
        });

        const { projectId: secondProjectID, ticketId: otherTicketId } = await seedProjectGraph(tx, {
          existingUserId: userID,
          projectSlug: `integration-other-${suffix}`,
          projectName: "Other Integration Project",
          membership: false,
          ticket: { title: "Other Integration Ticket" },
        });
        const otherTicketID = otherTicketId ?? "";
        const revisionID = await seedRequirement(
          tx,
          ticketID,
          userID,
          '{"summary":"PostgreSQL integration requirement"}',
        );
        const otherRevisionID = await approveTicketRequirement(
          tx,
          otherTicketID,
          userID,
          '{"summary":"Other requirement"}',
        );
        const mismatchedRevisionID = await seedRequirement(
          tx,
          otherTicketID,
          userID,
          '{"summary":"Mismatched requirement"}',
          2,
        );

        await expectSavepointRejected(
          tx,
          (sp) =>
            sp`UPDATE kabiro.ticket SET approved_requirement_revision_id=${mismatchedRevisionID},requirement_approved_by=${userID},requirement_approved_at=now() WHERE id=${ticketID}`,
          "23503",
          "PostgreSQL allowed Approval and Requirement Revision from different Tickets",
        );
        await tx`UPDATE kabiro.ticket SET approved_requirement_revision_id=${revisionID},requirement_approved_by=${userID},requirement_approved_at=now() WHERE id=${ticketID}`;

        const [changeID, ticketWs, changeAttemptID] = [uid(), uid(), uid()];
        const baseSHA = sha("e");
        const branchName = `kabiro/change-${suffix.padEnd(12, "0")}`;
        await expectSavepointRejected(
          tx,
          (sp) =>
            insertChange(
              sp,
              uid(),
              secondProjectID,
              ticketID,
              revisionID,
              "kabiro/change-111111111111",
              baseSHA,
              userID,
            ),
          "23503",
          "PostgreSQL allowed Change and Ticket from different Projects",
        );
        await expectSavepointRejected(
          tx,
          (sp) =>
            insertChange(
              sp,
              uid(),
              projectID,
              ticketID,
              otherRevisionID,
              "kabiro/change-222222222222",
              baseSHA,
              userID,
            ),
          "23503",
          "PostgreSQL allowed Change and Approval from different Tickets",
        );
        await insertChange(
          tx,
          changeID,
          projectID,
          ticketID,
          revisionID,
          branchName,
          baseSHA,
          userID,
        );
        await tx`INSERT INTO kabiro.development_workspace(id,project_id,kind,ticket_id,change_id,source_branch,source_revision,created_by)
          VALUES(${ticketWs},${projectID},'ticket',${ticketID},${changeID},${branchName},${baseSHA},${userID})`;
        await expectSavepointRejected(
          tx,
          (sp) =>
            sp`INSERT INTO kabiro.development_workspace(id,project_id,kind,ticket_id,change_id,source_branch,source_revision,created_by) VALUES(${uid()},${projectID},'ticket',${ticketID},${changeID},${branchName},${baseSHA},${userID})`,
          "23505",
          "PostgreSQL allowed two Ticket Workspaces for one Ticket",
        );
        await expectSavepointRejected(
          tx,
          (sp) =>
            insertChange(
              sp,
              uid(),
              projectID,
              ticketID,
              revisionID,
              "kabiro/change-333333333333",
              baseSHA,
              userID,
            ),
          "23505",
          "PostgreSQL allowed a second active Change for one Ticket",
        );
        await expectSavepointRejected(
          tx,
          (sp) =>
            insertAttempt(sp, uid(), secondProjectID, ticketWs, userID, {
              changeId: changeID,
              revision: baseSHA,
              hashChar: "1",
            }),
          "23503",
          "PostgreSQL allowed a Change Runtime Attempt in another Project",
        );
        await insertAttempt(tx, changeAttemptID, projectID, ticketWs, userID, {
          changeId: changeID,
          revision: baseSHA,
          hashChar: "3",
          withActor: true,
        });
        await expectSavepointRejected(
          tx,
          (sp) =>
            insertAttempt(sp, uid(), projectID, ticketWs, userID, {
              changeId: changeID,
              generation: 2,
              revision: baseSHA,
              state: "starting",
              hashChar: "5",
            }),
          "23505",
          "PostgreSQL allowed two active Runtime Attempts for one Change",
        );

        const [candidateSHA, verificationID, knowledgeRevId] = [sha("d"), uid(), uid()];
        await tx`INSERT INTO kabiro.verification(id,change_id,commit_sha,pull_request_number,action_run_id,action_run_url,state,summary,completed_at,created_by)
          VALUES(${verificationID},${changeID},${candidateSHA},1,9,'https://example.invalid/actions/9','succeeded','passed',now(),${userID})`;
        await tx`UPDATE kabiro.change SET delivery_approval=${JSON.stringify({ id: uid(), verificationId: verificationID, commitSha: candidateSHA, approvedBy: userID, approvedAt: new Date().toISOString(), candidateReviewId: null })}::jsonb WHERE id=${changeID}`;
        const citations = [{ path: "README.md", commitSha: sha("a") }];
        const revisions = [
          {
            id: knowledgeRevId,
            ordinal: 1,
            kind: "generated",
            title: "Overview",
            body: "# Overview",
            sourceCommitSha: sha("a"),
            citations,
            generationId: uid(),
            createdBy: userID,
            createdAt: new Date().toISOString(),
          },
        ];
        await tx`INSERT INTO kabiro.knowledge_page(id,project_id,slug,title,current_revision_id,current_body,generated_body,source_commit_sha,citations,revisions,created_by)
          VALUES(${uid()},${projectID},'overview','Overview',${knowledgeRevId},'# Overview','# Overview',${sha("a")},${JSON.stringify(citations)}::jsonb,${JSON.stringify(revisions)}::jsonb,${userID})`;

        const { projectId: convProjectID } = await seedProjectGraph(tx, {
          existingUserId: userID,
          projectSlug: `integration-conversation-${suffix}`,
          projectName: "Conversation Project",
          membership: false,
        });
        const [convID, entryID] = [uid(), uid()];
        await tx`INSERT INTO kabiro.ticket_conversation(id,project_id,created_by) VALUES(${convID},${convProjectID},${userID})`;
        await tx`INSERT INTO kabiro.conversation_entry(id,conversation_id,ordinal,kind,actor,mode,body,created_by)
          VALUES(${entryID},${convID},1,'user-message','user','plan','Immutable conversation entry',${userID})`;
        await tx`DELETE FROM kabiro.project WHERE id=${convProjectID}`;
        const [deleted] = await tx<
          { count: number }[]
        >`SELECT count(*)::integer AS count FROM kabiro.conversation_entry WHERE id=${entryID}`;
        expect(deleted?.count).toBe(0);
        await tx`SET CONSTRAINTS ALL IMMEDIATE`;
        throw new Error("ROLLBACK_INTEGRATION_PROBE");
      }),
    ).rejects.toThrow("ROLLBACK_INTEGRATION_PROBE");

    const { projectId: casProjectID } = await seedProjectGraph(client, {
      existingUserId: userID,
      projectSlug: `integration-cas-${suffix}`,
      projectName: "Concurrency Project",
      membership: false,
    });
    const casTicketID = await seedTicket(client, casProjectID, userID, {
      title: "Concurrent Ticket",
    });
    try {
      const [entered, release, secondEntered] = [
        Promise.withResolvers<void>(),
        Promise.withResolvers<void>(),
        Promise.withResolvers<number>(),
      ];
      const firstUpdate = client.begin(async (tx) => {
        const [session] = await tx<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
        const changed =
          await tx`UPDATE kabiro.ticket SET description='first',version=version+1 WHERE id=${casTicketID} AND project_id=${casProjectID} AND version=1 RETURNING id`;
        entered.resolve();
        await release.promise;
        return { changed, pid: session?.pid };
      });
      await entered.promise;
      const secondUpdate = client.begin(async (tx) => {
        const [session] = await tx<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
        if (!session) throw new Error("The competing SQL session did not identify itself");
        secondEntered.resolve(session.pid);
        return tx`UPDATE kabiro.ticket SET description='second',version=version+1 WHERE id=${casTicketID} AND project_id=${casProjectID} AND version=1 RETURNING id`;
      });
      const secondPID = await secondEntered.promise;
      const observer = postgres(target.url, { max: 1 });
      try {
        const deadline = Date.now() + 3_000;
        let contended = false;
        while (Date.now() < deadline) {
          const [activity] = await observer<
            { waiting: boolean }[]
          >`SELECT wait_event_type='Lock' AS waiting FROM pg_stat_activity WHERE pid=${secondPID}`;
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
      await client`DELETE FROM kabiro.ticket WHERE id=${casTicketID}`;
      await client`DELETE FROM kabiro.project WHERE id=${casProjectID}`;
    }
  } finally {
    try {
      await client.end({ timeout: 2 });
    } finally {
      await target.dispose();
    }
  }
}, 60_000);
