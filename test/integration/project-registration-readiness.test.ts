import { expect, test } from "bun:test";
import { createProjectService } from "../../apps/kabiro/src/projects/service";
import { requireSetupReady } from "../../apps/kabiro/src/setup/execution-gate";
import { eventually, kabiroProcess } from "../fixtures/kabiro-process";

test("local repository registration persists configuration intent before preparing a Project", async () => {
  const kabiro = await kabiroProcess();
  const database = kabiro.connect();
  const manager = crypto.randomUUID();
  const calls: string[] = [];
  const recoveringCalls: boolean[] = [];
  try {
    await database.client`INSERT INTO auth."user"(id,name,email)
      VALUES(${manager},'Local repository owner',${`${manager}@kabiro.test`})`;
    await database.client`UPDATE kabiro.account_access SET administrator_since=COALESCE(administrator_since,now()) WHERE user_id=${manager}`;
    const dependencies = {
      database,
      localRepositoryOrigin: "https://forge.test",
      forgeOwner: "kabiro",
      readDefaultBranch: async () => "main",
      onRegistered: async (projectID: string, userID: string, recovering: boolean) => {
        expect(userID).toBe(manager);
        const [configuration] = await database.client<{ state: string }[]>`
          SELECT state FROM kabiro.operation
          WHERE kind='projects.setup_readiness' AND idempotency_key=${`projects.setup_readiness:${projectID}:configuration`}`;
        expect(configuration?.state).toBe("pending");
        await expect(requireSetupReady(database.client, projectID)).rejects.toThrow("Confirm");
        calls.push("inspect-configuration");
        recoveringCalls.push(recovering);
      },
    };
    const service = createProjectService(dependencies);
    const slug = `local-acme-${crypto.randomUUID()}`;
    const project = await service.register(manager, {
      name: "Local ACME",
      slug,
      repositoryUrl: `https://forge.test/kabiro/${slug}.git`,
      defaultBranch: "main",
      actorTemplatePath: ".kabiro/actor-template.json",
    });
    await eventually(
      async () => calls.length,
      (count) => count === 1,
      "Registration did not prepare setup",
    );
    expect(calls).toEqual(["inspect-configuration"]);
    expect(recoveringCalls).toEqual([false]);
    await expect(requireSetupReady(database.client, project.id)).rejects.toThrow("Confirm");
    expect(
      await database.client`SELECT id FROM kabiro.runtime_attempt WHERE project_id=${project.id}`,
    ).toHaveLength(0);
    await service.recover();
    expect(recoveringCalls).toEqual([false, true]);
    await database.client`UPDATE kabiro.operation SET state='ready',completed_at=now()
      WHERE kind='projects.setup_readiness' AND idempotency_key=${`projects.setup_readiness:${project.id}:configuration`}`;
    await requireSetupReady(database.client, project.id);
    await service.recover();
    expect(recoveringCalls).toEqual([false, true]);
  } finally {
    await database.client.end({ timeout: 2 });
    await kabiro.dispose();
  }
}, 60_000);
