import { createHash } from "node:crypto";
import { and, asc, eq, sql as expression, inArray } from "drizzle-orm";
import { z } from "zod";
import { type createDatabase, type DatabaseTransaction, drizzleTransaction } from "#db/client";
import { agentTurn, change, libraryItem } from "#db/schema";
import { agentTurnAuthorityInput } from "#domain/agent-execution";
import {
  type libraryCoverInput,
  librarySkillAssignments,
  type SkillRevision,
  type SkillRole,
  skillChoiceInput,
  skillInvocationViewInput,
  type skillLibrarySaveInput,
  skillLibraryView,
} from "#domain/skills-and-mcp";
import type { createAccessController } from "../../platform/access/api";
import { projectAuthorityIn, requireSystemManagerIn } from "../../platform/access/authority";
import { CommandError } from "../../shared/command-error";
import type { repositorySkillImportInput, skillImportInput } from "./commands";
import {
  createSkillLibraryController,
  hashSkillContent,
  parseSkillRevisionRow,
  skillRevisionColumns,
} from "./library-controller";

export function createSkillController(database: ReturnType<typeof createDatabase>) {
  const library = createSkillLibraryController(database);
  function choice(value: unknown, projectID?: string) {
    const input = skillChoiceInput.parse(value);
    if (projectID && input.projectId !== projectID)
      throw new CommandError("conflict", "Skill choice Project does not match its context");
    return input;
  }
  return {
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
        for (const revision of revisions)
          counts.set(revision.content.key, (counts.get(revision.content.key) ?? 0) + 1);
        return {
          skills: revisions
            .filter((revision) => counts.get(revision.content.key) === 1)
            .map(({ id, content }) => ({
              id,
              key: content.key,
              name: content.name,
              description: content.description,
            })),
          conflicts: [...counts].filter(([, count]) => count > 1).map(([key]) => key),
        };
      });
    },
    library,
    async getLibraryIn(sql: DatabaseTransaction, userID: string, projectID?: string) {
      return library.viewIn(sql, userID, projectID);
    },
    async getLibrary(userID: string, projectID?: string) {
      const starters = await library.prepareStarters();
      return database.client.begin((sql) => library.viewIn(sql, userID, projectID, starters));
    },
    async chooseLibraryIn(
      sql: DatabaseTransaction,
      value: unknown,
      userID: string,
      projectID?: string,
    ) {
      return library.chooseIn(sql, choice(value, projectID), userID);
    },
    async chooseLibrary(value: unknown, userID: string, projectID?: string) {
      return library.choose(choice(value, projectID), userID);
    },
    async setPublication(revisionID: string, published: boolean, userID: string) {
      return database.client.begin(async (sql) => {
        await requireSystemManagerIn(sql, userID);
        const db = drizzleTransaction(sql);
        const [item] = await db
          .select({ id: libraryItem.id, revisions: libraryItem.revisions })
          .from(libraryItem)
          .where(
            and(
              eq(libraryItem.kind, "skill"),
              expression`${libraryItem.revisions} @> ${JSON.stringify([{ id: revisionID }])}::jsonb`,
            ),
          )
          .for("update");
        if (!item) throw new CommandError("not-found", "Skill revision not found");
        const now = new Date().toISOString();
        let found = false;
        const nextRevisions = (item.revisions ?? []).map((rev) => {
          if (rev.id !== revisionID) return rev;
          found = true;
          return {
            ...rev,
            published,
            publishedUpdatedBy: userID,
            publishedUpdatedAt: now,
          };
        });
        if (!found) throw new CommandError("not-found", "Skill revision not found");
        await db
          .update(libraryItem)
          .set({ revisions: nextRevisions })
          .where(eq(libraryItem.id, item.id));
        return { revisionId: revisionID, published };
      });
    },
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
        .innerJoin(
          expression`LATERAL jsonb_array_elements(${libraryItem.revisions}) rev(value)`,
          expression`true`,
        )
        .where(
          and(eq(libraryItem.kind, "skill"), inArray(expression<string>`rev.value->>'id'`, ids)),
        );
      const revisions = await Promise.all(rows.map((row) => parseSkillRevisionRow(row)));
      return ids.map((id) => {
        const revision = revisions.find((revision) => revision.id === id);
        if (!revision || hashSkillContent(revision.content) !== revision.digest)
          throw new CommandError(
            "unavailable",
            "The exact admitted Skill content could not be loaded",
          );
        // Retraction affects fresh admission, not the content frozen for an admitted turn.
        return revision;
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
    const content = revision.content;
    const frontmatter = `---\nname: ${JSON.stringify(content.name)}\ndescription: ${JSON.stringify(content.description)}\ndisable-model-invocation: ${content.manualOnly ? "true" : "false"}\n---\n${content.instructions}\n`;
    const packageFiles = [
      { path: "SKILL.md", body: frontmatter, encoding: "utf8" as const },
      ...content.references.map((file) => ({ ...file, encoding: "utf8" as const })),
      ...(content.files ?? []),
    ];
    return packageFiles.map((file) => {
      const bytes = Buffer.from(file.body, file.encoding === "base64" ? "base64" : "utf8");
      return {
        path: `${nativeSkillId(revision)}/${file.path}`,
        body: bytes.toString("base64"),
        digest: createHash("sha256").update(bytes).digest("hex"),
        executable: "executable" in file && file.executable === true,
      };
    });
  });
  if (Buffer.byteLength(JSON.stringify(files)) > 7_000_000)
    throw new Error("Enabled skill packages exceed the runtime installation limit");
  return { digest: createHash("sha256").update(JSON.stringify(files)).digest("hex"), files };
}

