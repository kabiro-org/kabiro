import { afterAll, beforeAll, expect, test } from "bun:test";
import { createDatabase } from "#db/client";
import { createProjectService } from "../../apps/kabiro/src/planning/projects/service";
import { withOwnedResource } from "../fixtures/integration-helpers";
import { ownedPostgresServer, ownedTestDatabase } from "../fixtures/postgres-server";
import { withEnv } from "../fixtures/substrate";

const uid = () => crypto.randomUUID();
type Db = ReturnType<typeof createDatabase>;

let server: Awaited<ReturnType<typeof ownedPostgresServer>>;
beforeAll(async () => {
  server = await ownedPostgresServer();
}, 60_000);
afterAll(async () => {
  await server?.dispose();
}, 60_000);

async function expectNoWrites(database: Db) {
  for (const table of ["project", "project_membership", "runtime_attempt"])
    expect(await database.client.unsafe(`SELECT * FROM kabiro.${table}`)).toHaveLength(0);
}

async function createAdminUser(database: Db, name = "Owned registration manager") {
  const userID = uid();
  await database.client`INSERT INTO auth."user"(id,name,email) VALUES(${userID},${name},${`${userID}@registration.invalid`})`;
  await database.client`UPDATE kabiro.account_access SET administrator_since=COALESCE(administrator_since,now()) WHERE user_id=${userID}`;
  return userID;
}

const projectInput = (slug: string, name: string, defaultBranch = "main") => ({
  slug,
  name,
  repositoryUrl: `https://forge.invalid/owned/${slug}.git`,
  defaultBranch,
  actorTemplatePath: ".kabiro/actor-template.json",
});

function withRegDb<T>(
  run: (ctx: {
    database: Db;
    userID: string;
    makeService: (
      overrides?: Partial<Parameters<typeof createProjectService>[0]>,
    ) => ReturnType<typeof createProjectService>;
  }) => Promise<T>,
) {
  return withOwnedResource(
    () => ownedTestDatabase(server.identity, uid()),
    async (owned) => {
      const database = await withEnv({ DATABASE_URL: owned.url }, async () => createDatabase(6));
      try {
        const userID = await createAdminUser(database);
        return await run({
          database,
          userID,
          makeService: (overrides = {}) =>
            createProjectService({
              database,
              localRepositoryOrigin: "https://forge.invalid",
              forgeOwner: "owned",
              readDefaultBranch: async () => "main",
              onRegistered: async () => {},
              ...overrides,
            }),
        });
      } finally {
        await database.client.end({ timeout: 2 });
      }
    },
  );
}

test(
  "native registration admits the actual non-main default and persists its ActorTemplate without execution",
  () =>
    withRegDb(async ({ database, userID, makeService }) => {
      let prepared = 0;
      const reads: { owner: string; name: string }[] = [];
      const service = makeService({
        readDefaultBranch: async (repo) => {
          reads.push(repo);
          return "trunk";
        },
        onRegistered: async () => void prepared++,
      });
      const input = projectInput(`native-${userID}`, "Native Project", "trunk");
      const project = await service.register(userID, input);
      expect(project.defaultBranch).toBe("trunk");
      expect(reads).toEqual([{ owner: "owned", name: input.slug }]);
      expect(project.actorTemplatePath).toBe(input.actorTemplatePath);
      expect(project).not.toHaveProperty("devcontainerPath");
      const [saved] = await database.client<
        { path: string }[]
      >`SELECT actor_template_path AS path FROM kabiro.project WHERE id=${project.id}`;
      expect(saved?.path).toBe(input.actorTemplatePath);
      expect(prepared).toBe(1);
      expect(await database.client`SELECT id FROM kabiro.runtime_attempt`).toHaveLength(0);
      await expect(
        service.register(userID, {
          ...input,
          slug: `retired-${userID}`,
          devcontainerPath: ".devcontainer/devcontainer.json",
        } as Parameters<typeof service.register>[1]),
      ).rejects.toThrow();
      expect(await database.client`SELECT id FROM kabiro.project`).toHaveLength(1);
      expect(prepared).toBe(1);
    }),
  60_000,
);

