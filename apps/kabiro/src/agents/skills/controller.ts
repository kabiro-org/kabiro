import { createHash } from "node:crypto";
import { and, asc, eq, sql as expression, inArray } from "drizzle-orm";
import { z } from "zod";
import { type createDatabase, type DatabaseTransaction, drizzleTransaction } from "#db/client";
import { agentTurn, change, libraryItem } from "#db/schema";
import { agentTurnAuthorityInput } from "#domain/agent-execution";
import {
  type libraryCoverInput,
  librarySkillAssignments,
  type SkillInvocationView,
  type SkillRevision,
  type SkillRole,
  skillChoiceInput,
  type skillLibrarySaveInput,
} from "#domain/skills-and-mcp";
import type { createAccessController } from "../../platform/access/api";
import { projectAuthorityIn } from "../../platform/access/authority";
import { CommandError } from "../../shared/command-error";
import type { repositorySkillImportInput, skillImportInput } from "./commands";
import {
  createSkillLibraryController,
  parseSkillRevisionRow,
  skillRevisionColumns,
} from "./library-controller";

export function createSkillController(database: ReturnType<typeof createDatabase>) {
  const library = createSkillLibraryController(database);
  const parseChoice = (value: unknown, projectID?: string) => {
    const input = skillChoiceInput.parse(value);
    if (projectID && input.projectId !== projectID)
      throw new CommandError("conflict", "Skill choice Project does not match its context");
    return input;
  };
  return {
    library,
    getLibraryIn: library.viewIn,
    async getLibrary(userID: string, projectID?: string) {
      const starters = await library.prepareStarters();
      return database.client.begin((sql) => library.viewIn(sql, userID, projectID, starters));
    },
    chooseLibraryIn: (
      sql: DatabaseTransaction,
      value: unknown,
      userID: string,
      projectID?: string,
    ) => library.chooseIn(sql, parseChoice(value, projectID), userID),
    chooseLibrary: (value: unknown, userID: string, projectID?: string) =>
      library.choose(parseChoice(value, projectID), userID),
    async resolveAssignment(
      role: SkillRole,
      sql: DatabaseTransaction,
      context: { projectID: string; userID: string; personal?: boolean },
    ) {
      const view = await library.viewIn(sql, context.userID, context.projectID);
      try {
        const assignments = librarySkillAssignments(
          view.entries,
          view.choices,
          role,
          context.personal !== false,
        );
        return {
          revisionIds: assignments.map((item) => item.revisionId),
          requiredRevisionIds: assignments
            .filter((item) => item.required)
            .map((item) => item.revisionId),
        };
      } catch (error) {
        throw new CommandError(
          "unavailable",
          error instanceof Error ? error.message : "Skill choices are unavailable",
        );
      }
    },
    async resolve(
      role: SkillRole,
      sql: DatabaseTransaction,
      context: { projectID: string; userID: string },
    ) {
      return (await this.resolveAssignment(role, sql, context)).revisionIds;
    },
    async load(ids: string[], transaction?: DatabaseTransaction): Promise<SkillRevision[]> {
      if (!ids.length) return [];
      const rows = await drizzleTransaction(transaction ?? database.client)
        .select(skillRevisionColumns)
        .from(libraryItem)
        .where(and(eq(libraryItem.kind, "skill"), inArray(skillRevisionColumns.id, ids)));
      const byId = new Map(
        (await Promise.all(rows.map((row) => parseSkillRevisionRow(row)))).map((r) => [r.id, r]),
      );
      return ids.map((id) => {
        const revision = byId.get(id);
        if (!revision)
          throw new CommandError(
            "unavailable",
            "The exact admitted Skill content could not be loaded",
          );
        return revision;
      });
    },
    async invocations(projectID: string, userID: string, role: SkillRole, changeID?: string) {
      return database.client.begin(async (sql) => {
        await projectAuthorityIn(sql, userID, projectID);
        let ids: string[] | undefined;
        if (changeID) {
          if (role !== "build")
            throw new CommandError("conflict", "A Change selects Coding guidance only");
          const db = drizzleTransaction(sql);
          const [row] = await db
            .select({ id: change.id })
            .from(change)
            .where(and(eq(change.id, changeID), eq(change.projectId, projectID)));
          if (!row) throw new CommandError("not-found", "Change not found");
          const [first] = await db
            .select({ authority: agentTurn.authority })
            .from(agentTurn)
            .where(
              and(
                eq(agentTurn.changeId, changeID),
                expression`NOT (${agentTurn.authority} ? 'review')`,
              ),
            )
            .orderBy(asc(agentTurn.createdAt), asc(agentTurn.id))
            .limit(1);
          if (first) ids = agentTurnAuthorityInput.parse(first.authority).skillRevisionIds;
        }
        ids ??= (await this.resolveAssignment(role, sql, { projectID, userID })).revisionIds;
        const revisions = await this.load(ids, sql);
        const counts = new Map<string, number>();
        for (const rev of revisions)
          counts.set(rev.content.key, (counts.get(rev.content.key) ?? 0) + 1);
        return {
          skills: revisions
            .filter((rev) => counts.get(rev.content.key) === 1)
            .map(({ id, content: { key, name, description } }) => ({ id, key, name, description })),
          conflicts: [...counts].filter(([, count]) => count > 1).map(([key]) => key),
        };
      });
    },
  };
}

export const nativeSkillId = (revision: SkillRevision) => `kabiro-${revision.id}`;

