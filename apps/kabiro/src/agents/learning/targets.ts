import { createHash } from "node:crypto";
import { and, eq, inArray, isNotNull, sql as typedSQL } from "drizzle-orm";
import { z } from "zod";
import { type createDatabase, type DatabaseTransaction, drizzleTransaction } from "#db/client";
import { accountAccess, knowledgePage, libraryItem, monitoringHook } from "#db/schema";
import {
  applyLearningEdit,
  type LearningEdit,
  type LearningTarget,
  learningEdit,
} from "#domain/learning";
import { skillContentInput } from "#domain/skills-and-mcp";
import { manageMonitoringIn } from "../../integrations/monitoring/authority";
import { editInputInstructionsIn } from "../../integrations/monitoring/instructions";
import {
  editKnowledgeIn,
  type PreStoredKnowledgeRevisions,
  readKnowledgeRevisions,
} from "../../planning/knowledge/edit";
import { projectAuthorityIn, requireActiveAccountIn } from "../../platform/access/authority";
import { CommandError, type CommandErrorCode } from "../../shared/command-error";
import { createSkillController, decodeSkillContentFromStorage } from "../skills/api";

type Database = ReturnType<typeof createDatabase>;
type Scope = { scope: "personal" | "project" | "system"; label: string };
export type TargetAuthorizationResult =
  | ({ ok: true } & Scope)
  | { ok: false; reason: string; code?: CommandErrorCode };

export const learningTargetKey = (target: Pick<LearningTarget, "kind" | "id" | "revisionId">) =>
  `${target.kind}:${target.id}:${target.revisionId}`;

export const learningEditDigest = (value: LearningEdit) =>
  createHash("sha256")
    .update(JSON.stringify(learningEdit.parse(value)))
    .digest("hex");

type RoleFailure = { reason: string; code: CommandErrorCode } | null;
type BatchTargetLookup = {
  skillsById: Map<
    string,
    { id: string; scope: string; ownerId: string | null; projectId: string | null; label: string }
  >;
  knowledgeById: Map<string, { id: string; title: string }>;
  hooksById: Map<string, { id: string; name: string }>;
};

async function loadBatchTargetsIn(
  db: ReturnType<typeof drizzleTransaction>,
  uniqueTargets: Iterable<LearningTarget>,
  projectId: string,
): Promise<BatchTargetLookup> {
  const list = [...uniqueTargets];
  const idsFor = (kind: LearningTarget["kind"]) => [
    ...new Set(list.filter((t) => t.kind === kind).map((t) => t.id)),
  ];
  const [skillIds, knowledgeIds, inputIds] = [
    idsFor("skill"),
    idsFor("knowledge"),
    idsFor("input"),
  ];
  const [skillRows, knowledgeRows, hookRows] = await Promise.all([
    skillIds.length
      ? db
          .select({
            id: libraryItem.id,
            scope: libraryItem.scope,
            ownerId: libraryItem.ownerId,
            projectId: libraryItem.projectId,
            label: typedSQL<string>`${libraryItem.revisions}->0->'content'->>'name'`,
          })
          .from(libraryItem)
          .where(
            and(
              eq(libraryItem.kind, "skill"),
              inArray(libraryItem.id, skillIds),
              typedSQL`${libraryItem.revisions}->0 IS NOT NULL`,
            ),
          )
      : Promise.resolve([]),
    knowledgeIds.length
      ? db
          .select({ id: knowledgePage.id, title: knowledgePage.title })
          .from(knowledgePage)
          .where(
            and(
              inArray(knowledgePage.id, knowledgeIds),
              eq(knowledgePage.projectId, projectId),
              eq(knowledgePage.state, "active"),
            ),
          )
      : Promise.resolve([]),
    inputIds.length
      ? db
          .select({ id: monitoringHook.id, name: monitoringHook.name })
          .from(monitoringHook)
          .where(and(inArray(monitoringHook.id, inputIds), eq(monitoringHook.projectId, projectId)))
      : Promise.resolve([]),
  ]);
  return {
    skillsById: new Map(skillRows.map((row) => [row.id, row])),
    knowledgeById: new Map(knowledgeRows.map((row) => [row.id, row])),
    hooksById: new Map(hookRows.map((row) => [row.id, row])),
  };
}

function createCachedRoleCheck(check: () => Promise<RoleFailure>) {
  let cached: RoleFailure | undefined;
  return async (): Promise<RoleFailure> => {
    if (cached !== undefined) return cached;
    try {
      cached = await check();
    } catch (cause) {
      if (!(cause instanceof CommandError)) throw cause;
      cached = { reason: cause.message, code: cause.code };
    }
    return cached;
  };
}

type BatchRoleChecks = {
  systemSkill(): Promise<RoleFailure>;
  projectManager(): Promise<RoleFailure>;
  monitoring(): Promise<RoleFailure>;
};

const notFoundResult: TargetAuthorizationResult = {
  ok: false,
  code: "not-found",
  reason: "Improvement target not found",
};

