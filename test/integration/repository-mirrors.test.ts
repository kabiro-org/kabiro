import { expect, test } from "bun:test";
import type { RepositoryMirror } from "#domain/project";
import { ForgeMirrorWriteError } from "#forge/mirrors";
import { createRepositoryMirrorController } from "../../apps/kabiro/src/integrations/repository-mirrors/controller";
import { seedProjectGraph, withOwnedResource } from "../fixtures/integration-helpers";
import { kabiroProcess } from "../fixtures/kabiro-process";

const uid = () => crypto.randomUUID();

test(
  "repository mirrors enforce admin authority, URL validation, Forgejo CRUD/sync and concurrent serialization",
  () => withOwnedResource(kabiroProcess, runRepositoryMirrorsTest),
  60_000,
);

async function runRepositoryMirrorsTest(proc: Awaited<ReturnType<typeof kabiroProcess>>) {
  const database = proc.connect();
  try {
    const { userId: actor, projectId: projectID } = await seedProjectGraph(database.client, {
      userName: "Mirror user",
      projectSlug: "mirror-proj",
      projectName: "Mirror Project",
      repositoryUrl: "https://forge.kabiro.test/kabiro/source",
      membership: false,
    });
    await database.client`UPDATE kabiro.account_access SET administrator_since=COALESCE(administrator_since,now()) WHERE user_id=${actor}`;
    const outsider = uid();
    await database.client`INSERT INTO auth."user"(id,name,email,email_verified) VALUES(${outsider},'Mirror user',${`${outsider}@mirror.invalid`},true)`;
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
            creates++;
            if (refuseCreate) throw new ForgeMirrorWriteError(false);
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
            syncs++;
            for (const mirror of mirrors)
              mirror.lastAttempt = new Date(Date.now() + syncs * 1000).toISOString();
          },
          async remove(_repo, name) {
            const i = mirrors.findIndex((v) => v.remoteName === name);
            if (i >= 0) mirrors.splice(i, 1);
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
    await expect(controller.sync(actor, projectID, uid())).rejects.toThrow("Configure a mirror");

    const concurrent = await Promise.allSettled([
      controller.create(actor, projectID, { ...input, commandID: uid() }),
      controller.create(actor, projectID, { ...input, commandID: uid() }),
    ]);
    expect(concurrent.map((i) => i.status).sort()).toEqual(["fulfilled", "rejected"]);
    expect(creates).toBe(1);
    expect((await controller.sync(actor, projectID, uid())).mirrors[0]?.lastAttempt).not.toBeNull();
    await expect(
      controller.remove(actor, projectID, {
        commandID: uid(),
        remoteName: "remote_mirror_1",
        targetURL: "https://github.com/wrong/repo",
      }),
    ).rejects.toThrow("identity changed");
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
    await expect(
      controller.create(actor, projectID, { ...input, commandID: uid() }),
    ).rejects.toThrow("Forgejo refused");
  } finally {
    await database.client.end({ timeout: 2 });
  }
}