test(
  "registration rejects a repository-name/slug mismatch without persisting rows or preparing the Project",
  () =>
    withRegDb(async ({ database, userID, makeService }) => {
      let prepared = 0,
        reads = 0;
      const service = makeService({
        forgeOwner: "kabiro-mutation",
        readDefaultBranch: async () => {
          reads++;
          return "main";
        },
        onRegistered: async () => void prepared++,
      });
      await expect(
        service.register(userID, {
          slug: "native-observation-4777f596",
          name: "Mismatched Project",
          repositoryUrl: "https://forge.invalid/kabiro-mutation/kabiro-source-perf-d6b1f748.git",
          defaultBranch: "main",
          actorTemplatePath: ".kabiro/actor-template.json",
        }),
      ).rejects.toMatchObject({
        code: "invalid",
        message: "Project repository name must match its slug.",
      });
      await expectNoWrites(database);
      expect([prepared, reads]).toEqual([0, 0]);
    }),
  60_000,
);

test.each(["mismatched", "unavailable"] as const)(
  "registration rejects a %s repository default branch without writes or preparation",
  (branch) =>
    withRegDb(async ({ database, userID, makeService }) => {
      const slug = `branch-${userID}`;
      let prepared = 0;
      const reads: { owner: string; name: string }[] = [];
      const service = makeService({
        readDefaultBranch: async (repo) => {
          reads.push(repo);
          if (branch === "unavailable") throw Error("Owned Forge lookup failed");
          return "trunk";
        },
        onRegistered: async () => void prepared++,
      });
      await expect(
        service.register(userID, projectInput(slug, "Owned default branch")),
      ).rejects.toMatchObject({
        code: branch === "mismatched" ? "invalid" : "unavailable",
        message:
          branch === "mismatched"
            ? "Project branch must match the repository default branch."
            : "Kabiro could not confirm the repository default branch. Check Forgejo access and try again.",
      });
      expect(reads).toEqual([{ owner: "owned", name: slug }]);
      await expectNoWrites(database);
      expect(prepared).toBe(0);
    }),
  60_000,
);

test.each(["manager", "account"] as const)(
  "registration releases account row locks during Forge lookup and rechecks %s revocation before writes",
  (revocation) =>
    withRegDb(async ({ database, userID, makeService }) => {
      const [entered, finished] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
      let registration: Promise<unknown> | undefined;
      let registered = 0,
        reads = 0;
      try {
        const service = makeService({
          readDefaultBranch: async () => {
            reads++;
            entered.resolve();
            await finished.promise;
            return "main";
          },
          onRegistered: async () => void registered++,
        });
        registration = service
          .register(userID, projectInput(`lookup-${userID}`, "Revoked during Forge lookup"))
          .then(
            (v) => v,
            (c: unknown) => c,
          );
        expect(
          await Promise.race([entered.promise.then(() => true), registration.then(() => false)]),
        ).toBe(true);
        await database.client.begin(async (sql) => {
          await sql`SET LOCAL lock_timeout = '2s'`;
          const [locked] = await sql<
            { user_id: string }[]
          >`SELECT user_id FROM kabiro.account_access WHERE user_id=${userID} FOR UPDATE NOWAIT`;
          expect(locked?.user_id).toBe(userID);
          if (revocation === "manager")
            await sql`UPDATE kabiro.account_access SET administrator_since=NULL WHERE user_id=${userID}`;
          else
            await sql`UPDATE kabiro.account_access SET disabled_at=now() WHERE user_id=${userID}`;
        });
        finished.resolve();
        expect(await registration).toMatchObject({
          code: "forbidden",
          message:
            revocation === "manager"
              ? "System Manager access required"
              : "Account access is disabled",
        });
        expect([reads, registered]).toEqual([1, 0]);
        await expectNoWrites(database);
      } finally {
        finished.resolve();
        await Promise.allSettled([registration]);
      }
    }),
  60_000,
);

