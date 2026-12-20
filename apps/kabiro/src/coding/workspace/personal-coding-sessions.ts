import type { FormField } from "@opencode/client";
import { and, desc, eq, sql as query } from "drizzle-orm";
import { z } from "zod";
import { bindAttachmentReferencesIn } from "#db/attachment-binding";
import type { createDatabase } from "#db/client";
import {
  changeInvalidationEvents,
  notifyInvalidation,
  notifyPersonalWorkspaceInvalidation,
  ticketInvalidationEvents,
} from "#db/invalidation";
import {
  change,
  developmentWorkspace,
  project as projectTable,
  ticket,
  ticketRevision,
  workspaceCodingSession,
} from "#db/schema";
import { requirementDigest } from "#domain/digests";
import { canonicalRequirementContent } from "#domain/requirement";
import {
  type createOpenCodeClient,
  ensureNativeOpenCodeSession,
  extractOpenCodeMessageContent,
  type RawOpenCodeMessage,
} from "../../agents/agent/api";
import {
  codingReasoningIn,
  type createModelSettingsController,
  readRoleConnectionReference,
} from "../../agents/models/api";
import { resolveAuthorizedWorkspaceIn } from "../../platform/access/workspace";
import { CommandError } from "../../shared/command-error";
import { resolveRepositoryRevision } from "../runtime/api";
import type {
  PersonalCodingDirtyFile,
  PersonalCodingFormField,
  PersonalCodingMessage,
  PersonalCodingPendingForm,
} from "./contracts";
import type { createPersonalGit } from "./personal-git";

type Database = ReturnType<typeof createDatabase>;
type OpenCodeClient = ReturnType<typeof createOpenCodeClient>;
type PersonalGit = ReturnType<typeof createPersonalGit>;

export const personalCodingPromptInput = z.strictObject({
  text: z.string().trim().min(1).max(32_000),
  mode: z.enum(["build", "plan"]).default("build"),
  sessionId: z.uuid().optional(),
  delivery: z.enum(["steer", "queue"]).optional(),
});
export const personalCodingViewInput = z.strictObject({ sessionId: z.uuid().optional() });
export const personalCodingShipInput = z.strictObject({
  title: z.string().trim().min(1).max(180).optional(),
});
export const personalCodingFormReplyInput = z.object({
  sessionId: z.string().min(1).optional(),
  formID: z.string().min(1),
  answer: z.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.array(z.string())])),
});
export const personalCodingFormCancelInput = z.object({
  sessionId: z.string().min(1).optional(),
  formID: z.string().min(1),
  message: z.string().max(400).optional(),
});

export const newSessionID = () => `ses_${crypto.randomUUID().replaceAll("-", "")}`;
export const newPromptID = () => `msg_${crypto.randomUUID().replaceAll("-", "")}`;

function mapFormField(field: FormField): PersonalCodingFormField | null {
  if (field.type === "external" || field.hidden) return null;
  const options =
    "options" in field && field.options
      ? field.options.map(({ value, label, description }) => ({
          value,
          label,
          ...(description !== undefined ? { description } : {}),
        }))
      : undefined;
  const defaultVal =
    field.type === "number" || field.type === "integer"
      ? typeof field.default === "number" && Number.isFinite(field.default)
        ? field.default
        : undefined
      : Array.isArray(field.default)
        ? [...field.default]
        : field.default;
  return {
    key: field.key,
    type: field.type,
    ...(field.title !== undefined ? { title: field.title } : {}),
    ...(field.description !== undefined ? { description: field.description } : {}),
    ...(field.required !== undefined ? { required: field.required } : {}),
    ...(options !== undefined ? { options } : {}),
    ...(defaultVal !== undefined ? { default: defaultVal } : {}),
    ...("placeholder" in field && field.placeholder !== undefined
      ? { placeholder: field.placeholder }
      : {}),
    ...("custom" in field && field.custom !== undefined ? { custom: field.custom } : {}),
  } as PersonalCodingFormField;
}

