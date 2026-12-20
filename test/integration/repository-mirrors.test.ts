import { expect, test } from "bun:test";
import type { RepositoryMirror } from "#domain/project";
import { ForgeHttpError } from "#forge/forge";
import { createRepositoryMirrorController } from "../../apps/kabiro/src/integrations/repository-mirrors/controller";
import {
  seedProjectGraph,
  seedUser,
  type TestDb,
  uid,
  withTestDb,
} from "../fixtures/integration-helpers";

test(
  "repository mirrors enforce admin authority, URL validation, and Forgejo CRUD/sync",
  () => withTestDb((db) => runRepositoryMirrorsTest(db), { endTimeout: 2 }),
  60_000,
);

async function runRepositoryMirrorsTest(database: TestDb) {
  const { userId: actor, projectId: projectID } = await seedProjectGraph(database.client, {
    userName: "Mirror user",
    projectSlug: "mirror-proj",
    projectName: "Mirror Project",
    repositoryUrl: "https://forge.kabiro.test/kabiro/source",
    admin: true,
    membership: false,
  });
  const outsider = await seedUser(database.client, { name: "Mirror user" });
  const mirrors: RepositoryMirror[] = [];
  let creates = 0,
    syncs = 0,
    refuseCreate = false;
  const targetURL = "https://github.com/team/backup.git";
  const input = {
    commandID: uid(),
    targetURL,
    username: "git-user",
    token: "private-mirror-token",
    confirmOverwrite: true as const,
  };
  const controller = createRepositoryMirrorController({
    database,
    apiURL: "https://forge.kabiro.test/api/v1/",
    publicURL: "https://forge.kabiro.test",
    owner: "kabiro",
    allowedOrigins: ["https://github.com"],
    forge: {
      pushMirrors: {
        list: async () => mirrors.map((v) => ({ ...v })),
        async create(_repo, value) {
          expect(value.token).toBe(input.token);
          if (refuseCreate || mirrors.some((m) => m.targetURL === value.targetURL))
            throw new ForgeHttpError(422, "refused");
          creates++;
          const mirror = {
            remoteName: "remote_mirror_1",
            targetURL,
            syncOnCommit: true,
            interval: "1h0m0s",
            branchFilter: "",
            lastAttempt: null,
            failed: false,
          };
          mirrors.push(mirror);
          return mirror;
        },
        async sync() {
          if (mirrors.length === 0) throw new ForgeHttpError(404, "no mirrors");
          syncs++;
          for (const mirror of mirrors)
            mirror.lastAttempt = new Date(Date.now() + syncs * 1000).toISOString();
        },
        async remove(_repo, name) {
          const i = mirrors.findIndex((v) => v.remoteName === name);
          if (i < 0) throw new ForgeHttpError(404, "missing remote");
          mirrors.splice(i, 1);
        },
      },
    },
  });

  await expect(controller.get(outsider, projectID)).rejects.toThrow("System Manager");
  await expect(controller.create(outsider, projectID, input)).rejects.toThrow("System Manager");
  for (const badURL of [
    "https://user:token@github.com/team/copy.git",
    "https://metadata.invalid/repo",
    "https://forge.kabiro.test/kabiro/copy.git",
  ])
    await expect(
      controller.create(actor, projectID, { ...input, targetURL: badURL }),
    ).rejects.toThrow("HTTPS");
  await expect(controller.sync(actor, projectID)).rejects.toThrow("Forgejo refused");

  expect(
    (await controller.create(actor, projectID, { ...input, commandID: uid() })).mirrors,
  ).toHaveLength(1);
  await expect(controller.create(actor, projectID, { ...input, commandID: uid() })).rejects.toThrow(
    "Forgejo refused",
  );
  expect(creates).toBe(1);
  expect((await controller.sync(actor, projectID)).mirrors[0]?.lastAttempt).not.toBeNull();
  await expect(
    controller.remove(actor, projectID, {
      commandID: uid(),
      remoteName: "missing_remote",
      targetURL,
    }),
  ).rejects.toThrow("Forgejo refused");
  expect(
    (
      await controller.remove(actor, projectID, {
        commandID: uid(),
        remoteName: "remote_mirror_1",
        targetURL,
      })
    ).mirrors,
  ).toHaveLength(0);
  refuseCreate = true;
  await expect(controller.create(actor, projectID, { ...input, commandID: uid() })).rejects.toThrow(
    "Forgejo refused",
  );
}
