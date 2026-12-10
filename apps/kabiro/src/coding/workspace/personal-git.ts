import { and, desc, eq, inArray, isNull, sql as query, type SQL } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { z } from "zod";
import { type createDatabase, drizzleTransaction, withAdvisoryLock } from "#db/client";
import {
  authUser,
  change,
  developmentWorkspace,
  operation,
  project,
  runtimeAttempt,
} from "#db/schema";
import { substrateKabiroURL } from "#domain/runtime";
import { personalGitStatus } from "#domain/workspace";
import { projectDevelopmentAuthorityIn } from "../../platform/access/authority";
import { workspaceWriteAuthorityIn } from "../../platform/access/change-writer";
import { workspaceAuthorityIn } from "../../platform/access/workspace";
import { CommandError } from "../../shared/command-error";
import {
  type RuntimeHub,
  RuntimeParentOperationError,
  runtimeSourceCapability,
} from "../runtime/api";

export { personalGitStatus };

const sha = z.string().regex(/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/);

const workspaceGitStatus = personalGitStatus.extend({
  defaultBranch: z.string().optional(),
  baseSha: sha.optional(),
  workspaceKind: z.enum(["personal", "ticket"]).optional(),
});

const mutation = z.strictObject({
  commandID: z.uuid(),
  expectedHead: sha.optional(),
  message: z.string().max(240).default(""),
  path: z.string().max(4096).optional(),
  targetBranch: z.string().max(255).optional(),
  allowDefaultBranch: z.boolean().optional(),
  stashIndex: z.string().max(64).optional(),
});

type Database = ReturnType<typeof createDatabase>;
type Source = {
  projectID: string;
  kind: "personal" | "ticket";
  branch: string;
  baseSha: string | null;
  attemptID: string;
  authorName: string;
  authorEmail: string;
  binding: unknown;
};

const PERSONAL_GIT_KIND = "workspace.personal_git";
const PERSONAL_ONLY_ACTIONS = new Set(["fetch", "pull", "push", "branch-create", "branch-switch"]);
const ALL_MUTATION_ACTIONS = new Set([
  "stage",
  "unstage",
  "discard",
  "commit",
  "fetch",
  "pull",
  "push",
  "branch-create",
  "branch-switch",
  "stash-push",
  "stash-pop",
]);

function personalGitCapability(commandID: string) {
  return runtimeSourceCapability(`personal-git:${commandID}`);
}

export async function personalGitRepository(database: Database, commandID: string) {
  const [record] = await database.db
    .select({
      repository: project.repositoryUrl,
      projectID: developmentWorkspace.projectId,
      userID: operation.createdBy,
      workspaceID: operation.scopeId,
      action: query<string>`${operation.payload}->>'action'`,
    })
    .from(operation)
    .innerJoin(developmentWorkspace, query`${developmentWorkspace.id}::text = ${operation.scopeId}`)
    .innerJoin(project, eq(project.id, developmentWorkspace.projectId))
    .innerJoin(
      runtimeAttempt,
      query`${runtimeAttempt.id}::text = ${operation.payload}->>'runtimeAttemptId'`,
    )
    .where(
      and(
        eq(operation.id, commandID),
        eq(operation.kind, PERSONAL_GIT_KIND),
        eq(operation.state, "attempted"),
        query`${operation.payload}->>'action' IN ('fetch', 'pull', 'push')`,
        eq(developmentWorkspace.kind, "personal"),
        eq(runtimeAttempt.workspaceId, developmentWorkspace.id),
        eq(runtimeAttempt.state, "ready"),
        isNull(runtimeAttempt.stopIntendedAt),
      ),
    );
  if (!record?.userID) return null;
  const userID = record.userID;
  await database.client.begin((sql) => workspaceAuthorityIn(sql, record.workspaceID, userID, true));
  return {
    repository: record.repository,
    allowPush: record.action === "push",
  };
}