export async function readPendingForm(
  client: OpenCodeClient,
  opencodeSessionID: string,
): Promise<PersonalCodingPendingForm | null> {
  try {
    const forms = await client.session.form.list(
      { sessionID: opencodeSessionID },
      { signal: AbortSignal.timeout(3_000) },
    );
    for (const form of forms) {
      const fields = form.fields
        .map(mapFormField)
        .filter((f): f is PersonalCodingFormField => f !== null);
      if (fields.length)
        return { id: form.id, sessionId: form.sessionID, title: form.title, fields };
    }
    return null;
  } catch {
    return null;
  }
}

export const notifyPersonalCoding = (
  database: Database,
  projectId: string,
  workspaceId: string,
  userId: string,
) =>
  notifyInvalidation(database.db, {
    projectId,
    scope: "personal-coding",
    resourceId: workspaceId,
    audience: userId,
  });

export async function readOpenCodeSessionLive(
  client: OpenCodeClient,
  opencodeSessionID: string,
  fallbackState: "idle" | "working" | "failed",
  fallbackCheckpoint: string | null,
): Promise<{
  state: "idle" | "working" | "failed";
  messages: PersonalCodingMessage[];
  checkpoint: string | null;
}> {
  try {
    const [listed, active] = await Promise.all([
      client.message.list(
        { sessionID: opencodeSessionID, limit: 80, order: "desc" },
        { signal: AbortSignal.timeout(5_000) },
      ),
      client.session.active({ signal: AbortSignal.timeout(3_000) }).catch(() => null),
    ]);
    const messages = (listed.data as unknown as ReadonlyArray<RawOpenCodeMessage>)
      .flatMap((item): PersonalCodingMessage[] => {
        const ex = extractOpenCodeMessageContent(item);
        if (!ex) return [];
        const tools = ex.tools.map((tool) => ({
          name: tool.name,
          status: tool.status,
          ...(tool.filePath ? { title: tool.filePath, filePath: tool.filePath } : {}),
        }));
        const rawText = ex.textParts.join("\n").trim();
        const text =
          ex.role === "user" ? rawText : rawText || (ex.errorText ? `Error: ${ex.errorText}` : "");
        return !text && !tools.length
          ? []
          : [
              {
                id: item.id,
                role: ex.role === "user" ? "user" : "assistant",
                text,
                tools,
                createdAt: item.time?.created ?? Date.now(),
              },
            ];
      })
      .sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0))
      .slice(-50);
    return {
      state:
        active === null
          ? fallbackState
          : active[opencodeSessionID]
            ? "working"
            : fallbackState === "failed"
              ? "failed"
              : "idle",
      messages,
      checkpoint: [...messages].reverse().find((m) => m.role === "user")?.id ?? fallbackCheckpoint,
    };
  } catch {
    return { state: fallbackState, messages: [], checkpoint: fallbackCheckpoint };
  }
}

export const deriveSessionTitle = (text: string) => {
  const clean = text.replace(/\s+/g, " ").trim();
  return clean.length > 56 ? `${clean.slice(0, 55)}…` : clean || "Session";
};

export const parseDirtyFiles = (
  files: ReadonlyArray<{ path: string; status: string }>,
): PersonalCodingDirtyFile[] =>
  files.slice(0, 80).map(({ path, status: s }) => ({
    path,
    status: s.includes("?")
      ? "untracked"
      : s.includes("A")
        ? "added"
        : s.includes("D")
          ? "deleted"
          : "modified",
  }));

export async function resolvePersonalWorkspace(
  database: Database,
  workspaceID: string,
  userID: string,
) {
  const row = await resolveAuthorizedWorkspaceIn(
    database.db,
    { workspaceID, userID },
    { kind: "personal", attempt: "latest", notFoundMessage: "Personal workspace not found" },
  );
  const stopped = row.attemptState === "stopped";
  return {
    workspaceID: row.workspaceID,
    projectID: row.projectID,
    attemptID: stopped ? null : row.attemptID,
    attemptState: stopped ? null : row.attemptState,
  };
}

