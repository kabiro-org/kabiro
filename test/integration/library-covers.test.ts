import { expect, test } from "bun:test";
import { defaultLibraryCover, libraryCoverCatalog } from "#domain/skills-and-mcp";
import { createSkillController } from "../../apps/kabiro/src/agents/skills/controller";
import { createMCPLibrary } from "../../apps/kabiro/src/integrations/mcp/library-service";
import { seedProjectGraph, withOwnedResource } from "../fixtures/integration-helpers";
import { kabiroProcess } from "../fixtures/kabiro-process";
import { fixtureValue } from "../fixtures/value";

test("library covers persist separately, enforce owning-scope authority and never reconfigure work", () =>
  withOwnedResource(kabiroProcess, async (fixture) => {
    const database = fixture.connect();
    const admin = "01994a7d-0000-7000-8000-000000000001";
    const [owner, other, manager, skillLibraryId, mcpLibraryId] = Array.from({ length: 5 }, () =>
      crypto.randomUUID(),
    ) as [string, string, string, string, string];
    try {
      const { projectId: project } = await seedProjectGraph(database.client, {
        userId: admin,
        userName: "Cover administrator",
        email: `admin-${fixture.id}@covers.test`,
        admin: true,
        projectName: "Cover proof",
        membership: false,
      });
      await database.client`UPDATE kabiro.account_access SET administrator_since=COALESCE(administrator_since,now()) WHERE user_id=${admin}`;
      for (const id of [owner, other, manager])
        await database.client`INSERT INTO auth."user"(id,name,email,email_verified) VALUES (${id},'Cover author',${`${id}@covers.test`},true)`;
      for (const id of [owner, manager])
        await database.client`INSERT INTO kabiro.project_membership(project_id,user_id,role,manage_project,updated_by) VALUES (${project},${id},'product-contributor',${id === manager},${admin})`;

      const skills = createSkillController(database);
      const mcp = createMCPLibrary(database);
      const skillSave = {
        libraryId: skillLibraryId,
        revisionId: crypto.randomUUID(),
        expectedRevision: 0,
        scope: "personal",
        content: {
          key: "cover-proof",
          name: "Cover proof",
          description: "Use for owned cover verification.",
          instructions: "Retain the approved instructions.",
          roles: ["planning"],
          references: [],
        },
      };
      const mcpSave = {
        libraryId: mcpLibraryId,
        revisionId: crypto.randomUUID(),
        expectedRevision: 0,
        scope: "personal",
        content: {
          name: "Cover source",
          description: "Read approved sources.",
          endpoint: "https://owned.example/mcp",
          authentication: "none",
          provider: "custom",
          roles: ["planning"],
        },
      };
      await skills.library.save(skillSave, owner);
      await mcp.save(mcpSave, owner);

      const skillEntry = async () =>
        fixtureValue(
          (await skills.getLibrary(owner, project)).entries.find((e) => e.id === skillLibraryId),
          "skillEntry",
        );
      const mcpEntry = async () =>
        fixtureValue(
          (await mcp.view(owner, project)).entries.find((e) => e.id === mcpLibraryId),
          "mcpEntry",
        );
      expect((await skillEntry()).cover).toEqual({
        key: defaultLibraryCover(skillLibraryId),
        version: 1,
      });
      expect((await mcpEntry()).cover).toEqual({
        key: defaultLibraryCover(mcpLibraryId),
        version: 1,
      });
      expect((await skills.getLibrary(other)).entries.some((e) => e.id === skillLibraryId)).toBe(
        false,
      );
      expect((await mcp.view(other)).entries.some((e) => e.id === mcpLibraryId)).toBe(false);

      const savedSkillCurrent = structuredClone((await skillEntry()).current);
      const savedMcpRevisions = structuredClone((await mcpEntry()).revisions);
      await skills.chooseLibrary(
        {
          libraryId: skillLibraryId,
          projectId: project,
          scope: "personal",
          role: "planning",
          state: "enable",
        },
        owner,
        project,
      );
      await database.client`UPDATE kabiro.library_item
        SET connection_revision_id=${mcpSave.revisionId},connection_state='ready',connection_version=2,credential_epoch=${crypto.randomUUID()},authorized_by=${owner}
        WHERE kind='mcp' AND id=${mcpLibraryId}`;
      const [connection] =
        await database.client`SELECT connection_revision_id,connection_state,connection_version,secret_key,credential_epoch,tools,allowed_tools,project_grants,authorized_by,connection_updated_at FROM kabiro.library_item WHERE kind='mcp' AND id=${mcpLibraryId}`;
      if (!connection) throw new Error("Owned MCP connection was not retained");
      const choices = [
        ...(await database.client`SELECT choices FROM kabiro.library_item WHERE kind='skill' AND id=${skillLibraryId}`),
      ];

      const first = fixtureValue(
        libraryCoverCatalog.find(
          (c) =>
            c.key !== defaultLibraryCover(skillLibraryId) &&
            c.key !== defaultLibraryCover(mcpLibraryId),
        ),
        "first cover",
      ).key;
      const skillCommand = { libraryId: skillLibraryId, key: first, expectedVersion: 1 };
      const mcpCommand = { libraryId: mcpLibraryId, key: first, expectedVersion: 1 };
      await skills.library.cover(skillCommand, owner);
      await skills.library.cover(skillCommand, owner);
      expect((await skillEntry()).cover).toEqual({ key: first, version: 2 });
      expect((await mcpEntry()).cover).toEqual({
        key: defaultLibraryCover(mcpLibraryId),
        version: 1,
      });
      await mcp.cover(mcpCommand, owner);
      await mcp.cover(mcpCommand, owner);
      expect((await mcpEntry()).cover).toEqual({ key: first, version: 2 });
      await expect(
        skills.library.cover({ ...skillCommand, expectedVersion: 2 }, other),
      ).rejects.toThrow("not found");
      await expect(mcp.cover({ ...mcpCommand, expectedVersion: 2 }, other)).rejects.toThrow(
        "cannot manage",
      );
      await expect(
        mcp.cover({ ...mcpCommand, key: "https://example.com/image.png" }, owner),
      ).rejects.toThrow();

      const alternatives = libraryCoverCatalog.filter((c) => c.key !== first).slice(0, 2);
      for (const [library, id, command] of [
        [skills.library, skillLibraryId, skillCommand],
        [mcp, mcpLibraryId, mcpCommand],
      ] as const) {
        const concurrent = await Promise.allSettled(
          alternatives.map((c) =>
            library.cover({ libraryId: id, key: c.key, expectedVersion: 2 }, owner),
          ),
        );
        expect(concurrent.filter((r) => r.status === "fulfilled")).toHaveLength(1);
        expect(concurrent.filter((r) => r.status === "rejected")).toHaveLength(1);
        await expect(library.cover(command, owner)).rejects.toThrow("changed elsewhere");
      }
      expect((await skillEntry()).current).toEqual(savedSkillCurrent);
      expect((await mcpEntry()).revisions).toEqual(savedMcpRevisions);
      expect([
        ...(await database.client`SELECT connection_revision_id,connection_state,connection_version,secret_key,credential_epoch,tools,allowed_tools,project_grants,authorized_by,connection_updated_at FROM kabiro.library_item WHERE kind='mcp' AND id=${mcpLibraryId}`),
      ]).toEqual([connection]);
      expect([
        ...(await database.client`SELECT choices FROM kabiro.library_item WHERE kind='skill' AND id=${skillLibraryId}`),
      ]).toEqual(choices);

      const [skillCover, mcpCover] = [(await skillEntry()).cover, (await mcpEntry()).cover];
      await skills.library.save(
        {
          ...skillSave,
          revisionId: crypto.randomUUID(),
          expectedRevision: 1,
          content: { ...skillSave.content, name: "Renamed guidance" },
        },
        owner,
      );
      await mcp.save(
        {
          ...mcpSave,
          revisionId: crypto.randomUUID(),
          expectedRevision: 1,
          content: { ...mcpSave.content, name: "Renamed source" },
        },
        owner,
      );
      expect((await skillEntry()).cover).toEqual(skillCover);
      expect((await mcpEntry()).cover).toEqual(mcpCover);

      for (const [library, save] of [
        [skills.library, skillSave],
        [mcp, mcpSave],
      ] as const) {
        const sharedId = crypto.randomUUID();
        await library.save(
          {
            ...save,
            libraryId: sharedId,
            revisionId: crypto.randomUUID(),
            scope: "project",
            projectId: project,
          },
          manager,
        );
        await expect(
          library.cover({ libraryId: sharedId, key: first, expectedVersion: 1 }, owner),
        ).rejects.toThrow(/manager|cannot manage/i);
        await library.cover({ libraryId: sharedId, key: first, expectedVersion: 1 }, manager);
        await database.client`UPDATE kabiro.project_membership SET manage_project=false WHERE project_id=${project} AND user_id=${manager}`;
        await expect(
          library.cover(
            {
              libraryId: sharedId,
              key: fixtureValue(alternatives[0], "alternatives[0]").key,
              expectedVersion: 2,
            },
            manager,
          ),
        ).rejects.toThrow(/manager|cannot manage/i);
        await database.client`UPDATE kabiro.project_membership SET manage_project=true WHERE project_id=${project} AND user_id=${manager}`;
        const kabiroId = crypto.randomUUID();
        await library.save(
          { ...save, libraryId: kabiroId, revisionId: crypto.randomUUID(), scope: "system" },
          admin,
        );
        await expect(
          library.cover({ libraryId: kabiroId, key: first, expectedVersion: 1 }, manager),
        ).rejects.toThrow(/administrator|cannot manage/i);
        await library.cover({ libraryId: kabiroId, key: first, expectedVersion: 1 }, admin);
      }
    } finally {
      await database.client.end();
    }
  }));