test.each(["manager", "account", "directory"] as const)(
  "registration rechecks %s revocation after an observed PostgreSQL account row-lock wait without blocking unrelated users",
  (revocation) =>
    withRegDb(async ({ database, userID, makeService }) => {
      const otherUserID = await createAdminUser(database, "Unrelated registration manager");
      const actorSlug = `owned-${userID}`,
        otherSlug = `unrelated-${otherUserID}`;
      let actorRegistered = 0,
        actorReads = 0,
        otherRegistered = 0,
        otherReads = 0;
      const [entered, finished] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
      let registration: Promise<unknown> | undefined;
      let blocker: Promise<unknown> | undefined;
      let blockerPid = 0;
      try {
        const service = makeService({
          readDefaultBranch: async (repo) => {
            if (repo.name === actorSlug) actorReads++;
            else if (repo.name === otherSlug) otherReads++;
            return "main";
          },
          onRegistered: async (_projectID, actorID) => {
            if (actorID === userID) actorRegistered++;
            else if (actorID === otherUserID) otherRegistered++;
          },
        });
        blocker = database.client.begin(async (sql) => {
          const [locked] = await sql<
            { pid: number; user_id: string }[]
          >`SELECT pg_backend_pid() AS pid, user_id FROM kabiro.account_access WHERE user_id=${userID} FOR UPDATE`;
          blockerPid = locked?.pid ?? 0;
          expect(locked?.user_id).toBe(userID);
          entered.resolve();
          await finished.promise;
          if (revocation === "manager")
            await sql`UPDATE kabiro.account_access SET administrator_since=NULL WHERE user_id=${userID}`;
          else if (revocation === "account")
            await sql`UPDATE kabiro.account_access SET disabled_at=now() WHERE user_id=${userID}`;
          else
            await sql`UPDATE kabiro.account_access SET directory_disabled_at=now() WHERE user_id=${userID}`;
        });
        await entered.promise;
        registration = service
          .register(userID, projectInput(actorSlug, "Revoked registration"))
          .then(
            (v) => v,
            (c: unknown) => c,
          );
        let waiting = false;
        for (let attempt = 0; attempt < 100; attempt++) {
          const [lock] = await database.client<{ waiting: boolean }[]>`
            SELECT EXISTS(
              SELECT 1 FROM pg_stat_activity
              WHERE datname=current_database() AND wait_event_type='Lock'
                AND ${blockerPid}=ANY(pg_blocking_pids(pid))
                AND query ILIKE '%account_access%' AND query ILIKE '%for share%'
            ) AS waiting`;
          if (lock?.waiting) {
            waiting = true;
            break;
          }
          await Bun.sleep(10);
        }
        expect(waiting).toBe(true);
        const unrelatedProject = await service.register(
          otherUserID,
          projectInput(otherSlug, "Unrelated registration"),
        );
        expect(unrelatedProject.slug).toBe(otherSlug);
        expect([otherReads, otherRegistered]).toEqual([1, 1]);
        finished.resolve();
        await blocker;
        expect(await registration).toMatchObject({
          code: "forbidden",
          message:
            revocation === "manager"
              ? "System Manager access required"
              : "Account access is disabled",
        });
        expect([actorRegistered, actorReads]).toEqual([0, 0]);
        expect(
          await database.client`SELECT id FROM kabiro.project WHERE created_by=${userID}`,
        ).toHaveLength(0);
        expect(
          await database.client`SELECT project_id FROM kabiro.project_membership WHERE user_id=${userID}`,
        ).toHaveLength(0);
        expect(await database.client`SELECT id FROM kabiro.runtime_attempt`).toHaveLength(0);
      } finally {
        finished.resolve();
        await Promise.allSettled([blocker, registration]);
      }
    }),
  60_000,
);
