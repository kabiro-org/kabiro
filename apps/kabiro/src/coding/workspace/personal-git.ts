import { and, eq } from "drizzle-orm";
import { z } from "zod";
import type { createDatabase } from "#db/client";
import { workspace } from "#db/schema";
import { personalGitStatus } from "#domain/workspace";
import {
  resolveAuthorizedWorkspaceIn,
  workspaceAuthorityIn,
} from "../../platform/access/workspace";
import { CommandError } from "../../shared/command-error";
import { createKeyedQueue } from "../../shared/singleflight";
import { type RuntimeHub, RuntimeParentOperationError } from "../runtime/api";
import {
  getRuntimeGitGrant,
  hasRuntimeGitGrant,
  registerRuntimeGitGrant,
  releaseRuntimeGitGrant,
  scopedGitProxyURL,
} from "../runtime/git-http";

const sha = z.string().regex(/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/);
const mutationSchema = z.strictObject({
  commandID: z.uuid(),
  expectedHead: sha.optional(),
  message: z.string().max(2000).default(""),
  amend: z.boolean().optional(),
  path: z.string().max(4096).optional(),
  paths: z.array(z.string().max(4096)).max(500).optional(),
  skipEnrich: z.boolean().optional(),
  targetBranch: z.string().max(255).optional(),
  allowDefaultBranch: z.boolean().optional(),
});
const diffSchema = z.strictObject({ diff: z.string().max(256 * 1024) });
const showResultSchema = z.strictObject({
  content: z.string().max(256 * 1024),
  exists: z.boolean(),
});
const commitFilesResultSchema = z.strictObject({
  sha,
  parent: z.union([sha, z.literal("")]),
  files: z
    .array(
      z.strictObject({
        path: z.string(),
        status: z.string().length(2),
        oldPath: z.string().optional(),
      }),
    )
    .max(500),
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
const PERSONAL_ONLY = new Set(["fetch", "pull", "push", "branch-create", "branch-switch"]);
const REMOTE_ACTIONS = new Set(["fetch", "pull", "push"]);
const MUTATION_ACTIONS = new Set([
  "stage",
  "unstage",
  "discard",
  "commit",
  "stash-push",
  "stash-pop",
  "fetch",
  "pull",
  "push",
  "branch-create",
  "branch-switch",
]);

export async function personalGitRepository(
  database: Database,
  commandID: string,
  workspaceID?: string,
) {
  const active = getRuntimeGitGrant(commandID);
  if (!active || (workspaceID && active.workspaceID !== workspaceID)) return null;
  const [record] = await database.db
    .select({ id: workspace.id })
    .from(workspace)
    .where(and(eq(workspace.id, active.workspaceID), eq(workspace.kind, active.kind)));
  if (!record) return null;
  if (active.kind === "personal")
    await workspaceAuthorityIn(database.db, active.workspaceID, active.userID);
  return {
    repository: active.repository,
    allowPush: active.allowPush,
    ...(active.pushPolicy ? { pushPolicy: active.pushPolicy } : {}),
  };
}

export function createPersonalGit(
  database: Database,
  hub: Pick<RuntimeHub, "connected" | "parentOperation">,
) {
  const queue = createKeyedQueue();

  async function source(
    workspaceID: string,
    userID: string,
    write: boolean,
    includeBinding = false,
  ): Promise<Source> {
    const row = await resolveAuthorizedWorkspaceIn(
      database.db,
      { workspaceID, userID },
      { write, includeBinding },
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

  const enrich = (raw: unknown, saved: Source) => ({
    ...personalGitStatus.parse(raw),
    defaultBranch: saved.branch,
    ...(saved.baseSha ? { baseSha: saved.baseSha } : {}),
    workspaceKind: saved.kind,
  });

  async function dispatchMutation(
    saved: Source,
    action: string,
    input: z.infer<typeof mutationSchema>,
    isRemote: boolean,
  ) {
    try {
      const { commandID, paths, message, ...rest } = input;
      const res = await invoke(saved, commandID, {
        action,
        authorName: saved.authorName,
        authorEmail: saved.authorEmail,
        ...rest,
        ...(message ? { message } : {}),
        ...(paths?.length ? { paths } : {}),
        ...(isRemote ? { repository: scopedGitProxyURL(commandID, saved.binding) } : {}),
      });
      return enrich(JSON.parse(res.data ?? "null"), saved);
    } catch (cause) {
      if (cause instanceof CommandError) throw cause;
      if (cause instanceof RuntimeParentOperationError)
        throw new CommandError("conflict", cause.message);
      throw new CommandError("unavailable", "Git operation failed");
    }
  }

  async function readOp(
    workspaceID: string,
    userID: string,
    payload: Readonly<Record<string, unknown>>,
    fallback: string,
    saved?: Source,
  ) {
    const current = saved ?? (await source(workspaceID, userID, false));
    try {
      return {
        saved: current,
        data: JSON.parse(
          (await invoke(current, crypto.randomUUID(), payload)).data ?? "null",
        ) as unknown,
      };
    } catch (cause) {
      if (cause instanceof CommandError) throw cause;
      throw new CommandError(
        "unavailable",
        cause instanceof RuntimeParentOperationError ? cause.message : fallback,
      );
    }
  }

  return {
    async read(
      workspaceID: string,
      userID: string,
      path?: string,
      options?: { readonly skipEnrich?: boolean },
    ) {
      if (path !== undefined) return this.diff(workspaceID, userID, path);
      const { saved, data } = await readOp(
        workspaceID,
        userID,
        { action: "status", ...(options?.skipEnrich ? { skipEnrich: true } : {}) },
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
      return diffSchema.parse(data);
    },
    async commitFiles(workspaceID: string, userID: string, ref: string) {
      const { data } = await readOp(
        workspaceID,
        userID,
        { action: "commit-files", ref },
        "Commit files are unavailable",
      );
      return commitFilesResultSchema.parse(data);
    },
    async show(workspaceID: string, userID: string, path: string, ref?: string) {
      const saved = await source(workspaceID, userID, false);
      const { data } = await readOp(
        workspaceID,
        userID,
        {
          action: "show",
          path,
          ref: ref === "BASE" && saved.baseSha ? saved.baseSha : (ref ?? "HEAD"),
        },
        "Git file content is unavailable",
        saved,
      );
      return showResultSchema.parse(data);
    },
    async mutate(workspaceID: string, userID: string, action: string, raw: unknown) {
      if (!MUTATION_ACTIONS.has(action))
        throw new CommandError("invalid", "Unsupported Git action");
      const input = mutationSchema.parse(raw);
      if (action === "commit" && !input.message.trim())
        throw new CommandError("invalid", "Enter a commit message");
      return queue.run(workspaceID, async () => {
        const isRemote = REMOTE_ACTIONS.has(action);
        const saved = await source(workspaceID, userID, true, isRemote);
        if (PERSONAL_ONLY.has(action) && saved.kind !== "personal")
          throw new CommandError(
            "forbidden",
            "Branch switching and remote sync are for personal Workspaces. Use Submit & Verify for tickets.",
          );
        if (isRemote) {
          if (hasRuntimeGitGrant(input.commandID))
            throw new CommandError("conflict", "Git command ID is already in use");
          registerRuntimeGitGrant(input.commandID, {
            kind: "personal",
            workspaceID,
            attemptID: saved.attemptID,
            userID,
            repository: saved.repositoryURL,
            allowPush: action === "push",
            ...(action === "push"
              ? {
                  pushPolicy: {
                    kind: "personal",
                    defaultBranch: saved.branch,
                    allowDefaultBranch: input.allowDefaultBranch,
                  },
                }
              : {}),
          });
        }
        try {
          return await dispatchMutation(saved, action, input, isRemote);
        } finally {
          if (isRemote) releaseRuntimeGitGrant(input.commandID);
        }
      });
    },
  };
}
