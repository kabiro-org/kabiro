import { expect, test } from "bun:test";
import { createDeveloperIDEController } from "../../apps/kabiro/src/coding/workspace/developer-ide-controller";
import { kabiroProcess } from "../fixtures/kabiro-process";

const uid = () => crypto.randomUUID();

async function withFixture<T>(
  fn: (ctx: {
    database: ReturnType<Awaited<ReturnType<typeof kabiroProcess>>["connect"]>;
    developerID: string;
    contributorID: string;
    adminID: string;
    projectID: string;
  }) => Promise<T>,
) {
  const owned = await kabiroProcess();
  const database = owned.connect(4);
  const sql = database.client;
  const [developerID, contributorID, adminID, projectID] = [uid(), uid(), uid(), uid()];
  try {
    for (const id of [developerID, contributorID, adminID]) {
      await sql`INSERT INTO auth."user"(id,name,email) VALUES(${id},'Editor fixture',${`${id}@kabiro.invalid`})`;
    }
    await sql`UPDATE kabiro.account_access SET administrator_since=now() WHERE user_id=${adminID}`;
    await sql`INSERT INTO kabiro.project(id,slug,name,repository_url,default_branch,actor_template_path,created_by)
      VALUES(${projectID},${`editor-${projectID}`},'Editor fixture','https://forge.invalid/editor.git','main','.kabiro/actor-template.json',${developerID})`;
    await sql`INSERT INTO kabiro.project_membership(project_id,user_id,role,updated_by) VALUES(${projectID},${developerID},'developer',${developerID})`;
    await sql`INSERT INTO kabiro.project_membership(project_id,user_id,role,updated_by) VALUES(${projectID},${contributorID},'product-contributor',${developerID})`;
    return await fn({ database, developerID, contributorID, adminID, projectID });
  } finally {
    await sql.end({ timeout: 2 });
    await owned.dispose();
  }
}

test("shared stateless developer IDE controller returns instant ready view, enforces authority, and writes zero K8s pod state", async () => {
  await withFixture(async ({ database, developerID, contributorID, adminID, projectID }) => {
    const endpoint = "http://kabiro-developer-ide.kabiro.svc:3000";
    const controller = createDeveloperIDEController(database, `${endpoint}/ignored-path`);

    const ensured = await controller.ensure(projectID, developerID);
    expect(ensured).toEqual({
      serviceID: "shared-developer-ide",
      epoch: 1,
      state: "ready",
      endpoint,
      failure: null,
    });
    expect(await controller.get(developerID)).toEqual(ensured);
    expect(await controller.get(adminID)).toEqual(ensured);
    expect(await controller.connection(developerID, 1)).toBe(endpoint);
    await expect(controller.connection(developerID, 2)).rejects.toMatchObject({
      code: "unavailable",
    });

    // Zero K8s pod state written to account_access.developer_ide.
    const rows =
      await database.client`SELECT user_id FROM kabiro.account_access WHERE developer_ide IS NOT NULL`;
    expect(rows).toHaveLength(0);

    // Non-developers and disabled accounts are rejected.
    await expect(controller.ensure(projectID, contributorID)).rejects.toMatchObject({
      code: "forbidden",
    });
    await expect(controller.get(contributorID)).rejects.toMatchObject({ code: "forbidden" });
    await expect(controller.connection(contributorID, 1)).rejects.toMatchObject({
      code: "forbidden",
    });

    await database.client`UPDATE kabiro.account_access SET disabled_at=now() WHERE user_id=${developerID}`;
    await expect(controller.get(developerID)).rejects.toMatchObject({ code: "forbidden" });
    await expect(controller.connection(developerID, 1)).rejects.toMatchObject({
      code: "forbidden",
    });

    // stop() is a clean no-op for the shared stateless service.
    await expect(controller.stop(developerID)).resolves.toBeUndefined();

    // Unconfigured or invalid URL fails cleanly with unavailable.
    const previous = process.env["KABIRO_DEVELOPER_IDE_URL"];
    delete process.env["KABIRO_DEVELOPER_IDE_URL"];
    try {
      const unconfigured = createDeveloperIDEController(database);
      await expect(unconfigured.get(adminID)).rejects.toMatchObject({ code: "unavailable" });
      const badScheme = createDeveloperIDEController(database, "ftp://developer-ide.svc:3000");
      await expect(badScheme.get(adminID)).rejects.toMatchObject({ code: "unavailable" });
    } finally {
      if (previous !== undefined) process.env["KABIRO_DEVELOPER_IDE_URL"] = previous;
    }
  });
});