export const loadPersonalSessions = (database: Database, workspaceID: string) =>
  database.db
    .select({
      id: workspaceCodingSession.id,
      workspaceId: workspaceCodingSession.workspaceId,
      title: workspaceCodingSession.title,
      opencodeSessionId: workspaceCodingSession.opencodeSessionId,
      activePromptId: workspaceCodingSession.activePromptId,
      state: workspaceCodingSession.state,
      lastError: workspaceCodingSession.lastError,
      lastCheckpointTree: workspaceCodingSession.lastCheckpointTree,
      updatedAt: workspaceCodingSession.updatedAt,
    })
    .from(workspaceCodingSession)
    .where(eq(workspaceCodingSession.workspaceId, workspaceID))
    .orderBy(desc(workspaceCodingSession.updatedAt))
    .limit(20);

export async function resolveCodingModel(
  database: Database,
  modelSettings: ReturnType<typeof createModelSettingsController>,
  projectID: string,
  userID: string,
) {
  const [modelId, modelConnection, codingReasoning] = await Promise.all([
    modelSettings.resolve("build", database.db, { projectID, userID, personal: true }),
    readRoleConnectionReference(database.db, "build").then((r) => r ?? null),
    codingReasoningIn(database.db),
  ]);
  const resolved = { modelId, modelConnection, codingReasoning };
  if (!resolved.modelConnection)
    throw new CommandError(
      "unavailable",
      "No Coding model is configured. Configure a Coding model in Settings → Models before continuing.",
    );
  return { ...resolved, modelConnection: resolved.modelConnection };
}

export async function resolveOpenCodeModelID(
  client: OpenCodeClient,
  resolvedModelId: string,
  signal: AbortSignal = AbortSignal.timeout(4_000),
): Promise<string> {
  try {
    const models = (await client.model.list(undefined, { signal })).data.filter(
      (m) => m.providerID === "kabiro",
    );
    return models.some((m) => m.id === resolvedModelId)
      ? resolvedModelId
      : (models[0]?.id ?? "kabiro-coding-model");
  } catch {
    return "kabiro-coding-model";
  }
}

const PLAN_MODE_PERMISSIONS = [
  ...["read", "glob", "grep", "list", "question"].map((action) => ({
    action,
    resource: "*",
    effect: "allow" as const,
  })),
  { action: "*", resource: "*", effect: "deny" as const },
];

export const sessionPermissionsForMode = (mode: "build" | "plan") =>
  mode === "plan"
    ? PLAN_MODE_PERMISSIONS
    : [{ action: "*", resource: "*", effect: "allow" as const }];

export const ensureOpenCodeSession = (
  client: OpenCodeClient,
  o: {
    sessionID: string;
    title: string;
    location: { directory: string };
    modelID: string;
    mode: "build" | "plan";
  },
) =>
  ensureNativeOpenCodeSession(client, {
    sessionID: o.sessionID,
    title: o.title,
    location: o.location,
    modelID: o.modelID,
    permissions: sessionPermissionsForMode(o.mode),
  });

export async function upsertCodingSession(
  database: Database,
  p: {
    existing: boolean;
    rowID: string;
    workspaceID: string;
    title: string;
    attemptID: string;
    sessionID: string;
    promptID: string;
    modelId: string;
    codingReasoning?: string | null | undefined;
    modelConnection: { connectionID: string; version: number };
  },
) {
  const fields = {
    runtimeAttemptId: p.attemptID,
    opencodeSessionId: p.sessionID,
    title: p.title,
    state: "working" as const,
    activePromptId: p.promptID,
    modelId: p.modelId,
    codingReasoning: p.codingReasoning ?? "medium",
    modelConnection: p.modelConnection,
    lastError: null,
    lastCheckpointTree: p.promptID,
  };
  if (p.existing)
    await database.db
      .update(workspaceCodingSession)
      .set({ ...fields, updatedAt: query`now()` })
      .where(eq(workspaceCodingSession.id, p.rowID));
  else
    await database.db
      .insert(workspaceCodingSession)
      .values({ id: p.rowID, workspaceId: p.workspaceID, ...fields });
  await notifyPersonalWorkspaceInvalidation(database.db, { workspaceId: p.workspaceID });
}

export async function readPersonalGitStatus(git: PersonalGit, workspaceID: string, userID: string) {
  const raw = await git
    .read(workspaceID, userID, undefined, { skipEnrich: true })
    .catch(() => null);
  return raw && "files" in raw ? raw : null;
}