export function createPersonalGit(
  database: Database,
  hub: Pick<RuntimeHub, "connected" | "parentOperation">,
) {
  async function source(workspaceID: string, userID: string, write = false): Promise<Source> {
    await database.client.begin((sql) => workspaceAuthorityIn(sql, workspaceID, userID, write));
    const [row] = await database.db
      .select({
        projectID: developmentWorkspace.projectId,
        kind: developmentWorkspace.kind,
        branch: project.defaultBranch,
        baseSha: change.baseSha,
        attemptID: runtimeAttempt.id,
        authorName: authUser.name,
        authorEmail: authUser.email,
        binding: query<unknown>`NULLIF(${runtimeAttempt.meta}->'bindingIntent', 'null'::jsonb)`,
      })
      .from(developmentWorkspace)
      .innerJoin(project, eq(project.id, developmentWorkspace.projectId))
      .innerJoin(authUser, eq(authUser.id, userID))
      .leftJoin(change, eq(change.id, developmentWorkspace.changeId))
      .innerJoin(
        runtimeAttempt,
        and(
          eq(runtimeAttempt.workspaceId, developmentWorkspace.id),
          eq(runtimeAttempt.state, "ready"),
          isNull(runtimeAttempt.stopIntendedAt),
        ),
      )
      .where(
        and(
          eq(developmentWorkspace.id, workspaceID),
          inArray(developmentWorkspace.kind, ["personal", "ticket"]),
        ),
      )
      .orderBy(desc(runtimeAttempt.generation))
      .limit(1);
    if (!row || (row.kind !== "personal" && row.kind !== "ticket"))
      throw new CommandError("conflict", "Open your Workspace before using Git");
    await database.client.begin((sql) => projectDevelopmentAuthorityIn(sql, userID, row.projectID));
    if (!hub.connected(row.attemptID))
      throw new CommandError("unavailable", "Workspace compute is reconnecting");
    return {
      ...row,
      kind: row.kind,
      baseSha: row.baseSha ?? null,
    };
  }

  async function invoke(
    saved: Source,
    id: string,
    input: Readonly<Record<string, unknown>>,
    workspaceID: string,
    userID: string,
  ) {
    const action = typeof input["action"] === "string" ? input["action"] : "";
    const isRead = action === "status" || action === "diff" || action === "show";
    return hub.parentOperation(
      saved.attemptID,
      {
        operationId: id,
        action: "workspace-git",
        data: JSON.stringify({
          ...input,
          branch: saved.branch,
          ...(saved.baseSha ? { baseSha: saved.baseSha } : {}),
        }),
      },
      (send) =>
        database.client.begin(async (sql) => {
          await projectDevelopmentAuthorityIn(sql, userID, saved.projectID);
          if (isRead) await workspaceAuthorityIn(sql, workspaceID, userID);
          else await workspaceWriteAuthorityIn(sql, workspaceID, userID);
          const attempt = alias(runtimeAttempt, "attempt");
          const workspace = alias(developmentWorkspace, "workspace");
          const [current] = await drizzleTransaction(sql)
            .select({ id: attempt.id })
            .from(attempt)
            .innerJoin(workspace, eq(workspace.id, attempt.workspaceId))
            .where(
              and(
                eq(attempt.id, saved.attemptID),
                eq(attempt.workspaceId, workspaceID),
                eq(workspace.kind, saved.kind),
                eq(attempt.state, "ready"),
                isNull(attempt.stopIntendedAt),
              ),
            )
            .for("share", { of: [attempt, workspace] });
          if (!current) throw new CommandError("conflict", "Workspace execution changed");
          send();
        }),
    );
  }

  function enrichStatus(raw: unknown, saved: Source) {
    const parsed = personalGitStatus.parse(raw);
    return workspaceGitStatus.parse({
      ...parsed,
      defaultBranch: saved.branch,
      ...(saved.baseSha ? { baseSha: saved.baseSha } : {}),
      workspaceKind: saved.kind,
    });
  }

  function buildGitMutationPayload(
    action: string,
    input: z.infer<typeof mutation>,
    saved: Source,
  ): Record<string, unknown> {
    const isRemote = action === "fetch" || action === "pull" || action === "push";
    return {
      action,
      ...(input.expectedHead ? { expectedHead: input.expectedHead } : {}),
      ...(input.message ? { message: input.message } : {}),
      ...(input.path ? { path: input.path } : {}),
      ...(input.targetBranch ? { targetBranch: input.targetBranch } : {}),
      ...(input.allowDefaultBranch ? { allowDefaultBranch: true } : {}),
      ...(input.stashIndex ? { stashIndex: input.stashIndex } : {}),
      authorName: saved.authorName,
      authorEmail: saved.authorEmail,
      ...(isRemote
        ? {
            repository: substrateKabiroURL(
              `/internal/personal-git/${input.commandID}/${personalGitCapability(input.commandID)}`,
              saved.binding,
            ),
          }
        : {}),
    };
  }

  const gitCommandWhere = (id: string, ...extra: SQL[]) =>
    and(eq(operation.id, id), eq(operation.kind, PERSONAL_GIT_KIND), ...extra);

  async function readGitOperation(
    workspaceID: string,
    userID: string,
    payload: Readonly<Record<string, unknown>>,
    fallback: string,
    saved?: Source,
  ) {
    const current = saved ?? (await source(workspaceID, userID));
    try {
      const result = await invoke(current, crypto.randomUUID(), payload, workspaceID, userID);
      return { saved: current, data: JSON.parse(result.data ?? "null") as unknown };
    } catch (cause) {
      if (cause instanceof CommandError) throw cause;
      throw new CommandError(
        "unavailable",
        cause instanceof RuntimeParentOperationError ? cause.message : fallback,
      );
    }
  }

  async function recordOrLoadGitCommand(
    db: ReturnType<typeof drizzleTransaction>,
    workspaceID: string,
    userID: string,
    action: string,
    input: z.infer<typeof mutation>,
    saved: Source,
  ) {
    const idempotencyKey = `${PERSONAL_GIT_KIND}:${input.commandID}`;
    await db
      .insert(operation)
      .values({
        id: input.commandID,
        kind: PERSONAL_GIT_KIND,
        scopeType: "workspace",
        scopeId: workspaceID,
        idempotencyKey,
        state: "intended",
        createdBy: userID,
        payload: {
          runtimeAttemptId: saved.attemptID,
          action,
          expectedHead: input.expectedHead ?? "",
          branch: saved.branch,
          message: input.message,
          path: input.path ?? "",
          targetBranch: input.targetBranch ?? "",
        },
      })
      .onConflictDoNothing();
    const [record] = await db
      .select({
        workspaceID: operation.scopeId,
        attemptID: query<string>`${operation.payload}->>'runtimeAttemptId'`,
        userID: operation.createdBy,
        action: query<string>`${operation.payload}->>'action'`,
        expectedHead: query<string>`${operation.payload}->>'expectedHead'`,
        branch: query<string>`${operation.payload}->>'branch'`,
        message: query<string>`${operation.payload}->>'message'`,
        state: operation.state,
        result: operation.result,
        failure: operation.error,
      })
      .from(operation)
      .where(gitCommandWhere(input.commandID));
    if (
      !record ||
      record.workspaceID !== workspaceID ||
      record.userID !== userID ||
      record.action !== action ||
      record.expectedHead !== (input.expectedHead ?? "") ||
      record.message !== input.message
    )
      throw new CommandError("conflict", "Git command identity belongs to another request");
    return record;
  }

  async function executeGitMutationAttempt(
    db: ReturnType<typeof drizzleTransaction>,
    workspaceID: string,
    userID: string,
    action: string,
    input: z.infer<typeof mutation>,
    saved: Source,
  ) {
    try {
      const result = await invoke(
        saved,
        input.commandID,
        buildGitMutationPayload(action, input, saved),
        workspaceID,
        userID,
      );
      const parsed = personalGitStatus.parse(JSON.parse(result.data ?? "null"));
      await db
        .update(operation)
        .set({
          state: "succeeded",
          result: parsed,
          completedAt: query`now()`,
          updatedAt: query`now()`,
        })
        .where(gitCommandWhere(input.commandID));
      return enrichStatus(parsed, saved);
    } catch (cause) {
      const known = cause instanceof RuntimeParentOperationError || cause instanceof CommandError;
      const failure = known
        ? cause.message
        : "Git outcome is unconfirmed. Inspect Git status before issuing another command";
      await db
        .update(operation)
        .set({
          state: known ? "failed" : "uncertain",
          error: failure,
          completedAt: known ? new Date() : null,
          updatedAt: query`now()`,
        })
        .where(gitCommandWhere(input.commandID));
      throw new CommandError(known ? "conflict" : "unavailable", failure);
    }
  }

  return {
    async read(workspaceID: string, userID: string, path?: string) {
      if (path !== undefined) return this.diff(workspaceID, userID, path);
      const { saved, data } = await readGitOperation(
        workspaceID,
        userID,
        { action: "status" },
        "Git is unavailable. Reopen your Workspace and refresh Git status",
      );
      return enrichStatus(data, saved);
    },

    async diff(
      workspaceID: string,
      userID: string,
      path: string,
      scope?: "working" | "staged" | "unstaged" | "base",
    ) {
      const { data } = await readGitOperation(
        workspaceID,
        userID,
        { action: "diff", path, ...(scope ? { scope } : {}) },
        "Git diff is unavailable",
      );
      return z.strictObject({ diff: z.string().max(256 * 1024) }).parse(data);
    },

    async show(workspaceID: string, userID: string, path: string, ref?: string) {
      const saved = await source(workspaceID, userID);
      const resolvedRef = ref === "BASE" && saved.baseSha ? saved.baseSha : (ref ?? "HEAD");
      const { data } = await readGitOperation(
        workspaceID,
        userID,
        { action: "show", path, ref: resolvedRef },
        "Git file content is unavailable",
        saved,
      );
      return z
        .strictObject({ content: z.string().max(256 * 1024), exists: z.boolean() })
        .parse(data);
    },

    async mutate(workspaceID: string, userID: string, action: string, raw: unknown) {
      if (!ALL_MUTATION_ACTIONS.has(action))
        throw new CommandError("invalid", "Unsupported Git action");
      const input = mutation.parse(raw);
      if (action === "commit" && !input.message.trim())
        throw new CommandError("invalid", "Enter a commit message");
      const saved = await source(workspaceID, userID, true);
      if (PERSONAL_ONLY_ACTIONS.has(action) && saved.kind !== "personal") {
        throw new CommandError(
          "forbidden",
          "Branch switching and remote sync are for personal Workspaces. Use Submit & Verify for tickets.",
        );
      }
      return withAdvisoryLock(database, `personal-git:${workspaceID}`, async (connection) => {
        const db = drizzleTransaction(connection);
        const record = await recordOrLoadGitCommand(db, workspaceID, userID, action, input, saved);
        if (record.state === "succeeded") return enrichStatus(record.result, saved);
        if (record.state !== "intended")
          throw new CommandError(
            "conflict",
            record.failure ?? "The previous Git outcome is unconfirmed. Inspect Git status",
          );
        const current = await source(workspaceID, userID, true);
        if (current.attemptID !== record.attemptID || current.branch !== record.branch)
          throw new CommandError("conflict", "Workspace execution or default branch changed");
        await db
          .update(operation)
          .set({
            state: "attempted",
            payload: query`${operation.payload} || jsonb_build_object('attemptedAt', now())`,
            updatedAt: query`now()`,
          })
          .where(gitCommandWhere(input.commandID, eq(operation.state, "intended")));
        return executeGitMutationAttempt(db, workspaceID, userID, action, input, saved);
      });
    },
  };
}

