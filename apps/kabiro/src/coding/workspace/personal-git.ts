import { and, desc, eq, inArray, isNull, sql as query } from "drizzle-orm";
import { z } from "zod";
import { type createDatabase, drizzleTransaction } from "#db/client";
import { authUser, change, developmentWorkspace, project, runtimeAttempt } from "#db/schema";
import { substrateKabiroURL } from "#domain/runtime";
import { personalGitStatus } from "#domain/workspace";
import { workspaceAuthorityIn, workspaceWriteAuthorityIn } from "../../platform/access/workspace";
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
const mutationSchema = z.strictObject({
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
  kind: "personal" | "ticket";
  branch: string;
  repositoryURL: string;
  baseSha: string | null;
  attemptID: string;
  authorName: string;
  authorEmail: string;
  binding: unknown;
};

type ActiveRemoteCommand = {
  workspaceID: string;
  attemptID: string;
  userID: string;
  repository: string;
  allowPush: boolean;
};

const activeRemoteCommands = new Map<string, ActiveRemoteCommand>();

function registerRemoteCommand(commandID: string, entry: ActiveRemoteCommand): () => void {
  const key = `${entry.workspaceID}:${commandID}`;
  const suffix = `:${commandID}`;
  for (const existing of activeRemoteCommands.keys()) {
    if (existing.endsWith(suffix)) {
      throw new CommandError("conflict", "Git command ID is already in use");
    }
  }
  activeRemoteCommands.set(key, entry);
  return () => {
    activeRemoteCommands.delete(key);
  };
}

function lookupRemoteCommand(
  commandID: string,
  workspaceID?: string,
): ActiveRemoteCommand | undefined {
  if (workspaceID) return activeRemoteCommands.get(`${workspaceID}:${commandID}`);
  const suffix = `:${commandID}`;
  let match: ActiveRemoteCommand | undefined;
  for (const [key, entry] of activeRemoteCommands) {
    if (!key.endsWith(suffix)) continue;
    if (match) return undefined;
    match = entry;
  }
  return match;
}
const PERSONAL_ONLY = new Set(["fetch", "pull", "push", "branch-create", "branch-switch"]);
const REMOTE_ACTIONS = new Set(["fetch", "pull", "push"]);
const MUTATION_ACTIONS = new Set([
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

function buildMutationPayload(
  action: string,
  input: z.infer<typeof mutationSchema>,
  saved: Source,
  isRemote: boolean,
): Record<string, unknown> {
  const payload: Record<string, unknown> = {
    action,
    authorName: saved.authorName,
    authorEmail: saved.authorEmail,
  };
  if (input.expectedHead) payload["expectedHead"] = input.expectedHead;
  if (input.message) payload["message"] = input.message;
  if (input.path) payload["path"] = input.path;
  if (input.targetBranch) payload["targetBranch"] = input.targetBranch;
  if (input.allowDefaultBranch) payload["allowDefaultBranch"] = true;
  if (input.stashIndex) payload["stashIndex"] = input.stashIndex;
  if (isRemote) {
    const cap = runtimeSourceCapability(`personal-git:${input.commandID}`);
    payload["repository"] = substrateKabiroURL(
      `/internal/personal-git/${input.commandID}/${cap}`,
      saved.binding,
    );
  }
  return payload;
}

export async function personalGitRepository(
  database: Database,
  commandID: string,
  workspaceID?: string,
) {
  const active = lookupRemoteCommand(commandID, workspaceID);
  if (!active) return null;
  const [record] = await database.db
    .select({ id: runtimeAttempt.id })
    .from(runtimeAttempt)
    .innerJoin(developmentWorkspace, eq(developmentWorkspace.id, runtimeAttempt.workspaceId))
    .where(
      and(
        eq(runtimeAttempt.id, active.attemptID),
        eq(developmentWorkspace.id, active.workspaceID),
        eq(developmentWorkspace.kind, "personal"),
        eq(runtimeAttempt.state, "ready"),
        isNull(runtimeAttempt.stopIntendedAt),
        isNull(runtimeAttempt.deleteIntendedAt),
        isNull(runtimeAttempt.deletedAt),
      ),
    );
  if (!record) return null;
  await database.client.begin((sql) =>
    workspaceAuthorityIn(sql, active.workspaceID, active.userID, active.allowPush),
  );
  return { repository: active.repository, allowPush: active.allowPush };
}

export function createPersonalGit(
  database: Database,
  hub: Pick<RuntimeHub, "connected" | "parentOperation">,
) {
  const queue = new Map<string, Promise<unknown>>();

  function serialize<T>(workspaceID: string, run: () => Promise<T>): Promise<T> {
    const next = (queue.get(workspaceID) ?? Promise.resolve()).catch(() => {}).then(run);
    const clear = () => {
      if (queue.get(workspaceID) === tail) queue.delete(workspaceID);
    };
    const tail = next.then(clear, clear);
    queue.set(workspaceID, tail);
    return next;
  }

  async function source(workspaceID: string, userID: string, write: boolean): Promise<Source> {
    const [row] = await database.db
      .select({
        kind: developmentWorkspace.kind,
        branch: project.defaultBranch,
        repositoryURL: project.repositoryUrl,
        baseSha: change.baseSha,
        attemptID: runtimeAttempt.id,
        authorName: authUser.name,
        authorEmail: authUser.email,
        binding: query<unknown>`NULLIF(${runtimeAttempt.meta}->'bindingIntent', 'null'::jsonb)`,
      })
      .from(developmentWorkspace)
      .innerJoin(project, eq(project.id, developmentWorkspace.projectId))
      .leftJoin(authUser, eq(authUser.id, userID))
      .leftJoin(change, eq(change.id, developmentWorkspace.changeId))
      .leftJoin(
        runtimeAttempt,
        and(
          eq(runtimeAttempt.workspaceId, developmentWorkspace.id),
          eq(runtimeAttempt.state, "ready"),
          isNull(runtimeAttempt.stopIntendedAt),
          isNull(runtimeAttempt.deleteIntendedAt),
          isNull(runtimeAttempt.deletedAt),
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
      throw new CommandError("not-found", "Workspace not found");
    if (!row.attemptID || !hub.connected(row.attemptID)) {
      await database.client.begin((sql) =>
        write
          ? workspaceWriteAuthorityIn(sql, workspaceID, userID)
          : workspaceAuthorityIn(sql, workspaceID, userID, false),
      );
      throw new CommandError(
        row.attemptID ? "unavailable" : "conflict",
        row.attemptID
          ? "Workspace compute is reconnecting"
          : "Open your Workspace before using Git",
      );
    }
    return {
      kind: row.kind,
      branch: row.branch,
      repositoryURL: row.repositoryURL,
      baseSha: row.baseSha ?? null,
      attemptID: row.attemptID,
      authorName: row.authorName ?? "",
      authorEmail: row.authorEmail ?? "",
      binding: row.binding,
    };
  }

  function invoke(
    saved: Source,
    id: string,
    input: Readonly<Record<string, unknown>>,
    workspaceID: string,
    userID: string,
    write: boolean,
  ) {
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
      async (send) => {
        await database.client.begin(async (sql) => {
          if (write) await workspaceWriteAuthorityIn(sql, workspaceID, userID);
          else await workspaceAuthorityIn(sql, workspaceID, userID, false);
          const [current] = await drizzleTransaction(sql)
            .select({ id: runtimeAttempt.id })
            .from(runtimeAttempt)
            .where(
              and(
                eq(runtimeAttempt.id, saved.attemptID),
                eq(runtimeAttempt.workspaceId, workspaceID),
                eq(runtimeAttempt.state, "ready"),
                isNull(runtimeAttempt.stopIntendedAt),
                isNull(runtimeAttempt.deleteIntendedAt),
                isNull(runtimeAttempt.deletedAt),
              ),
            )
            .for("share");
          if (!current) throw new CommandError("conflict", "Workspace execution changed");
          send();
        });
      },
    );
  }

  const enrich = (raw: unknown, saved: Source) =>
    workspaceGitStatus.parse({
      ...personalGitStatus.parse(raw),
      defaultBranch: saved.branch,
      ...(saved.baseSha ? { baseSha: saved.baseSha } : {}),
      workspaceKind: saved.kind,
    });

  async function readOp(
    workspaceID: string,
    userID: string,
    payload: Readonly<Record<string, unknown>>,
    fallback: string,
    saved?: Source,
  ) {
    const current = saved ?? (await source(workspaceID, userID, false));
    try {
      const res = await invoke(current, crypto.randomUUID(), payload, workspaceID, userID, false);
      return { saved: current, data: JSON.parse(res.data ?? "null") as unknown };
    } catch (cause) {
      if (cause instanceof CommandError) throw cause;
      throw new CommandError(
        "unavailable",
        cause instanceof RuntimeParentOperationError ? cause.message : fallback,
      );
    }
  }

  return {
    async read(workspaceID: string, userID: string, path?: string) {
      if (path !== undefined) return this.diff(workspaceID, userID, path);
      const { saved, data } = await readOp(
        workspaceID,
        userID,
        { action: "status" },
        "Git is unavailable. Reopen your Workspace and refresh Git status",
      );
      return enrich(data, saved);
    },

    async diff(
      workspaceID: string,
      userID: string,
      path: string,
      scope?: "working" | "staged" | "unstaged" | "base",
    ) {
      const { data } = await readOp(
        workspaceID,
        userID,
        { action: "diff", path, ...(scope ? { scope } : {}) },
        "Git diff is unavailable",
      );
      return z.strictObject({ diff: z.string().max(256 * 1024) }).parse(data);
    },

    async show(workspaceID: string, userID: string, path: string, ref?: string) {
      const saved = await source(workspaceID, userID, false);
      const resolvedRef = ref === "BASE" && saved.baseSha ? saved.baseSha : (ref ?? "HEAD");
      const { data } = await readOp(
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
      if (!MUTATION_ACTIONS.has(action))
        throw new CommandError("invalid", "Unsupported Git action");
      const input = mutationSchema.parse(raw);
      if (action === "commit" && !input.message.trim())
        throw new CommandError("invalid", "Enter a commit message");
      return serialize(workspaceID, async () => {
        const saved = await source(workspaceID, userID, true);
        if (PERSONAL_ONLY.has(action) && saved.kind !== "personal") {
          throw new CommandError(
            "forbidden",
            "Branch switching and remote sync are for personal Workspaces. Use Submit & Verify for tickets.",
          );
        }
        const isRemote = REMOTE_ACTIONS.has(action);
        const releaseRemote = isRemote
          ? registerRemoteCommand(input.commandID, {
              workspaceID,
              attemptID: saved.attemptID,
              userID,
              repository: saved.repositoryURL,
              allowPush: action === "push",
            })
          : undefined;
        try {
          const payload = buildMutationPayload(action, input, saved, isRemote);
          const res = await invoke(saved, input.commandID, payload, workspaceID, userID, true);
          return enrich(JSON.parse(res.data ?? "null"), saved);
        } catch (cause) {
          if (cause instanceof CommandError) throw cause;
          if (cause instanceof RuntimeParentOperationError)
            throw new CommandError("conflict", cause.message);
          throw new CommandError("unavailable", "Git operation failed");
        } finally {
          releaseRemote?.();
        }
      });
    },
  };
}

/** Reads live uncommitted files from an already-connected Personal Workspace without waking compute. */
export async function readPersonalWorkspaceOverlay(
  database: Database,
  hub: Pick<RuntimeHub, "connected" | "parentOperation" | "childRequest">,
  userID: string,
  projectID: string,
  shouldInclude: (path: string) => boolean,
) {
  const [ws] = await database.db
    .select({ workspaceID: developmentWorkspace.id, attemptID: runtimeAttempt.id })
    .from(developmentWorkspace)
    .innerJoin(
      runtimeAttempt,
      and(
        eq(runtimeAttempt.workspaceId, developmentWorkspace.id),
        eq(runtimeAttempt.state, "ready"),
        isNull(runtimeAttempt.stopIntendedAt),
        isNull(runtimeAttempt.deleteIntendedAt),
        isNull(runtimeAttempt.deletedAt),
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
    const status = await createPersonalGit(database, hub).read(ws.workspaceID, userID);
    const statusFiles = "files" in status ? status.files : [];
    const candidates = new Set(
      statusFiles
        .filter((c) => !c.status.includes("D") && shouldInclude(c.path))
        .map((c) => c.path),
    );
    if ("commits" in status && (status.commits?.length ?? 0) > 0 && shouldInclude("infra/index.ts"))
      candidates.add("infra/index.ts");
    const paths = [...candidates].slice(0, 30);
    const files: Array<{ path: string; content: string }> = [];
    for (let i = 0; i < paths.length; i += 8) {
      const batch = await Promise.all(
        paths.slice(i, i + 8).map(async (relPath) => {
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
              async (send) => send(),
            );
            const parsed = JSON.parse(raw ?? "null") as { content?: string } | null;
            if (typeof parsed?.content === "string") {
              const decoded = Buffer.from(parsed.content, "base64").toString("utf8");
              if (decoded.length > 0) return { path: relPath, content: decoded };
            }
          } catch {
            /* skip unreadable files */
          }
          return null;
        }),
      );
      for (const item of batch) if (item) files.push(item);
    }
    return { workspaceID: ws.workspaceID, dirtyPaths: statusFiles.map((c) => c.path), files };
  } catch {
    return null;
  }
}
