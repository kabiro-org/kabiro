import { and, eq } from "drizzle-orm";
import { z } from "zod";
import type { createDatabase } from "#db/client";
import { developmentWorkspace, runtimeAttempt } from "#db/schema";
import { substrateKabiroURL } from "#domain/runtime";
import { personalGitStatus } from "#domain/workspace";
import {
  resolveAuthorizedWorkspaceIn,
  workspaceAuthorityIn,
} from "../../platform/access/workspace";
import { CommandError } from "../../shared/command-error";
import { runBounded } from "../../shared/run-bounded";
import { createKeyedQueue } from "../../shared/singleflight";
import {
  type RuntimeHub,
  RuntimeParentOperationError,
  runtimeSourceCapability,
} from "../runtime/api";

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
  paths: z.array(z.string().max(4096)).max(500).optional(),
  skipEnrich: z.boolean().optional(),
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

function registerRemoteCommand(commandID: string, entry: ActiveRemoteCommand): () => void {
  if (activeRemoteCommands.has(commandID))
    throw new CommandError("conflict", "Git command ID is already in use");
  activeRemoteCommands.set(commandID, entry);
  return () => void activeRemoteCommands.delete(commandID);
}

export async function personalGitRepository(
  database: Database,
  commandID: string,
  workspaceID?: string,
) {
  const active = activeRemoteCommands.get(commandID);
  if (!active || (workspaceID && active.workspaceID !== workspaceID)) return null;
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
      ),
    );
  if (!record) return null;
  await database.db.transaction((tx) =>
    workspaceAuthorityIn(tx, active.workspaceID, active.userID),
  );
  return { repository: active.repository, allowPush: active.allowPush };
}

function buildGitPayload(
  action: string,
  input: z.infer<typeof mutationSchema>,
  saved: Source,
  isRemote: boolean,
): Record<string, unknown> {
  const { commandID, paths, message, ...rest } = input;
  return {
    action,
    authorName: saved.authorName,
    authorEmail: saved.authorEmail,
    ...rest,
    ...(message ? { message } : {}),
    ...(paths?.length ? { paths } : {}),
    ...(isRemote
      ? {
          repository: substrateKabiroURL(
            `/internal/personal-git/${commandID}/${runtimeSourceCapability(`personal-git:${commandID}`)}`,
            saved.binding,
          ),
        }
      : {}),
  };
}