export function invokedSkills(prompt: string, revisions: SkillRevision[]) {
  const keys = [...prompt.matchAll(/(?:^|\s)\/([a-z][a-z0-9-]{1,63})(?=\s|$|[.,!?])/g)].map(
    (match) => match[1],
  );
  return [...new Set(keys)].flatMap((key) => {
    const matches = revisions.filter((revision) => revision.content.key === key);
    if (matches.length > 1)
      throw new Error(`/${key} matches multiple enabled skills. Rename one before invoking it.`);
    return matches;
  });
}

export function nativeInputSkills(
  prompt: string,
  revisions: SkillRevision[],
  requiredRevisionIDs: readonly string[],
) {
  const required = revisions.filter(
    (revision) => requiredRevisionIDs.includes(revision.id) && revision.content.manualOnly !== true,
  );
  const selected = new Map(
    [...required, ...invokedSkills(prompt, revisions)].map((revision) => [revision.id, revision]),
  );
  return [...selected.values()].map((revision) => ({ id: nativeSkillId(revision) }));
}

export function nativeSkillManifest(revisions: SkillRevision[]) {
  const files = revisions.flatMap((revision) => {
    const c = revision.content;
    const frontmatter = `---\nname: ${JSON.stringify(c.name)}\ndescription: ${JSON.stringify(c.description)}\ndisable-model-invocation: ${c.manualOnly ? "true" : "false"}\n---\n${c.instructions}\n`;
    return [
      { path: "SKILL.md", body: frontmatter, encoding: "utf8" as const },
      ...c.references.map((file) => ({ ...file, encoding: "utf8" as const })),
      ...(c.files ?? []),
    ].map((file) => {
      const bytes = Buffer.from(file.body, file.encoding === "base64" ? "base64" : "utf8");
      return {
        path: `${nativeSkillId(revision)}/${file.path}`,
        body: bytes.toString("base64"),
        digest: createHash("sha256").update(bytes).digest("hex"),
        executable: "executable" in file && file.executable === true,
      };
    });
  });
  const encoded = JSON.stringify(files);
  if (Buffer.byteLength(encoded) > 7_000_000)
    throw new Error("Enabled skill packages exceed the runtime installation limit");
  return { digest: createHash("sha256").update(encoded).digest("hex"), files };
}

export const skillAdvertisement = (revisions: SkillRevision[]) =>
  revisions
    .map(
      (r) =>
        `/${r.content.key} (${nativeSkillId(r)}): ${r.content.description}${r.content.manualOnly ? " Load only on explicit human invocation." : ""}`,
    )
    .join("\n");

export function observedNativeSkillIds(
  messages: readonly unknown[],
  promptId: string,
  admitted: readonly string[],
) {
  const header = z.object({ id: z.string(), type: z.string() }).loose();
  const parsed = messages.map((m) => header.parse(m));
  const boundary = parsed.findIndex((m) => m.id === promptId && m.type === "user");
  if (boundary < 0) return [];
  const loaded = new Set<string>();
  const resolvedSkill = z.object({ id: z.string(), text: z.string().trim().min(1) });
  const skillEvent = z.object({ type: z.literal("skill"), skill: z.string() });
  const assistantMsg = z.object({ type: z.literal("assistant"), content: z.array(z.unknown()) });
  const skillTool = z.object({
    type: z.literal("tool"),
    name: z.literal("skill"),
    state: z.object({ status: z.literal("completed"), input: z.object({ id: z.string() }) }),
  });

  const input = z.object({ skills: z.array(z.unknown()).nullish() }).parse(parsed[boundary]);
  for (const value of input.skills ?? []) {
    const resolved = resolvedSkill.safeParse(value);
    if (resolved.success) loaded.add(resolved.data.id);
  }
  for (const message of parsed.slice(0, boundary)) {
    const skill = skillEvent.safeParse(message);
    if (skill.success) loaded.add(skill.data.skill);
    const assistant = assistantMsg.safeParse(message);
    if (assistant.success) {
      for (const part of assistant.data.content) {
        const tool = skillTool.safeParse(part);
        if (tool.success) loaded.add(tool.data.state.input.id);
      }
    }
  }
  return admitted.filter((id) => loaded.has(`kabiro-${id}`));
}

export function createSkillService(
  skills: ReturnType<typeof createSkillController>,
  access: Pick<ReturnType<typeof createAccessController>, "requireProject">,
) {
  async function preview(userID: string, input: unknown, repository: boolean) {
    try {
      return await skills.library.preview(input, userID, repository);
    } catch (cause) {
      if (cause instanceof CommandError) throw cause;
      throw new CommandError(
        "invalid",
        cause instanceof Error ? cause.message : "Could not preview this package",
      );
    }
  }
  return {
    library: (userID: string, projectID?: string) => skills.getLibrary(userID, projectID),
    async invocations(
      userID: string,
      projectID: string,
      role: SkillRole,
      changeID?: string,
    ): Promise<SkillInvocationView> {
      await access.requireProject(userID, projectID);
      return skills.invocations(projectID, userID, role, changeID);
    },
    previewImport: (userID: string, input: z.output<typeof skillImportInput>) =>
      preview(userID, input, false),
    previewRepository: (userID: string, input: z.output<typeof repositorySkillImportInput>) =>
      preview(userID, input, true),
    save: (userID: string, input: z.output<typeof skillLibrarySaveInput>) =>
      skills.library.save(input, userID),
    cover: (userID: string, input: z.output<typeof libraryCoverInput>) =>
      skills.library.cover(input, userID),
    choose: (userID: string, input: z.output<typeof skillChoiceInput>) =>
      skills.chooseLibrary(input, userID, input.projectId),
    sourceUpdate: (userID: string, id: string, projectID?: string) =>
      skills.library.checkSource(id, userID, projectID),
  };
}
