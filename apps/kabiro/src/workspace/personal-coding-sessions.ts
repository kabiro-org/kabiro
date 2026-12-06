import { createHash } from "node:crypto";
import { and, desc, eq, isNull, sql as query } from "drizzle-orm";
import { type createDatabase, drizzleTransaction } from "#db/client";
import {
  change,
  developmentWorkspace,
  modelSettings as modelSettingsTable,
  project as projectTable,
  requirementApproval,
  requirementRevision,
  runtimeAttempt,
  ticket,
  workspaceCodingSession,
} from "#db/schema";
import { projectDevelopmentAuthorityIn } from "../access/authority";
import { workspaceAuthorityIn } from "../access/workspace";
import type { createOpenCodeClient } from "../agent/api";
import { CommandError } from "../command-error";
import type { createModelSettingsController } from "../models/api";
import type { PersonalCodingMessage, PersonalCodingSpace } from "./contracts";
import {
  buildSessionPermissions,
  projectMessages,
  type RawOpenCodeMessage,
} from "./personal-coding-projection";
import type { createPersonalGit } from "./personal-git";

type Database = ReturnType<typeof createDatabase>;
type OpenCodeClient = ReturnType<typeof createOpenCodeClient>;
type ModelSettings = ReturnType<typeof createModelSettingsController>;
type PersonalGit = ReturnType<typeof createPersonalGit>;

export type ResolvedPersonalWorkspace = {
  workspaceID: string;
  projectID: string;
  attemptID: string | null;
  attemptState: string | null;
};

export async function resolvePersonalWorkspace(
  database: Database,
  workspaceID: string,
  userID: string,
  write = false,
): Promise<ResolvedPersonalWorkspace> {
  await database.client.begin((sql) => workspaceAuthorityIn(sql, workspaceID, userID, write));
  const [row] = await database.db
    .select({
      workspaceID: developmentWorkspace.id,
      projectID: developmentWorkspace.projectId,
      attemptID: runtimeAttempt.id,
      attemptState: runtimeAttempt.state,
    })
    .from(developmentWorkspace)
    .leftJoin(
      runtimeAttempt,
      and(
        eq(runtimeAttempt.workspaceId, developmentWorkspace.id),
        isNull(runtimeAttempt.stopIntendedAt),
      ),
    )
    .where(and(eq(developmentWorkspace.id, workspaceID), eq(developmentWorkspace.kind, "personal")))
    .orderBy(desc(runtimeAttempt.generation))
    .limit(1);
  if (!row) {
    throw new CommandError("not-found", "Personal workspace not found");
  }
  await database.client.begin((sql) => projectDevelopmentAuthorityIn(sql, userID, row.projectID));
  return row;
}

export async function loadPersonalSessions(
  database: Database,
  workspaceID: string,
  space: PersonalCodingSpace,
) {
  return database.db
    .select()
    .from(workspaceCodingSession)
    .where(
      and(
        eq(workspaceCodingSession.workspaceId, workspaceID),
        eq(workspaceCodingSession.space, space),
      ),
    )
    .orderBy(desc(workspaceCodingSession.updatedAt))
    .limit(20);
}

export async function resolveCodingModel(
  database: Database,
  modelSettings: ModelSettings,
  projectID: string,
  userID: string,
) {
  const resolved = await database.client.begin(async (sql) => {
    const modelId = await modelSettings.resolve("build", sql, {
      projectID,
      userID,
      personal: true,
    });
    const db = drizzleTransaction(sql);
    const [conn] = await db
      .select({
        connectionID: modelSettingsTable.connectionId,
        version: modelSettingsTable.connectionVersion,
      })
      .from(modelSettingsTable)
      .where(
        and(
          eq(modelSettingsTable.scopeType, "role_connection"),
          eq(modelSettingsTable.scopeKey, "build"),
        ),
      )
      .limit(1);
    return {
      modelId,
      modelConnection:
        conn?.connectionID && conn.version != null
          ? { connectionID: conn.connectionID, version: conn.version }
          : null,
    };
  });
  if (!resolved.modelConnection) {
    throw new CommandError(
      "unavailable",
      "No Coding model is configured. Configure a Coding model in Settings → Models before continuing.",
    );
  }
  return {
    modelId: resolved.modelId,
    modelConnection: resolved.modelConnection,
  };
}

export async function resolveOpenCodeModelID(
  client: OpenCodeClient,
  resolvedModelId: string,
): Promise<string> {
  // OpenCode in Personal Workspaces registers a static `kabiro` provider slot (typically `kabiro-coding-model`),
  // while Kabiro's Model Relay rewrites the upstream request to `workspace_coding_session.model_id`.
  try {
    const listedModels = await client.model.list(undefined, {
      signal: AbortSignal.timeout(4_000),
    });
    const kabiroModels = listedModels.data.filter((m) => m.providerID === "kabiro");
    if (kabiroModels.some((m) => m.id === resolvedModelId)) return resolvedModelId;
    return kabiroModels[0]?.id ?? "kabiro-coding-model";
  } catch {
    return "kabiro-coding-model";
  }
}