export type ShippedWorkspaceRecord = Record<
  | "projectID"
  | "userID"
  | "title"
  | "branch"
  | "baseSha"
  | "ticketId"
  | "revisionId"
  | "changeId"
  | "canonicalSpec"
  | "contentDigest",
  string
>;

async function persistShippedWorkspace(database: Database, r: ShippedWorkspaceRecord) {
  await database.db.transaction(async (tx) => {
    const [proj] = await tx
      .select({ slug: projectTable.slug })
      .from(projectTable)
      .where(eq(projectTable.id, r.projectID))
      .limit(1);
    const now = new Date();
    const description = `Live Workspace change on branch \`${r.branch}\` (${proj?.slug ?? "project"}).`;
    const baseRow = { projectId: r.projectID, createdBy: r.userID, createdAt: now };
    await tx.insert(ticket).values({
      ...baseRow,
      id: r.ticketId,
      title: r.title,
      description,
      state: "ready",
      updatedAt: now,
    });
    await bindAttachmentReferencesIn(tx, {
      projectId: r.projectID,
      actorId: r.userID,
      content: description,
      shared: true,
    });
    await tx.insert(ticketRevision).values({
      id: r.revisionId,
      ticketId: r.ticketId,
      kind: "requirement",
      ordinal: 1,
      canonicalContent: r.canonicalSpec,
      contentDigest: r.contentDigest,
      createdBy: r.userID,
      createdAt: now,
    });
    await bindAttachmentReferencesIn(tx, {
      projectId: r.projectID,
      actorId: r.userID,
      content: r.canonicalSpec,
      shared: true,
    });
    await tx
      .update(ticket)
      .set({
        approvedRequirementRevisionId: r.revisionId,
        requirementApprovedBy: r.userID,
        requirementApprovedAt: now,
      })
      .where(eq(ticket.id, r.ticketId));
    await tx.insert(change).values({
      ...baseRow,
      id: r.changeId,
      ticketId: r.ticketId,
      approvedRequirementRevisionId: r.revisionId,
      branchName: r.branch,
      baseSha: r.baseSha,
      state: "active",
    });
    await notifyInvalidation(tx, [
      ...ticketInvalidationEvents({
        projectId: r.projectID,
        ticketId: r.ticketId,
        planning: true,
        conversation: true,
      }),
      ...changeInvalidationEvents({
        projectId: r.projectID,
        changeId: r.changeId,
        ticketId: r.ticketId,
      }),
      { projectId: r.projectID, scope: "review", resourceId: r.ticketId },
      { projectId: r.projectID, scope: "system" },
    ]);
  });
}

async function readProjectBaseSha(
  database: Database,
  workspaceID: string,
  projectID: string,
  commitSha: string,
): Promise<string | null> {
  if (!database?.db || typeof database.db.select !== "function") return null;
  try {
    const [row] = await database.db
      .select({
        sourceRevision: developmentWorkspace.sourceRevision,
        repositoryUrl: projectTable.repositoryUrl,
        defaultBranch: projectTable.defaultBranch,
      })
      .from(developmentWorkspace)
      .innerJoin(projectTable, eq(projectTable.id, developmentWorkspace.projectId))
      .where(
        and(
          eq(developmentWorkspace.id, workspaceID),
          eq(developmentWorkspace.projectId, projectID),
        ),
      )
      .limit(1);
    if (!row) return null;
    const originHead = await resolveRepositoryRevision(row.repositoryUrl, row.defaultBranch).catch(
      () => null,
    );
    return originHead && originHead !== commitSha
      ? originHead
      : row.sourceRevision && row.sourceRevision !== commitSha
        ? row.sourceRevision
        : null;
  } catch {
    return null;
  }
}