export function skillAdvertisement(revisions: SkillRevision[]) {
  return revisions
    .map(
      (revision) =>
        `/${revision.content.key} (${nativeSkillId(revision)}): ${revision.content.description}${revision.content.manualOnly ? " Load only on explicit human invocation." : ""}`,
    )
    .join("\n");
}

export function observedNativeSkillIds(
  messages: readonly unknown[],
  promptId: string,
  admitted: readonly string[],
) {
  const header = z.object({ id: z.string(), type: z.string() }).loose();
  const parsed = messages.map((message) => header.parse(message));
  const boundary = parsed.findIndex(
    (message) => message.id === promptId && message.type === "user",
  );
  if (boundary < 0) return [];
  const loaded = new Set<string>();
  const input = z.object({ skills: z.array(z.unknown()).nullish() }).parse(parsed[boundary]);
  // Native input attachments contain the resolved package text once admitted.
  // The mere presence of an eligible ID is not evidence that it was loaded.
  for (const value of input.skills ?? []) {
    const resolved = z.object({ id: z.string(), text: z.string().trim().min(1) }).safeParse(value);
    if (resolved.success) loaded.add(resolved.data.id);
  }
  for (const message of parsed.slice(0, boundary)) {
    const skill = z.object({ type: z.literal("skill"), skill: z.string() }).safeParse(message);
    if (skill.success) loaded.add(skill.data.skill);
    const assistant = z
      .object({ type: z.literal("assistant"), content: z.array(z.unknown()) })
      .safeParse(message);
    if (assistant.success)
      for (const part of assistant.data.content) {
        const tool = z
          .object({
            type: z.literal("tool"),
            name: z.literal("skill"),
            state: z.object({
              status: z.literal("completed"),
              input: z.object({ id: z.string() }),
            }),
          })
          .safeParse(part);
        if (tool.success) loaded.add(tool.data.state.input.id);
      }
  }
  return admitted.filter((id) => loaded.has(`kabiro-${id}`));
}

export function createSkillService(
  skills: ReturnType<typeof createSkillController>,
  access: Pick<
    ReturnType<typeof createAccessController>,
    "requireProject" | "requireSystemManager"
  >,
) {
  async function project(userID: string, projectID?: string) {
    if (projectID) await access.requireProject(userID, projectID);
  }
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
    async library(userID: string, projectID?: string) {
      return skillLibraryView.parse(await skills.getLibrary(userID, projectID));
    },
    async invocations(userID: string, projectID: string, role: SkillRole, changeID?: string) {
      await project(userID, projectID);
      return skillInvocationViewInput.parse(
        await skills.invocations(projectID, userID, role, changeID),
      );
    },
    previewImport(userID: string, input: z.output<typeof skillImportInput>) {
      return preview(userID, input, false);
    },
    previewRepository(userID: string, input: z.output<typeof repositorySkillImportInput>) {
      return preview(userID, input, true);
    },
    save(userID: string, input: z.output<typeof skillLibrarySaveInput>) {
      return skills.library.save(input, userID);
    },
    cover(userID: string, input: z.output<typeof libraryCoverInput>) {
      return skills.library.cover(input, userID);
    },
    choose(userID: string, input: z.output<typeof skillChoiceInput>) {
      return skills.chooseLibrary(input, userID, input.projectId);
    },
    revision(userID: string, id: string, projectID?: string) {
      return skills.library.inspect(id, userID, projectID);
    },
    sourceUpdate(userID: string, id: string, projectID?: string) {
      return skills.library.checkSource(id, userID, projectID);
    },
    async setPublication(userID: string, id: string, published: boolean) {
      await access.requireSystemManager(userID);
      return skills.setPublication(id, published, userID);
    },
  };
}
