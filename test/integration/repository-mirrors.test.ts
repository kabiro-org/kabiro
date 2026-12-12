import { expect, test } from "bun:test";
import type { RepositoryMirror } from "#domain/project";
import { ForgeMirrorWriteError } from "#forge/mirrors";
import { createRepositoryMirrorController } from "../../apps/kabiro/src/integrations/repository-mirrors/controller";
import { kabiroProcess } from "../fixtures/kabiro-process";

test("repository mirrors enforce admin authority, URL validation, Forgejo CRUD/sync and concurrent serialization", async () => {
  const process = await kabiroProcess();
  const database = process.connect();
  const actor = crypto.randomUUID();
  const outsider = crypto.randomUUID();
  const projectID = crypto.randomUUID();
  const mirrors: RepositoryMirror[] = [];
  let creates = 0;
  let syncs = 0;
  let refuseCreate = false;
  const targetURL = "https://github.com/team/backup.git";
  const input = {
    commandID: crypto.randomUUID(),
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
  try {
    for (const id of [actor, outsider])
      await database.client`INSERT INTO auth."user"(id,name,email,email_verified) VALUES(${id},'Mirror user',${`${id}@mirror.invalid`},true)`;
    await database.client`UPDATE kabiro.account_access SET administrator_since=COALESCE(administrator_since,now()) WHERE user_id=${actor}`;
    await database.client`INSERT INTO kabiro.project(id,slug,name,repository_url,default_branch,actor_template_path,created_by)
      VALUES(${projectID},'mirror-proj','Mirror Project','https://forge.kabiro.test/kabiro/source','main','.kabiro/actor-template.json',${actor})`;

    await expect(controller.get(outsider, projectID)).rejects.toThrow("System Manager");
    await expect(controller.create(outsider, projectID, input)).rejects.toThrow("System Manager");
    for (const badURL of [
      "https://user:token@github.com/team/copy.git",
      "https://metadata.invalid/repo",
      "https://forge.kabiro.test/kabiro/copy.git",
    ]) {
      await expect(
        controller.create(actor, projectID, { ...input, targetURL: badURL }),
      ).rejects.toThrow("HTTPS");
    }
    await expect(controller.sync(actor, projectID, crypto.randomUUID())).rejects.toThrow(
      "Configure a mirror",
    );

    // Concurrent creates serialize cleanly: 1 succeeds, 1 conflicts.
    const concurrent = await Promise.allSettled([
      controller.create(actor, projectID, { ...input, commandID: crypto.randomUUID() }),
      controller.create(actor, projectID, { ...input, commandID: crypto.randomUUID() }),
    ]);
    expect(concurrent.filter((i) => i.status === "fulfilled")).toHaveLength(1);
    expect(concurrent.filter((i) => i.status === "rejected")).toHaveLength(1);
    expect(creates).toBe(1);

    const synced = await controller.sync(actor, projectID, crypto.randomUUID());
    expect(synced.mirrors[0]?.lastAttempt).not.toBeNull();
    await expect(
      controller.remove(actor, projectID, {
        commandID: crypto.randomUUID(),
        remoteName: "remote_mirror_1",
        targetURL: "https://github.com/wrong/repo",
      }),
    ).rejects.toThrow("identity changed");
    expect(
      (
        await controller.remove(actor, projectID, {
          commandID: crypto.randomUUID(),
          remoteName: "remote_mirror_1",
          targetURL,
        })
      ).mirrors,
    ).toHaveLength(0);

    refuseCreate = true;
    await expect(
      controller.create(actor, projectID, { ...input, commandID: crypto.randomUUID() }),
    ).rejects.toThrow("Forgejo refused");
  } finally {
    await database.client.end({ timeout: 2 });
    await process.dispose();
  }
}, 60_000);
