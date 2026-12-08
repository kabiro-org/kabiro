import { expect, test } from "bun:test";
import type { SkillContent } from "#domain/conversation/skills";
import { createAgentTurnStore } from "../../apps/kabiro/src/agents/agent/turn-store";
import { ensureConversationIn } from "../../apps/kabiro/src/agents/conversations/store";
import { createSkillController } from "../../apps/kabiro/src/agents/skills/controller";
import { kabiroProcess } from "../fixtures/kabiro-process";
import { fixtureValue } from "../fixtures/value";

const uid = () => crypto.randomUUID();

test("product authors keep a private cross-Project library; managers share exact copies and choices inherit", async () => {
  const fixture = await kabiroProcess();
  const database = fixture.connect();
  const admin = "01994a7d-0000-7000-8000-000000000001";
  const author = uid(),
    collaborator = uid(),
    project = uid(),
    secondProject = uid();
  try {
    await fixture.start();
    for (const [id, name] of [
      [author, "Product author"],
      [collaborator, "Product collaborator"],
    ] as const)
      await database.client`INSERT INTO auth."user"(id,name,email,email_verified) VALUES (${id},${name},${`${id}@kabiro.local`},true)`;
    for (const id of [project, secondProject]) {
      await database.client`INSERT INTO kabiro.project(id,slug,name,repository_url,default_branch,actor_template_path,created_by)
        VALUES (${id},${`skills-${id}`},'Skill library proof','https://example.invalid/owned.git','main','.kabiro/actor-template.json',${admin})`;
      for (const user of [author, collaborator])
        await database.client`INSERT INTO kabiro.project_membership(project_id,user_id,role,manage_project,updated_by)
          VALUES (${id},${user},'product-contributor',${user === collaborator},${admin})`;
    }
    const skills = createSkillController(database);
    const resolvePlan = (projectID: string) =>
      database.client.begin((sql) =>
        skills.resolve("planning", sql, { projectID, userID: author }),
      );
    const choosePlan = (
      actor: string,
      opts: {
        libraryId: string;
        revisionId: string;
        scope: "personal" | "project";
        state: "enable" | "disable" | "inherit" | "required";
        expectedVersion: number;
      },
    ) => skills.chooseLibrary({ ...opts, projectId: project, role: "planning" }, actor, project);

    expect((await skills.getLibrary(author, project)).entries).toHaveLength(7);
    expect(await resolvePlan(project)).toHaveLength(2);
    const libraryId = uid(),
      revisionId = uid();
    const content: SkillContent = {
      key: "corporate-design",
      name: "Corporate design",
      description: "Use for our interfaces",
      instructions: "Use our blue and generous spacing.",
      roles: ["planning", "build"],
      references: [],
    };
    const save = { libraryId, revisionId, expectedRevision: 0, scope: "personal", content };
    await skills.library.save(save, author);
    await skills.library.save(save, author);
    expect(
      (await skills.getLibrary(author, secondProject)).entries.some((e) => e.id === libraryId),
    ).toBe(true);
    expect(
      (await skills.getLibrary(collaborator, project)).entries.some((e) => e.id === libraryId),
    ).toBe(false);
    await expect(skills.library.inspect(revisionId, collaborator, project)).rejects.toThrow(
      "not found",
    );
    await expect(skills.library.save({ ...save, revisionId: uid() }, collaborator)).rejects.toThrow(
      "not found",
    );
    await expect(
      skills.library.save(
        { ...save, libraryId: uid(), revisionId: uid(), scope: "project", projectId: project },
        author,
      ),
    ).rejects.toThrow("manager");

    await choosePlan(author, {
      libraryId,
      scope: "personal",
      state: "enable",
      revisionId,
      expectedVersion: 0,
    });
    expect(await resolvePlan(project)).toContain(revisionId);
    expect(await resolvePlan(secondProject)).not.toContain(revisionId);

    const turns = createAgentTurnStore(database);
    const admitPlan = async (ticketId: string | null, text: string) => {
      const conv = await database.client.begin((sql) =>
        ensureConversationIn(sql, project, ticketId ?? undefined, author),
      );
      await database.client.begin((sql) =>
        turns.admitIn(
          sql,
          {
            kind: "project-message",
            commandId: uid(),
            projectId: project,
            createdBy: author,
            ticketId,
            conversationId: conv.id,
            text,
          },
          {
            mode: "plan",
            modelId: "controlled",
            conversationVersion: conv.version,
            skillRevisionIds: [revisionId],
          },
          async () => {},
        ),
      );
    };
    await admitPlan(null, "Use our corporate guidance.");
    await expect(skills.library.inspect(revisionId, collaborator, project)).rejects.toThrow(
      "not found",
    );
    expect((await skills.getLibrary(collaborator, project)).sharedVersions).toEqual([]);

    const ticketId = uid();
    await database.client`INSERT INTO kabiro.ticket(id,project_id,title,description,created_by)
      VALUES (${ticketId},${project},'Shared Skill proof','Inspect exact shared guidance.',${author})`;
    await admitPlan(ticketId, "Use the exact guidance for this shared Ticket.");
    expect(
      (await skills.library.inspect(revisionId, collaborator, project)).content.instructions,
    ).toBe(content.instructions);
    expect(
      (await skills.getLibrary(collaborator, project)).sharedVersions.map((i) => i.id),
    ).toEqual([revisionId]);

    const sharedLibraryId = uid(),
      sharedRevisionId = uid();
    await skills.library.save(
      {
        libraryId: sharedLibraryId,
        revisionId: sharedRevisionId,
        expectedRevision: 0,
        scope: "project",
        projectId: project,
        content,
      },
      collaborator,
    );
    const sharedEntry = fixtureValue(
      (await skills.getLibrary(collaborator, project)).entries.find(
        (e) => e.id === sharedLibraryId,
      ),
      "shared entry",
    );
    const sharedRevision = fixtureValue(sharedEntry.revisions[0], "shared revision");
    const nextRevision = uid();
    await skills.library.save(
      {
        ...save,
        revisionId: nextRevision,
        expectedRevision: 1,
        content: { ...content, instructions: "Use red instead." },
      },
      author,
    );
    expect(
      (await skills.library.inspect(sharedRevision.id, collaborator, project)).content.instructions,
    ).toBe(content.instructions);
    expect(
      (await skills.getLibrary(collaborator, project)).entries.some((e) => e.id === libraryId),
    ).toBe(false);
    await expect(skills.library.inspect(nextRevision, collaborator, project)).rejects.toThrow(
      "not found",
    );

    await choosePlan(collaborator, {
      libraryId: sharedLibraryId,
      scope: "project",
      state: "required",
      revisionId: sharedRevision.id,
      expectedVersion: 0,
    });
    await expect(
      choosePlan(author, {
        libraryId: sharedLibraryId,
        scope: "personal",
        state: "disable",
        revisionId: sharedRevision.id,
        expectedVersion: 0,
      }),
    ).rejects.toThrow("required");
    await choosePlan(author, {
      libraryId,
      scope: "personal",
      state: "inherit",
      revisionId,
      expectedVersion: 1,
    });
    const effective = await resolvePlan(project);
    expect(effective).toContain(sharedRevision.id);
    expect(effective).not.toContain(revisionId);
    expect(effective).not.toContain(nextRevision);
    await expect(
      choosePlan(author, {
        libraryId,
        scope: "personal",
        state: "enable",
        revisionId: nextRevision,
        expectedVersion: 1,
      }),
    ).rejects.toThrow("elsewhere");
    expect(
      (await skills.getLibrary(collaborator, project)).entries.some((e) =>
        e.revisions.some((r) => r.id === nextRevision),
      ),
    ).toBe(false);
  } finally {
    await database.client.end();
    await fixture.dispose();
  }
}, 120000);