export function createPersonalGit(
  database: Database,
  hub: Pick<RuntimeHub, "connected" | "parentOperation">,
) {
  const queue = createKeyedQueue();

  async function source(workspaceID: string, userID: string, write: boolean): Promise<Source> {
    const row = await resolveAuthorizedWorkspaceIn(
      database.db,
      { workspaceID, userID },
      { write, attempt: "ready" },
    );
    if (row.kind !== "personal" && row.kind !== "ticket")
      throw new CommandError("not-found", "Workspace not found");
    if (!row.attemptID || !hub.connected(row.attemptID))
      throw new CommandError(
        row.attemptID ? "unavailable" : "conflict",
        row.attemptID
          ? "Workspace compute is reconnecting"
          : "Open your Workspace before using Git",
      );
    return {
      kind: row.kind,
      branch: row.defaultBranch,
      repositoryURL: row.repositoryURL,
      baseSha: row.baseSha ?? null,
      attemptID: row.attemptID,
      authorName: row.authorName ?? "",
      authorEmail: row.authorEmail ?? "",
      binding: row.attemptBinding,
    };
  }

  const invoke = (saved: Source, operationId: string, input: Readonly<Record<string, unknown>>) =>
    hub.parentOperation(saved.attemptID, {
      operationId,
      action: "workspace-git",
      data: JSON.stringify({
        ...input,
        branch: saved.branch,
        ...(saved.baseSha ? { baseSha: saved.baseSha } : {}),
      }),
    });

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
      const res = await invoke(current, crypto.randomUUID(), payload);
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
      return queue.run(workspaceID, async () => {
        const saved = await source(workspaceID, userID, true);
        if (PERSONAL_ONLY.has(action) && saved.kind !== "personal")
          throw new CommandError(
            "forbidden",
            "Branch switching and remote sync are for personal Workspaces. Use Submit & Verify for tickets.",
          );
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
          const res = await invoke(
            saved,
            input.commandID,
            buildGitPayload(action, input, saved, isRemote),
          );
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

async function findConnectedPersonalWorkspace(
  database: Database,
  hub: Pick<RuntimeHub, "connected">,
  userID: string,
  projectID: string,
  options?: { write?: boolean; throwOnForbidden?: boolean },
): Promise<{ workspaceID: string; attemptID: string } | null> {
  try {
    const row = await resolveAuthorizedWorkspaceIn(
      database.db,
      { projectID, userID, kind: "personal" },
      { write: Boolean(options?.write), attempt: "ready" },
    );
    return row.attemptID && hub.connected(row.attemptID)
      ? { workspaceID: row.workspaceID, attemptID: row.attemptID }
      : null;
  } catch (cause) {
    if (
      cause instanceof CommandError &&
      (!options?.throwOnForbidden ||
        (cause.code === "not-found" && cause.message === "Workspace not found"))
    )
      return null;
    throw cause;
  }
}

function callWorkspaceSource(
  hub: Pick<RuntimeHub, "request">,
  ws: { workspaceID: string; attemptID: string },
  operation: "read" | "write" | "mkdir" | "delete",
  payload: Record<string, unknown>,
) {
  const path = `/v1/workspaces/${ws.workspaceID}/${operation}`;
  return hub.request(
    ws.attemptID,
    "source",
    new Request(`http://kabiro.internal${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
    }),
    path,
  );
}

const RESERVED_OVERLAY_TOP = new Set([".git", ".forgejo"]);
const SAFE_OVERLAY_SEGMENT = /^[a-zA-Z0-9._-]+$/;

function isSafeWorkspaceRelPath(raw: string): boolean {
  if (!raw || raw.length > 240 || raw.includes("\0") || raw.includes("\\") || raw.startsWith("/"))
    return false;
  const segments = raw.split("/");
  if (segments.length > 16 || RESERVED_OVERLAY_TOP.has((segments[0] ?? "").toLowerCase()))
    return false;
  return segments.every((s) => Boolean(s) && !/^\.{1,}$/.test(s) && SAFE_OVERLAY_SEGMENT.test(s));
}

async function readWorkspaceFileBatch(
  hub: Pick<RuntimeHub, "request">,
  ws: { workspaceID: string; attemptID: string },
  paths: readonly string[],
): Promise<Array<{ path: string; content: string }>> {
  const files: Array<{ path: string; content: string }> = [];
  await runBounded(paths, 8, async (relPath) => {
    if (!isSafeWorkspaceRelPath(relPath)) return;
    try {
      const res = await callWorkspaceSource(hub, ws, "read", { path: relPath });
      if (!res.ok) return;
      const parsed = (await res.json()) as { content?: string } | null;
      if (typeof parsed?.content === "string")
        files.push({
          path: relPath,
          content: Buffer.from(parsed.content, "base64").toString("utf8"),
        });
    } catch {
      /* skip unreadable files */
    }
  });
  return files;
}

/** Reads live uncommitted files from an already-connected Personal Workspace without waking compute. */
export async function readPersonalWorkspaceOverlay(
  database: Database,
  hub: Pick<RuntimeHub, "connected" | "parentOperation" | "request">,
  userID: string,
  projectID: string,
  shouldInclude: (path: string) => boolean,
) {
  const ws = await findConnectedPersonalWorkspace(database, hub, userID, projectID);
  if (!ws) return null;
  try {
    const status = await createPersonalGit(database, hub).read(ws.workspaceID, userID);
    const statusFiles = "files" in status ? status.files : [];
    const deletedPaths = statusFiles.filter((c) => c.status.includes("D")).map((c) => c.path);
    const liveStatusPaths = statusFiles.filter((c) => !c.status.includes("D")).map((c) => c.path);
    const firstPaths = [...new Set(liveStatusPaths.filter(shouldInclude))].slice(0, 40);
    const files = await readWorkspaceFileBatch(hub, ws, firstPaths);
    return {
      workspaceID: ws.workspaceID,
      dirtyPaths: statusFiles.map((c) => c.path),
      deletedPaths,
      files,
    };
  } catch {
    return null;
  }
}