async function evaluateBatchTarget(
  target: LearningTarget,
  lookup: BatchTargetLookup,
  roles: BatchRoleChecks,
  userId: string,
  projectId: string,
): Promise<TargetAuthorizationResult> {
  if (target.kind === "knowledge") {
    const page = lookup.knowledgeById.get(target.id);
    return page ? { ok: true, scope: "project", label: page.title } : notFoundResult;
  }
  if (target.kind === "input") {
    const hook = lookup.hooksById.get(target.id);
    if (!hook) return notFoundResult;
    const failure = await roles.monitoring();
    return failure ? { ok: false, ...failure } : { ok: true, scope: "project", label: hook.name };
  }
  const entry = lookup.skillsById.get(target.id);
  if (
    !entry ||
    (entry.scope === "personal" && entry.ownerId !== userId) ||
    (entry.scope === "project" && entry.projectId !== projectId)
  )
    return notFoundResult;
  const failure =
    entry.scope === "system"
      ? await roles.systemSkill()
      : entry.scope === "project"
        ? await roles.projectManager()
        : null;
  if (failure) return { ok: false, ...failure };
  return {
    ok: true,
    scope: z.enum(["personal", "project", "system"]).parse(entry.scope),
    label: entry.label,
  };
}

export function createLearningTargets(database: Database) {
  const skills = createSkillController(database);

  async function authorizeMany(
    sql: DatabaseTransaction,
    targetList: readonly LearningTarget[],
    userId: string,
    projectId: string,
  ): Promise<Map<string, TargetAuthorizationResult>> {
    const results = new Map<string, TargetAuthorizationResult>();
    if (!targetList.length) return results;

    const unique = new Map<string, LearningTarget>();
    for (const target of targetList) {
      const key = learningTargetKey(target);
      if (!unique.has(key)) unique.set(key, target);
    }

    try {
      await projectAuthorityIn(sql, userId, projectId);
    } catch (cause) {
      if (!(cause instanceof CommandError)) throw cause;
      for (const key of unique.keys())
        results.set(key, { ok: false, code: cause.code, reason: cause.message });
      return results;
    }

    const db = drizzleTransaction(sql);
    const lookup = await loadBatchTargetsIn(db, unique.values(), projectId);
    const roles: BatchRoleChecks = {
      systemSkill: createCachedRoleCheck(async () => {
        await requireActiveAccountIn(sql, userId);
        const [admin] = await db
          .select({ userId: accountAccess.userId })
          .from(accountAccess)
          .where(and(eq(accountAccess.userId, userId), isNotNull(accountAccess.administratorSince)))
          .for("share");
        return admin
          ? null
          : {
              code: "forbidden",
              reason: "Kabiro administrator access is required to change this inherited Skill.",
            };
      }),
      projectManager: createCachedRoleCheck(async () => {
        await projectAuthorityIn(sql, userId, projectId, true);
        return null;
      }),
      monitoring: createCachedRoleCheck(async () => {
        await manageMonitoringIn(sql, userId, projectId);
        return null;
      }),
    };

    for (const [key, target] of unique) {
      results.set(key, await evaluateBatchTarget(target, lookup, roles, userId, projectId));
    }
    return results;
  }

  async function authorize(
    sql: DatabaseTransaction,
    target: LearningTarget,
    userId: string,
    projectId: string,
  ): Promise<Scope> {
    const res = (await authorizeMany(sql, [target], userId, projectId)).get(
      learningTargetKey(target),
    );
    if (!res?.ok)
      throw new CommandError(
        res?.code ?? "not-found",
        res?.reason ?? "Improvement target not found",
      );
    return { scope: res.scope, label: res.label };
  }

  async function current(
    sql: DatabaseTransaction,
    target: LearningTarget,
    userId: string,
    projectId: string,
  ) {
    const db = drizzleTransaction(sql);
    const scope = await authorize(sql, target, userId, projectId);
    if (target.kind === "skill") {
      const view = await skills.getLibraryIn(sql, userId, projectId);
      const rev = view.entries.find((i) => i.id === target.id)?.current;
      if (!rev || rev.id !== target.revisionId || rev.revision !== target.version)
        throw new CommandError(
          "conflict",
          "This Skill has a newer or unavailable revision. No guidance was overwritten.",
        );
      return { scope, text: rev.content[target.field], content: rev.content, title: null };
    }
    if (target.kind === "knowledge") {
      const [page] = await db
        .select({
          body: knowledgePage.currentBody,
          title: knowledgePage.title,
          revisionId: knowledgePage.currentRevisionId,
          version: knowledgePage.version,
        })
        .from(knowledgePage)
        .where(and(eq(knowledgePage.id, target.id), eq(knowledgePage.state, "active")))
        .for("update");
      if (!page || page.revisionId !== target.revisionId || page.version !== target.version)
        throw new CommandError(
          "conflict",
          "This Wiki page changed. No newer writing was overwritten.",
        );
      return { scope, text: page.body, content: null, title: page.title };
    }
    const [hook] = await db
      .select({
        instructions: monitoringHook.instructions,
        revisionId: monitoringHook.policyId,
        version: monitoringHook.version,
      })
      .from(monitoringHook)
      .where(eq(monitoringHook.id, target.id))
      .for("update");
    if (
      !hook?.instructions ||
      hook.revisionId !== target.revisionId ||
      hook.version !== target.version
    )
      throw new CommandError(
        "conflict",
        "This Input policy changed. No newer task was overwritten.",
      );
    return { scope, text: hook.instructions, content: null, title: null };
  }

  async function write(
    sql: DatabaseTransaction,
    input: {
      target: LearningTarget;
      userId: string;
      projectId: string;
      revisionId: string;
      text: string;
      loaded: Awaited<ReturnType<typeof current>>;
      preStoredKnowledgeRevisions?: PreStoredKnowledgeRevisions | undefined;
    },
  ) {
    const { target, loaded } = input;
    if (target.kind === "skill") {
      const content = skillContentInput.parse({ ...loaded.content, [target.field]: input.text });
      if (content[target.field] === loaded.text)
        throw new CommandError("invalid", "The edit does not change saved guidance.");
      await skills.library.saveIn(
        sql,
        {
          libraryId: target.id,
          revisionId: input.revisionId,
          expectedRevision: target.version,
          scope: loaded.scope.scope,
          ...(loaded.scope.scope === "project" ? { projectId: input.projectId } : {}),
          content,
        },
        input.userId,
      );
      return {
        revisionId: input.revisionId,
        version: target.version + 1,
        previousPolicyId: target.revisionId,
        previousInstructions: loaded.text,
      };
    }
    if (target.kind === "knowledge") {
      if (loaded.title === null)
        throw new CommandError("conflict", "The observed Wiki title is no longer available");
      const saved = await editKnowledgeIn(
        sql,
        target.id,
        { expectedVersion: target.version, title: loaded.title, body: input.text },
        input.userId,
        false,
        input.revisionId,
        input.preStoredKnowledgeRevisions,
      );
      if (saved.revisionId !== input.revisionId)
        throw new CommandError("conflict", "The improvement did not create its exact revision.");
      return { revisionId: input.revisionId, version: saved.version };
    }
    return editInputInstructionsIn(database, sql, {
      hookId: target.id,
      policyId: target.revisionId,
      version: target.version,
      instructions: input.text,
      revisionId: input.revisionId,
      userId: input.userId,
    });
  }

  async function originalText(
    db: ReturnType<typeof drizzleTransaction>,
    target: LearningTarget,
    previous: { policyId: string | null; instructions: string | null },
  ) {
    if (target.kind === "skill") {
      if (previous.instructions !== null && previous.policyId === target.revisionId)
        return previous.instructions;
      const [item] = await db
        .select({ revisions: libraryItem.revisions })
        .from(libraryItem)
        .where(and(eq(libraryItem.kind, "skill"), eq(libraryItem.id, target.id)));
      const before = item?.revisions[0]?.id === target.revisionId ? item.revisions[0] : undefined;
      if (!before)
        throw new CommandError("not-found", "The original Skill revision is unavailable");
      return (await decodeSkillContentFromStorage(before.content))[target.field];
    }
    if (target.kind === "knowledge") {
      const [page] = await db
        .select({ revisions: knowledgePage.revisions })
        .from(knowledgePage)
        .where(eq(knowledgePage.id, target.id));
      const before = (await readKnowledgeRevisions(page?.revisions)).find(
        (entry) => entry.id === target.revisionId,
      );
      if (!before) throw new CommandError("not-found", "The original Wiki revision is unavailable");
      return before.body;
    }
    if (!previous.instructions || previous.policyId !== target.revisionId)
      throw new CommandError("not-found", "The original Input task is unavailable");
    return previous.instructions;
  }

  return {
    authorize,
    authorizeMany,
    current,
    async apply(
      sql: DatabaseTransaction,
      input: {
        edit: LearningEdit;
        userId: string;
        projectId: string;
        revisionId: string;
        preStoredKnowledgeRevisions?: PreStoredKnowledgeRevisions | undefined;
      },
    ) {
      const loaded = await current(sql, input.edit.target, input.userId, input.projectId);
      return write(sql, {
        ...input,
        target: input.edit.target,
        loaded,
        text: applyLearningEdit(loaded.text, input.edit),
      });
    },
    async revert(
      sql: DatabaseTransaction,
      input: {
        target: LearningTarget;
        appliedRevisionId: string;
        appliedVersion: number;
        previousPolicyId: string | null;
        previousInstructions: string | null;
        userId: string;
        projectId: string;
        revisionId: string;
        preStoredKnowledgeRevisions?: PreStoredKnowledgeRevisions | undefined;
        preloadedOriginalText?: string | undefined;
      },
    ) {
      const target = {
        ...input.target,
        revisionId: input.appliedRevisionId,
        version: input.appliedVersion,
      };
      const loaded = await current(sql, target, input.userId, input.projectId);
      const text =
        input.preloadedOriginalText ??
        (await originalText(drizzleTransaction(sql), input.target, {
          policyId: input.previousPolicyId,
          instructions: input.previousInstructions,
        }));
      return write(sql, { ...input, target, loaded, text });
    },
  };
}