export async function ensureOpenCodeSession(
  client: OpenCodeClient,
  options: {
    sessionID: string;
    title: string;
    location: { directory: string };
    modelID: string;
    mode: "build" | "plan";
  },
) {
  const permissions = buildSessionPermissions(options.mode);
  try {
    await client.session.get(
      { sessionID: options.sessionID },
      { signal: AbortSignal.timeout(4_000) },
    );
    await client.session.update(
      { sessionID: options.sessionID, permissions },
      { signal: AbortSignal.timeout(4_000) },
    );
  } catch {
    await client.session.create(
      {
        id: options.sessionID,
        title: options.title,
        location: options.location,
        model: { providerID: "kabiro", id: options.modelID },
        permissions,
      },
      { signal: AbortSignal.timeout(8_000) },
    );
  }
}

export async function syncLiveViewMessages(
  database: Database,
  client: OpenCodeClient,
  activeRow: { id: string; opencodeSessionId: string },
  initialMessages: PersonalCodingMessage[],
  initialCheckpoint: string | null,
): Promise<{ messages: PersonalCodingMessage[]; checkpoint: string | null }> {
  try {
    const listed = await client.message.list(
      { sessionID: activeRow.opencodeSessionId, limit: 80, order: "desc" },
      { signal: AbortSignal.timeout(5_000) },
    );
    const liveMessages = projectMessages(
      listed.data as unknown as ReadonlyArray<RawOpenCodeMessage>,
      initialMessages,
    );
    if (liveMessages.length === 0) {
      return { messages: initialMessages, checkpoint: initialCheckpoint };
    }
    const lastUser = [...liveMessages].reverse().find((m) => m.role === "user");
    const nextCheckpoint = lastUser?.id ?? initialCheckpoint;
    if (liveMessages.length !== initialMessages.length || nextCheckpoint !== initialCheckpoint) {
      await database.db
        .update(workspaceCodingSession)
        .set({
          cachedMessages: liveMessages as unknown as Array<Record<string, unknown>>,
          ...(nextCheckpoint ? { lastCheckpointTree: nextCheckpoint } : {}),
          updatedAt: query`now()`,
        })
        .where(eq(workspaceCodingSession.id, activeRow.id));
    }
    return { messages: liveMessages, checkpoint: nextCheckpoint };
  } catch {
    // Container generation may be fresh; cached Postgres messages remain visible.
    return { messages: initialMessages, checkpoint: initialCheckpoint };
  }
}

export async function upsertCodingSession(
  database: Database,
  params: {
    existing: boolean;
    rowID: string;
    workspaceID: string;
    space: PersonalCodingSpace;
    title: string;
    attemptID: string;
    sessionID: string;
    promptID: string;
    modelId: string;
    modelConnection: { connectionID: string; version: number };
    nextCached: PersonalCodingMessage[];
  },
) {
  const fields = {
    runtimeAttemptId: params.attemptID,
    opencodeSessionId: params.sessionID,
    title: params.title,
    state: "working" as const,
    activePromptId: params.promptID,
    modelId: params.modelId,
    modelConnection: params.modelConnection,
    lastError: null,
    lastCheckpointTree: params.promptID,
    cachedMessages: params.nextCached as unknown as Array<Record<string, unknown>>,
  };
  if (params.existing) {
    await database.db
      .update(workspaceCodingSession)
      .set({ ...fields, updatedAt: query`now()` })
      .where(eq(workspaceCodingSession.id, params.rowID));
  } else {
    await database.db.insert(workspaceCodingSession).values({
      id: params.rowID,
      workspaceId: params.workspaceID,
      space: params.space,
      ...fields,
    });
  }
}

export async function readPersonalGitStatus(git: PersonalGit, workspaceID: string, userID: string) {
  const raw = await git.read(workspaceID, userID).catch(() => null);
  if (!raw || !("files" in raw)) return null;
  return raw;
}

type GitStatusSnapshot = NonNullable<Awaited<ReturnType<typeof readPersonalGitStatus>>>;