type PersonalWorkspaceOverlay = {
  workspaceID: string;
  dirtyPaths: string[];
  files: Array<{ path: string; content: string }>;
};

/**
 * Reads live uncommitted files matching `shouldInclude` from the Developer's
 * already-connected Personal Workspace without waking sleeping compute.
 * Enables instant Workspace overlay on System Studio & Agents Studio.
 */
export async function readPersonalWorkspaceOverlay(
  database: ReturnType<typeof createDatabase>,
  hub: Pick<RuntimeHub, "connected" | "parentOperation" | "childRequest">,
  userID: string,
  projectID: string,
  shouldInclude: (path: string) => boolean,
): Promise<PersonalWorkspaceOverlay | null> {
  const [ws] = await database.db
    .select({
      workspaceID: developmentWorkspace.id,
      attemptID: runtimeAttempt.id,
    })
    .from(developmentWorkspace)
    .innerJoin(
      runtimeAttempt,
      and(
        eq(runtimeAttempt.workspaceId, developmentWorkspace.id),
        eq(runtimeAttempt.state, "ready"),
        isNull(runtimeAttempt.stopIntendedAt),
      ),
    )
    .where(
      and(
        eq(developmentWorkspace.projectId, projectID),
        eq(developmentWorkspace.kind, "personal"),
        eq(developmentWorkspace.ownerUserId, userID),
      ),
    )
    .orderBy(desc(runtimeAttempt.generation))
    .limit(1);

  if (!ws || !hub.connected(ws.attemptID)) return null;

  try {
    const git = createPersonalGit(database, hub);
    const status = await git.read(ws.workspaceID, userID);
    const statusFiles = "files" in status ? status.files : [];
    const dirtyPaths = statusFiles.map((c) => c.path);
    const candidatePaths = new Set<string>(
      statusFiles
        .filter((c) => !c.status.includes("D") && shouldInclude(c.path))
        .map((c) => c.path),
    );
    // Also check primary infra entrypoint when Developer is working on a branch with commits ahead
    const hasBranchCommits = "commits" in status && (status.commits?.length ?? 0) > 0;
    if (hasBranchCommits && shouldInclude("infra/index.ts")) {
      candidatePaths.add("infra/index.ts");
    }

    const pathsToRead = [...candidatePaths].slice(0, 30);
    const files: Array<{ path: string; content: string }> = [];
    const READ_CONCURRENCY = 8;
    for (let i = 0; i < pathsToRead.length; i += READ_CONCURRENCY) {
      const batch = pathsToRead.slice(i, i + READ_CONCURRENCY);
      const results = await Promise.all(
        batch.map(async (relPath) => {
          try {
            const raw = await hub.childRequest(
              ws.attemptID,
              {
                operationId: crypto.randomUUID(),
                action: "file-read",
                data: JSON.stringify({
                  workspaceID: ws.workspaceID,
                  path: `project/${relPath}`,
                  offset: 0,
                  limit: 16_384,
                }),
              },
              async (send) => {
                send();
              },
            );
            const parsed = JSON.parse(raw ?? "null") as { content?: string } | null;
            if (typeof parsed?.content === "string") {
              const decoded = Buffer.from(parsed.content, "base64").toString("utf8");
              if (decoded.length > 0) return { path: relPath, content: decoded };
            }
          } catch {
            /* Skip unreadable or binary workspace files */
          }
          return null;
        }),
      );
      for (const item of results) {
        if (item) files.push(item);
      }
    }

    return { workspaceID: ws.workspaceID, dirtyPaths, files };
  } catch {
    return null;
  }
}