async function resolveShipBaseSha(
  database: Database,
  workspaceID: string,
  projectID: string,
  status: NonNullable<Awaited<ReturnType<typeof readPersonalGitStatus>>>,
  commitSha: string,
  onDefaultBranch: boolean,
): Promise<string> {
  if (status.files.length > 0 && status.head && status.head !== commitSha) return status.head;
  if (status.baseSha && status.baseSha !== commitSha) return status.baseSha;
  if (status.files.length === 0 && !onDefaultBranch && (status.commits?.length ?? 0) > 0) {
    const projectBase = await readProjectBaseSha(database, workspaceID, projectID, commitSha);
    if (projectBase) return projectBase;
    const ancestor = [...(status.commits ?? [])]
      .reverse()
      .find((c) => c.sha && c.sha !== commitSha);
    if (ancestor) return ancestor.sha;
  }
  return status.head || commitSha;
}

export async function shipWorkspaceToReview(
  database: Database,
  git: PersonalGit,
  params: {
    userID: string;
    workspaceID: string;
    projectID: string;
    requestedTitle?: string | undefined;
  },
  persist: (record: ShippedWorkspaceRecord) => Promise<void> = (record) =>
    persistShippedWorkspace(database, record),
): Promise<{ ticketId: string; changeId: string; branch: string; commitSha: string }> {
  const status = await readPersonalGitStatus(git, params.workspaceID, params.userID);
  if (!status) throw new CommandError("unavailable", "Could not read Git status from workspace.");
  const onDefaultBranch =
    !status.branch ||
    status.branch === status.defaultBranch ||
    status.branch === "main" ||
    status.branch === "master";
  if (status.files.length === 0 && (onDefaultBranch || (status.commits?.length ?? 0) === 0))
    throw new CommandError("conflict", "There are no workspace changes to ship.");
  const fileSummary =
    status.files
      .slice(0, 2)
      .map((c) => c.path)
      .join(", ") || status.branch;
  const title = params.requestedTitle?.trim() || `Workspace: update ${fileSummary}`.slice(0, 180);
  const headOpt = status.head ? { expectedHead: status.head } : {};
  const mutateGit = (
    action: Parameters<PersonalGit["mutate"]>[2],
    payload: Record<string, unknown>,
  ) =>
    git.mutate(params.workspaceID, params.userID, action, {
      commandID: crypto.randomUUID(),
      skipEnrich: true,
      ...payload,
    });
  const branch = `kabiro/change-${crypto.randomUUID().replaceAll("-", "").slice(0, 12)}`;
  await mutateGit("branch-create", { targetBranch: branch, ...headOpt });
  let committedHead = status.head;
  if (status.files.length > 0) {
    await mutateGit("stage", headOpt);
    const committed = (await mutateGit("commit", { message: title, ...headOpt })) as
      | { head?: string }
      | undefined;
    committedHead =
      committed?.head ||
      (await readPersonalGitStatus(git, params.workspaceID, params.userID))?.head ||
      status.head;
  }
  const commitSha = committedHead || "0".repeat(40);
  await mutateGit("push", committedHead ? { expectedHead: committedHead } : {});
  const baseSha = await resolveShipBaseSha(
    database,
    params.workspaceID,
    params.projectID,
    status,
    commitSha,
    onDefaultBranch,
  );
  const changed = status.files.slice(0, 30).map((c) => c.path);
  const canonicalSpec = canonicalRequirementContent({
    summary: [
      `${title} — shipped directly from Workspace live workspace on branch \`${branch}\`.`,
      ...(changed.length > 0 ? ["", "Changed files:", ...changed.map((f) => `- \`${f}\``)] : []),
    ].join("\n"),
    acceptanceCriteria: [
      changed.length > 0
        ? `All ${status.files.length} workspace file change(s) (${changed.slice(0, 3).join(", ")}${status.files.length > 3 ? ", …" : ""}) are committed on branch ${branch} and pass Verification checks.`
        : `All commits on branch ${branch} pass Verification checks and Candidate Review.`,
      "Candidate Review confirms the changes match the intended workspace update without unintended regressions.",
    ],
    nonGoals: [],
  });
  const [ticketId, changeId] = [crypto.randomUUID(), crypto.randomUUID()];
  await persist({
    projectID: params.projectID,
    userID: params.userID,
    title,
    branch,
    baseSha,
    ticketId,
    revisionId: crypto.randomUUID(),
    changeId,
    canonicalSpec,
    contentDigest: requirementDigest(canonicalSpec),
  });
  return { ticketId, changeId, branch, commitSha };
}