async function commitAndPushWorkspace(
  git: PersonalGit,
  params: {
    workspaceID: string;
    userID: string;
    space: PersonalCodingSpace;
    title: string;
    status: GitStatusSnapshot;
    onDefaultBranch: boolean;
  },
) {
  const expectedHead = params.status.head;
  let branch = params.status.branch;
  if (params.onDefaultBranch || branch.startsWith("kabiro/")) {
    branch = `studio/${params.space}-${crypto.randomUUID().slice(0, 6)}`;
    await git.mutate(params.workspaceID, params.userID, "branch-create", {
      commandID: crypto.randomUUID(),
      targetBranch: branch,
      ...(expectedHead ? { expectedHead } : {}),
    });
  }
  if (params.status.files.length > 0) {
    for (const item of params.status.files) {
      await git.mutate(params.workspaceID, params.userID, "stage", {
        commandID: crypto.randomUUID(),
        path: item.path,
        ...(expectedHead ? { expectedHead } : {}),
      });
    }
    await git.mutate(params.workspaceID, params.userID, "commit", {
      commandID: crypto.randomUUID(),
      message: params.title,
      ...(expectedHead ? { expectedHead } : {}),
    });
  }
  const postCommitStatus =
    (await readPersonalGitStatus(git, params.workspaceID, params.userID)) ?? params.status;
  const commitSha = postCommitStatus.head || params.status.head || "0".repeat(40);
  await git.mutate(params.workspaceID, params.userID, "push", {
    commandID: crypto.randomUUID(),
    ...(postCommitStatus.head ? { expectedHead: postCommitStatus.head } : {}),
  });
  return { branch, commitSha, baseSha: params.status.head || commitSha };
}

export async function shipWorkspaceToReview(
  database: Database,
  git: PersonalGit,
  params: {
    userID: string;
    workspaceID: string;
    projectID: string;
    space: PersonalCodingSpace;
    requestedTitle?: string | undefined;
  },
): Promise<{ ticketId: string; changeId: string; branch: string; commitSha: string }> {
  const status = await readPersonalGitStatus(git, params.workspaceID, params.userID);
  if (!status) {
    throw new CommandError("unavailable", "Could not read Git status from workspace.");
  }
  const onDefaultBranch = !status.branch || status.branch === "main" || status.branch === "master";
  if (status.files.length === 0 && (onDefaultBranch || (status.commits?.length ?? 0) === 0)) {
    throw new CommandError("conflict", "There are no workspace changes to ship.");
  }
  const spaceLabel =
    params.space === "system"
      ? "System Studio"
      : params.space === "agents"
        ? "Agents Studio"
        : "Workspace";
  const fileSummary =
    status.files
      .slice(0, 2)
      .map((c) => c.path)
      .join(", ") || status.branch;
  const title =
    params.requestedTitle?.trim() || `${spaceLabel}: update ${fileSummary}`.slice(0, 180);

  const { branch, commitSha, baseSha } = await commitAndPushWorkspace(git, {
    workspaceID: params.workspaceID,
    userID: params.userID,
    space: params.space,
    title,
    status,
    onDefaultBranch,
  });

  const ticketId = crypto.randomUUID();
  const revisionId = crypto.randomUUID();
  const approvalId = crypto.randomUUID();
  const changeId = crypto.randomUUID();
  const canonicalSpec = [
    `# ${title}`,
    "",
    `Shipped directly from ${spaceLabel} live workspace.`,
    "",
    "## Changed files",
    ...status.files.slice(0, 30).map((c) => `- \`${c.path}\``),
  ].join("\n");
  const contentDigest = createHash("sha256").update(canonicalSpec, "utf8").digest("hex");

  await database.client.begin(async (tx) => {
    const db = drizzleTransaction(tx);
    const [proj] = await db
      .select({ slug: projectTable.slug })
      .from(projectTable)
      .where(eq(projectTable.id, params.projectID))
      .limit(1);
    const now = new Date();
    await db.insert(ticket).values({
      id: ticketId,
      projectId: params.projectID,
      title,
      description: `Live ${spaceLabel} change on branch \`${branch}\` (${proj?.slug ?? "project"}).`,
      state: "ready",
      createdBy: params.userID,
      createdAt: now,
      updatedAt: now,
    });
    await db.insert(requirementRevision).values({
      id: revisionId,
      ticketId,
      ordinal: 1,
      canonicalContent: canonicalSpec,
      contentDigest,
      createdBy: params.userID,
      createdAt: now,
    });
    await db.insert(requirementApproval).values({
      id: approvalId,
      ticketId,
      requirementRevisionId: revisionId,
      approvedBy: params.userID,
      approvedAt: now,
    });
    await db.insert(change).values({
      id: changeId,
      projectId: params.projectID,
      ticketId,
      requirementApprovalId: approvalId,
      branchName: branch,
      baseSha,
      state: "active",
      createdBy: params.userID,
      createdAt: now,
    });
    await tx`SELECT kabiro.touch_read_version(${params.projectID}::uuid, 'system', ${params.projectID}::uuid), kabiro.touch_read_version(${params.projectID}::uuid, 'agents', ${params.projectID}::uuid), kabiro.touch_read_version(${params.projectID}::uuid, 'review', ${ticketId}::uuid)`;
  });

  return { ticketId, changeId, branch, commitSha };
}
