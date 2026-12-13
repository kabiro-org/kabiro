import { expect, test } from "bun:test";
import { createDeveloperIDEController } from "../../apps/kabiro/src/coding/workspace/developer-ide-controller";
import { seedProjectGraph, withOwnedResource } from "../fixtures/integration-helpers";
import { kabiroProcess } from "../fixtures/kabiro-process";

test("shared stateless developer IDE controller returns instant ready view, enforces authority, and writes zero K8s pod state", () =>
  withOwnedResource(kabiroProcess, async (owned) => {
    const database = owned.connect(4);
    const sql = database.client;
    try {
      const { userId: developerID, projectId: projectID } = await seedProjectGraph(sql, {
        userName: "Editor fixture",
        projectName: "Editor fixture",
        membership: { role: "developer", manageProject: false },
      });
      const [contributorID, adminID] = [crypto.randomUUID(), crypto.randomUUID()];
      for (const id of [contributorID, adminID])
        await sql`INSERT INTO auth."user"(id,name,email) VALUES(${id},'Editor fixture',${`${id}@kabiro.invalid`})`;
      await sql`UPDATE kabiro.account_access SET administrator_since=now() WHERE user_id=${adminID}`;
      await sql`INSERT INTO kabiro.project_membership(project_id,user_id,role,updated_by) VALUES(${projectID},${contributorID},'product-contributor',${developerID})`;

      const endpoint = "http://kabiro-developer-ide.kabiro.svc:3000";
      const controller = createDeveloperIDEController(database, `${endpoint}/ignored-path`);
      const ensured = await controller.ensure(projectID, developerID);
      expect(ensured).toEqual({
        serviceID: "shared-developer-ide",
        state: "ready",
        endpoint,
        failure: null,
      });
      expect(await controller.get(developerID)).toEqual(ensured);
      expect(await controller.get(adminID)).toEqual(ensured);
      expect(await controller.connection(developerID)).toBe(endpoint);

      for (const op of [
        () => controller.ensure(projectID, contributorID),
        () => controller.get(contributorID),
        () => controller.connection(contributorID),
      ])
        await expect(op()).rejects.toMatchObject({ code: "forbidden" });

      await sql`UPDATE kabiro.account_access SET disabled_at=now() WHERE user_id=${developerID}`;
      await expect(controller.get(developerID)).rejects.toMatchObject({ code: "forbidden" });
      await expect(controller.connection(developerID)).rejects.toMatchObject({ code: "forbidden" });

      const previous = process.env["KABIRO_DEVELOPER_IDE_URL"];
      delete process.env["KABIRO_DEVELOPER_IDE_URL"];
      try {
        await expect(createDeveloperIDEController(database).get(adminID)).rejects.toMatchObject({
          code: "unavailable",
        });
        await expect(
          createDeveloperIDEController(database, "ftp://developer-ide.svc:3000").get(adminID),
        ).rejects.toMatchObject({ code: "unavailable" });
      } finally {
        if (previous !== undefined) process.env["KABIRO_DEVELOPER_IDE_URL"] = previous;
      }
    } finally {
      await sql.end({ timeout: 2 });
    }
  }));
