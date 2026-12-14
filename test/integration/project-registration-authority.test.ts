import { afterAll, beforeAll, expect, test } from "bun:test";
import { createDatabase } from "#db/client";
import { createProjectService } from "../../apps/kabiro/src/planning/projects/service";
import { seedUser, withEnv, withOwnedResource } from "../fixtures/integration-helpers";
import { ownedPostgresServer, ownedTestDatabase } from "../fixtures/postgres-server";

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

const createAdminUser = (database: Db, name = "Owned registration manager") =>
  seedUser(database.client, { name, admin: true });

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
      const [saved] = await database.client<
        { path: string }[]
      >`SELECT actor_template_path AS path FROM kabiro.project WHERE id=${project.id}`;
      expect(saved?.path).toBe(input.actorTemplatePath);
      expect(prepared).toBe(1);
      expect(await database.client`SELECT id FROM kabiro.runtime_attempt`).toHaveLength(0);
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

test.each(["manager", "account", "directory"] as const)(
  "registration rejects %s revocation at entry without Forge lookup, writes, or preparation",
  (revocation) =>
    withRegDb(async ({ database, userID, makeService }) => {
      let prepared = 0,
        reads = 0;
      if (revocation === "manager")
        await database.client`UPDATE kabiro.account_access SET administrator_since=NULL WHERE user_id=${userID}`;
      else if (revocation === "account")
        await database.client`UPDATE kabiro.account_access SET disabled_at=now() WHERE user_id=${userID}`;
      else
        await database.client`UPDATE kabiro.account_access SET directory_disabled_at=now() WHERE user_id=${userID}`;
      const service = makeService({
        readDefaultBranch: async () => {
          reads++;
          return "main";
        },
        onRegistered: async () => void prepared++,
      });
      await expect(
        service.register(userID, projectInput(`revoked-${userID}`, "Revoked registration")),
      ).rejects.toMatchObject({
        code: "forbidden",
        message:
          revocation === "manager"
            ? "System Manager access required"
            : "Account access is disabled",
      });
      expect([reads, prepared]).toEqual([0, 0]);
      await expectNoWrites(database);
    }),
  60_000,
);
