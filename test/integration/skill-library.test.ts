import { expect, test } from "bun:test";
import type { SkillContent } from "#conversation-domain/skills";
import { createAgentTurnStore } from "../../apps/kabiro/src/agent/turn-store";
import { createProjectAgentController } from "../../apps/kabiro/src/project-agent/controller";
import { createSkillController } from "../../apps/kabiro/src/skills/controller";
import { factoryProcess } from "../fixtures/factory-process";
import { fixtureValue } from "../fixtures/value";

test("product authors keep a private cross-Project library; managers share exact copies and choices inherit", async () => {
  const fixture = await factoryProcess();
  const database = fixture.connect();
  const admin = "01994a7d-0000-7000-8000-000000000001";
  const author = crypto.randomUUID(),
    collaborator = crypto.randomUUID(),
    project = crypto.randomUUID(),
    secondProject = crypto.randomUUID();
  try {
    await fixture.start();
    for (const [id, name] of [
      [author, "Product author"],
      [collaborator, "Product collaborator"],
    ] as const)
      await database.client`INSERT INTO auth."user"(id,name,email,email_verified) VALUES (${id},${name},${`${id}@kabiro.local`},true)`;
    for (const id of [project, secondProject]) {
      await database.client`INSERT INTO kabiro.project(id,slug,name,repository_url,default_branch,actor_template_path,created_by) VALUES (${id},${`skills-${id}`},'Skill library proof','https://example.invalid/owned.git','main','.kabiro/actor-template.json',${admin})`;
      for (const idUser of [author, collaborator])
        await database.client`INSERT INTO kabiro.project_membership(project_id,user_id,role,manage_project,updated_by) VALUES (${id},${idUser},'product-contributor',${idUser === collaborator},${admin})`;
    }
    const skills = createSkillController(database);
    const initial = await skills.getLibrary(author, project);
    expect(initial.entries).toHaveLength(7);
    const enabled = await database.client.begin((sql) =>
      skills.resolve("planning", sql, { projectID: project, userID: author }),
    );
    expect(enabled).toHaveLength(2);
    const libraryId = crypto.randomUUID(),
      revisionId = crypto.randomUUID();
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
      (await skills.getLibrary(author, secondProject)).entries.some(
        (entry) => entry.id === libraryId,
      ),
    ).toBe(true);
    expect(
      (await skills.getLibrary(collaborator, project)).entries.some(
        (entry) => entry.id === libraryId,
      ),
    ).toBe(false);
    await expect(skills.library.inspect(revisionId, collaborator, project)).rejects.toThrow(
      "not found",
    );
    await expect(
      skills.library.save({ ...save, revisionId: crypto.randomUUID() }, collaborator),
    ).rejects.toThrow("not found");
    await expect(
      skills.library.save(
        {
          ...save,
          libraryId: crypto.randomUUID(),
          revisionId: crypto.randomUUID(),
          scope: "project",
          projectId: project,
        },
        author,
      ),
    ).rejects.toThrow("manager");
    await skills.chooseLibrary(
      {
        libraryId,
        scope: "personal",
        projectId: project,
        role: "planning",
        state: "enable",
        revisionId,
        expectedVersion: 0,
      },
      author,
      project,
    );
    expect(
      await database.client.begin((sql) =>
        skills.resolve("planning", sql, { projectID: project, userID: author }),
      ),
    ).toContain(revisionId);
    expect(
      await database.client.begin((sql) =>
        skills.resolve("planning", sql, { projectID: secondProject, userID: author }),
      ),
    ).not.toContain(revisionId);
    const conversation = await createProjectAgentController(database).setMode(
      project,
      undefined,
      "plan",
      author,
    );
    if (!conversation) throw new Error("Owned conversation missing");
    const turns = createAgentTurnStore(database);
    await database.client.begin((sql) =>
      turns.admitIn(
        sql,
        {
          kind: "project-message",
          commandId: crypto.randomUUID(),
          projectId: project,
          createdBy: author,
          ticketId: null,
          conversationId: conversation.id,
          text: "Use our corporate guidance.",
        },
        {
          mode: "plan",
          modelId: "controlled",
          conversationVersion: conversation.version,
          skillRevisionIds: [revisionId],
        },
        async () => {},
      ),
    );
    await expect(skills.library.inspect(revisionId, collaborator, project)).rejects.toThrow(
      "not found",
    );
    expect((await skills.getLibrary(collaborator, project)).sharedVersions).toEqual([]);
    // Private Project research never shares its owner's guidance. Only admission
    // to real, shared Ticket work makes the exact frozen revision inspectable.
    const ticketId = crypto.randomUUID();
    await database.client`INSERT INTO kabiro.ticket(id,project_id,title,description,created_by)
      VALUES (${ticketId},${project},'Shared Skill proof','Inspect exact shared guidance.',${author})`;
    const sharedConversation = await createProjectAgentController(database).setMode(
      project,
      ticketId,
      "plan",
      author,
    );
    if (!sharedConversation) throw new Error("Owned shared conversation missing");
    await database.client.begin((sql) =>
      turns.admitIn(
        sql,
        {
          kind: "project-message",
          commandId: crypto.randomUUID(),
          projectId: project,
          createdBy: author,
          ticketId,
          conversationId: sharedConversation.id,
          text: "Use the exact guidance for this shared Ticket.",
        },
        {
          mode: "plan",
          modelId: "controlled",
          conversationVersion: sharedConversation.version,
          skillRevisionIds: [revisionId],
        },
        async () => {},
      ),
    );
    expect(
      (await skills.library.inspect(revisionId, collaborator, project)).content.instructions,
    ).toBe(content.instructions);
    expect(
      (await skills.getLibrary(collaborator, project)).sharedVersions.map((item) => item.id),
    ).toEqual([revisionId]);
    const proposal = crypto.randomUUID();
    await skills.library.propose(proposal, revisionId, "project", project, author);
    expect((await skills.library.inspect(revisionId, collaborator, project)).content).toEqual(
      content,
    );
    const shared = await skills.library.accept(proposal, collaborator);
    expect(await skills.library.accept(proposal, collaborator)).toEqual(shared);
    const sharedEntry = fixtureValue(
      (await skills.getLibrary(collaborator, project)).entries.find(
        (entry) => entry.id === shared.libraryId,
      ),
      "(await skills.getLibrary(collaborator, project)).entries.find( (entry) => entry.id === shared.libraryId, )",
    );
    const sharedRevision = fixtureValue(sharedEntry.revisions[0], "sharedEntry.revisions[0]");
    const nextRevision = crypto.randomUUID();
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
      (await skills.getLibrary(collaborator, project)).entries.some(
        (entry) => entry.id === libraryId,
      ),
    ).toBe(false);
    await expect(skills.library.inspect(nextRevision, collaborator, project)).rejects.toThrow(
      "not found",
    );
    await skills.chooseLibrary(
      {
        libraryId: shared.libraryId,
        scope: "project",
        projectId: project,
        role: "planning",
        state: "required",
        revisionId: sharedRevision.id,
        expectedVersion: 0,
      },
      collaborator,
      project,
    );
    await expect(
      skills.chooseLibrary(
        {
          libraryId: shared.libraryId,
          scope: "personal",
          projectId: project,
          role: "planning",
          state: "disable",
          revisionId: sharedRevision.id,
          expectedVersion: 0,
        },
        author,
        project,
      ),
    ).rejects.toThrow("required");
    await skills.chooseLibrary(
      {
        libraryId,
        scope: "personal",
        projectId: project,
        role: "planning",
        state: "inherit",
        revisionId,
        expectedVersion: 1,
      },
      author,
      project,
    );
    const effective = await database.client.begin((sql) =>
      skills.resolve("planning", sql, { projectID: project, userID: author }),
    );
    expect(effective).toContain(sharedRevision.id);
    expect(effective).not.toContain(revisionId);
    expect(effective).not.toContain(nextRevision);
    await expect(
      skills.chooseLibrary(
        {
          libraryId,
          scope: "personal",
          projectId: project,
          role: "planning",
          state: "enable",
          revisionId: nextRevision,
          expectedVersion: 1,
        },
        author,
        project,
      ),
    ).rejects.toThrow("elsewhere");
    const inspected = await skills.getLibrary(collaborator, project);
    expect(
      inspected.entries.some((entry) =>
        entry.revisions.some((revision) => revision.id === nextRevision),
      ),
    ).toBe(false);
  } finally {
    await database.client.end();
    await fixture.dispose();
  }
}, 120000);
