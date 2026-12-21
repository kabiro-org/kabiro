import { desc, eq, sql as query } from "drizzle-orm";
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
  project as projectTable,
  ticket,
  ticketRevision,
  workspaceCodingSession,
} from "#db/schema";
import { requirementDigest } from "#domain/digests";
import { canonicalRequirementContent } from "#domain/requirement";
import {
  createAttemptOpenCodeClient,
  ensureNativeOpenCodeSession,
  extractOpenCodeMessageContent,
  type RawOpenCodeMessage,
  readOpenCodeWorkspace,
} from "../../agents/agent/api";
import {
  codingReasoningIn,
  createModelSettingsController,
  readRoleConnectionReference,
} from "../../agents/models/api";
import { resolveAuthorizedWorkspaceIn } from "../../platform/access/workspace";
import { createRecordedOpenCodeUsage } from "../../platform/usage/api";
import { CommandError } from "../../shared/command-error";
import type { RuntimeHub } from "../runtime/api";
import { isRuntimeStartingState } from "../runtime/contracts";
import type {
  PersonalCodingDirtyFile,
  PersonalCodingFormField,
  PersonalCodingMessage,
  PersonalCodingPendingForm,
  PersonalCodingView,
} from "./contracts";
import { createPersonalGit } from "./personal-git";

export type { PersonalCodingView } from "./contracts";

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

type Database = ReturnType<typeof createDatabase>;
type OpenCodeClient = ReturnType<typeof createAttemptOpenCodeClient>;
type PersonalGit = ReturnType<typeof createPersonalGit>;
type ViewInput = z.input<typeof personalCodingViewInput>;

export const sessionPermissionsForMode = (mode: "build" | "plan") =>
  mode === "plan"
    ? [
        ...["read", "glob", "grep", "list", "question"].map((action) => ({
          action,
          resource: "*",
          effect: "allow" as const,
        })),
        { action: "*", resource: "*", effect: "deny" as const },
      ]
    : [{ action: "*", resource: "*", effect: "allow" as const }];

export const offlineWorkspaceState = (state: string | null) =>
  isRuntimeStartingState(state) || state === "ready"
    ? ("waking" as const)
    : state === "failed"
      ? ("failed" as const)
      : ("stopped" as const);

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

export async function readPendingForm(
  client: OpenCodeClient,
  sessionID: string,
): Promise<PersonalCodingPendingForm | null> {
  try {
    for (const form of await client.session.form.list(
      { sessionID },
      { signal: AbortSignal.timeout(3_000) },
    )) {
      const fields = form.fields
        .filter((f) => f.type !== "external" && !f.hidden)
        .map((f): PersonalCodingFormField => {
          const out = { ...(f as unknown as PersonalCodingFormField) };
          if (
            (f.type === "number" || f.type === "integer") &&
            !(typeof f.default === "number" && Number.isFinite(f.default))
          )
            delete out.default;
          return out;
        });
      if (fields.length)
        return { id: form.id, sessionId: form.sessionID, title: form.title, fields };
    }
  } catch {}
  return null;
}

async function readLiveSession(
  client: OpenCodeClient,
  sessionID: string,
  fallbackState: "idle" | "working" | "failed",
  fallbackCheckpoint: string | null,
) {
  try {
    const [listed, active] = await Promise.all([
      client.message.list(
        { sessionID, limit: 80, order: "desc" },
        { signal: AbortSignal.timeout(5_000) },
      ),
      client.session.active({ signal: AbortSignal.timeout(3_000) }).catch(() => null),
    ]);
    const messages = (listed.data as unknown as ReadonlyArray<RawOpenCodeMessage>)
      .flatMap((item): PersonalCodingMessage[] => {
        const ex = extractOpenCodeMessageContent(item);
        if (!ex) return [];
        const tools = ex.tools.map((t) => {
          const inp =
            t.input && typeof t.input === "object" ? (t.input as Record<string, unknown>) : null;
          const filePath =
            (typeof inp?.["filePath"] === "string" && inp["filePath"]) ||
            (typeof inp?.["path"] === "string" && inp["path"]) ||
            undefined;
          return {
            name: t.name,
            status: t.status,
            ...(filePath ? { title: filePath, filePath } : {}),
          };
        });
        const raw = ex.textParts.join("\n").trim();
        const text =
          ex.role === "user" ? raw : raw || (ex.errorText ? `Error: ${ex.errorText}` : "");
        return text || tools.length
          ? [
              {
                id: item.id,
                role: ex.role === "user" ? "user" : "assistant",
                text,
                tools,
                createdAt: item.time?.created ?? Date.now(),
              },
            ]
          : [];
      })
      .sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0))
      .slice(-50);
    const state =
      active === null
        ? fallbackState
        : active[sessionID]
          ? ("working" as const)
          : fallbackState === "failed"
            ? ("failed" as const)
            : ("idle" as const);
    return {
      state,
      messages,
      checkpoint: [...messages].reverse().find((m) => m.role === "user")?.id ?? fallbackCheckpoint,
    };
  } catch {
    return {
      state: fallbackState,
      messages: [] as PersonalCodingMessage[],
      checkpoint: fallbackCheckpoint,
    };
  }
}

export type ShippedWorkspaceRecord = {
  projectID: string;
  userID: string;
  title: string;
  branch: string;
  baseSha: string;
  commitSha: string;
  ticketId: string;
  revisionId: string;
  changeId: string;
  canonicalSpec: string;
  contentDigest: string;
};

async function persistShippedRecord(database: Database, record: ShippedWorkspaceRecord) {
  await database.db.transaction(async (tx) => {
    const [proj] = await tx
      .select({ slug: projectTable.slug })
      .from(projectTable)
      .where(eq(projectTable.id, record.projectID))
      .limit(1);
    const now = new Date();
    const description = `Live Workspace change on branch \`${record.branch}\` (${proj?.slug ?? "project"}).`;
    await tx.insert(ticket).values({
      id: record.ticketId,
      projectId: record.projectID,
      title: record.title,
      description,
      currentContent: record.canonicalSpec,
      state: "ready",
      branchName: record.branch,
      baseSha: record.baseSha,
      headSha: record.commitSha,
      deliveryState: "verifying",
      createdBy: record.userID,
      createdAt: now,
      updatedAt: now,
    });
    await tx.insert(ticketRevision).values({
      id: record.revisionId,
      ticketId: record.ticketId,
      kind: "requirement",
      ordinal: 1,
      canonicalContent: record.canonicalSpec,
      contentDigest: record.contentDigest,
      meta: { title: record.title, description },
      createdBy: record.userID,
      createdAt: now,
    });
    for (const content of [description, record.canonicalSpec])
      await bindAttachmentReferencesIn(tx, {
        projectId: record.projectID,
        actorId: record.userID,
        content,
        shared: true,
      });
    await tx
      .update(ticket)
      .set({
        approvedRequirementRevisionId: record.revisionId,
        requirementApprovedBy: record.userID,
        requirementApprovedAt: now,
      })
      .where(eq(ticket.id, record.ticketId));
    await notifyInvalidation(tx, [
      ...ticketInvalidationEvents({
        projectId: record.projectID,
        ticketId: record.ticketId,
        planning: true,
        conversation: true,
      }),
      ...changeInvalidationEvents({
        projectId: record.projectID,
        changeId: record.ticketId,
        ticketId: record.ticketId,
      }),
      { projectId: record.projectID, scope: "review", resourceId: record.ticketId },
      { projectId: record.projectID, scope: "system" },
    ]);
  });
}

async function ensureSession(
  client: OpenCodeClient,
  opts: {
    hasSession: boolean;
    sessionID: string;
    title: string;
    modelId: string;
    mode: "build" | "plan";
  },
) {
  const sig = AbortSignal.timeout(30_000);
  const perms = sessionPermissionsForMode(opts.mode);
  const updated = opts.hasSession
    ? await client.session
        .update({ sessionID: opts.sessionID, permissions: perms }, { signal: sig })
        .then(
          () => true,
          () => false,
        )
    : false;
  if (updated) return;
  const [wsLoc, ocModel] = await Promise.all([
    readOpenCodeWorkspace(client, sig).then(
      (w) => w.location,
      () => null,
    ),
    client.model.list(undefined, { signal: sig }).then(
      (r) => {
        const m = r.data.filter((i) => i.providerID === "kabiro");
        return m.some((i) => i.id === opts.modelId)
          ? opts.modelId
          : (m[0]?.id ?? "kabiro-coding-model");
      },
      () => "kabiro-coding-model",
    ),
  ]);
  if (!wsLoc)
    throw new CommandError(
      "unavailable",
      "Coding Agent is starting in your Personal Workspace. Retry in a moment.",
    );
  await ensureNativeOpenCodeSession(client, {
    sessionID: opts.sessionID,
    title: opts.title,
    location: wsLoc,
    modelID: ocModel,
    permissions: perms,
  });
}

function resolveBaseSha(
  status: {
    files: readonly unknown[];
    head?: string | undefined;
    baseSha?: string | undefined;
    commits?: ReadonlyArray<{ sha: string }> | undefined;
  },
  commitSha: string,
): string {
  if (status.files.length > 0 && status.head && status.head !== commitSha) return status.head;
  if (status.baseSha && status.baseSha !== commitSha) return status.baseSha;
  const ancestor = [...(status.commits ?? [])].reverse().find((c) => c.sha && c.sha !== commitSha);
  return ancestor?.sha ?? status.head ?? commitSha;
}

function buildShipSpec(title: string, branch: string, files: ReadonlyArray<{ path: string }>) {
  const changed = files.slice(0, 30).map((c) => c.path);
  return canonicalRequirementContent({
    summary: [
      `${title} — shipped directly from Workspace live workspace on branch \`${branch}\`.`,
      ...(changed.length ? ["", "Changed files:", ...changed.map((f) => `- \`${f}\``)] : []),
    ].join("\n"),
    acceptanceCriteria: [
      changed.length
        ? `All ${files.length} workspace file change(s) (${changed.slice(0, 3).join(", ")}${files.length > 3 ? ", …" : ""}) are committed on branch ${branch} and pass Verification checks.`
        : `All commits on branch ${branch} pass Verification checks and Candidate Review.`,
      "Candidate Review confirms the changes match the intended workspace update without unintended regressions.",
    ],
    nonGoals: [],
  });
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
  persist?: (record: ShippedWorkspaceRecord) => Promise<void>,
): Promise<{ ticketId: string; changeId: string; branch: string; commitSha: string }> {
  const raw = await git
    .read(params.workspaceID, params.userID, undefined, { skipEnrich: true })
    .catch(() => null);
  const status = raw && "files" in raw ? raw : null;
  if (!status) throw new CommandError("unavailable", "Could not read Git status from workspace.");
  const onDefault =
    !status.branch ||
    status.branch === status.defaultBranch ||
    status.branch === "main" ||
    status.branch === "master";
  if (status.files.length === 0 && (onDefault || (status.commits?.length ?? 0) === 0))
    throw new CommandError("conflict", "There are no workspace changes to ship.");
  const title =
    params.requestedTitle?.trim() ||
    `Workspace: update ${
      status.files
        .slice(0, 2)
        .map((c) => c.path)
        .join(", ") || status.branch
    }`.slice(0, 180);
  const headOpt = status.head ? { expectedHead: status.head } : {};
  const mutate = (action: Parameters<PersonalGit["mutate"]>[2], payload: Record<string, unknown>) =>
    git.mutate(params.workspaceID, params.userID, action, {
      commandID: crypto.randomUUID(),
      skipEnrich: true,
      ...payload,
    });
  const branch = `kabiro/change-${crypto.randomUUID().replaceAll("-", "").slice(0, 12)}`;
  await mutate("branch-create", { targetBranch: branch, ...headOpt });
  let committedHead = status.head;
  if (status.files.length > 0) {
    await mutate("stage", headOpt);
    const committed = (await mutate("commit", { message: title, ...headOpt })) as
      | { head?: string }
      | undefined;
    const after = await git
      .read(params.workspaceID, params.userID, undefined, { skipEnrich: true })
      .catch(() => null);
    committedHead =
      committed?.head || (after && "head" in after ? after.head : null) || status.head;
  }
  const commitSha = committedHead || "0".repeat(40);
  await mutate("push", committedHead ? { expectedHead: committedHead } : {});
  const baseSha = resolveBaseSha(status, commitSha);
  const canonicalSpec = buildShipSpec(title, branch, status.files);
  const ticketId = crypto.randomUUID();
  const record: ShippedWorkspaceRecord = {
    projectID: params.projectID,
    userID: params.userID,
    title,
    branch,
    baseSha,
    commitSha,
    ticketId,
    revisionId: crypto.randomUUID(),
    changeId: ticketId,
    canonicalSpec,
    contentDigest: requirementDigest(canonicalSpec),
  };
  await (persist ? persist(record) : persistShippedRecord(database, record));
  return { ticketId, changeId: ticketId, branch, commitSha };
}

export function createPersonalCoding(
  database: Database,
  hub: Pick<RuntimeHub, "connected" | "request" | "parentOperation">,
  deps?: {
    modelSettings?: ReturnType<typeof createModelSettingsController>;
    git?: ReturnType<typeof createPersonalGit>;
  },
) {
  const modelSettings = deps?.modelSettings ?? createModelSettingsController(database);
  const git = deps?.git ?? createPersonalGit(database, hub);
  const usage = createRecordedOpenCodeUsage(database);
  const clientFor = (attemptID: string) => createAttemptOpenCodeClient(hub, attemptID);
  const newId = (p: "ses" | "msg") => `${p}_${crypto.randomUUID().replaceAll("-", "")}`;

  const resolveWs = async (workspaceID: string, userID: string) => {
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
  };
  const isReady = (
    t: { attemptID: string | null; attemptState: string | null },
    requireReady = true,
  ): t is { attemptID: string; attemptState: string | null } =>
    Boolean(
      t.attemptID && (!requireReady || t.attemptState === "ready") && hub.connected(t.attemptID),
    );
  const requireReady = async (
    workspaceID: string,
    userID: string,
    requireReadyState: boolean,
    msg: string,
  ) => {
    const target = await resolveWs(workspaceID, userID);
    if (!isReady(target, requireReadyState)) throw new CommandError("unavailable", msg);
    return target;
  };
  const loadSessions = (workspaceID: string) =>
    database.db
      .select({
        id: workspaceCodingSession.id,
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
  const pick = <T extends { id: string; opencodeSessionId: string }>(
    rows: readonly T[],
    id?: string,
    matchOC = false,
  ) =>
    !id
      ? rows[0]
      : (rows.find((s) => s.id === id || (matchOC && s.opencodeSessionId === id)) ?? rows[0]);
  const mapSummaries = (
    rows: ReadonlyArray<{
      id: string;
      title: string;
      state: "idle" | "working" | "failed";
      updatedAt: Date;
    }>,
  ) =>
    rows.map((s) => ({
      id: s.id,
      title: s.title || "New session",
      state: s.state,
      updatedAt: s.updatedAt.toISOString(),
    }));
  const readGit = async (workspaceID: string, userID: string) => {
    const raw = await git
      .read(workspaceID, userID, undefined, { skipEnrich: true })
      .catch(() => null);
    return raw && "files" in raw ? raw : null;
  };
  const updateSession = (id: string, values: Partial<typeof workspaceCodingSession.$inferInsert>) =>
    database.db
      .update(workspaceCodingSession)
      .set({ ...values, updatedAt: query`now()` })
      .where(eq(workspaceCodingSession.id, id));
  const notifyCoding = (projectId: string, workspaceId: string, userId: string) =>
    notifyInvalidation(database.db, {
      projectId,
      scope: "personal-coding",
      resourceId: workspaceId,
      audience: userId,
    });

  async function readView(
    userID: string,
    workspaceID: string,
    raw?: ViewInput,
  ): Promise<PersonalCodingView> {
    const options = personalCodingViewInput.parse(raw ?? {});
    const target = await resolveWs(workspaceID, userID);
    const sessions = await loadSessions(workspaceID);
    const active = pick(sessions, options.sessionId);
    const base = {
      workspaceID,
      sessionId: active?.id ?? null,
      sessionTitle: active?.title || "",
      sessions: mapSummaries(sessions),
      lastError: active?.lastError ?? null,
    };
    if (!isReady(target, true))
      return {
        ...base,
        available: false,
        workspaceState: offlineWorkspaceState(target.attemptState),
        state: active?.state ?? "idle",
        messages: [],
        pendingForm: null,
        dirtyFiles: [],
        branch: null,
        canUndoLast: Boolean(active?.lastCheckpointTree),
      };
    const client = clientFor(target.attemptID);
    const [live, gitStatus, pendingForm] = await Promise.all([
      active
        ? readLiveSession(client, active.opencodeSessionId, active.state, active.lastCheckpointTree)
        : Promise.resolve({ state: "idle" as const, messages: [], checkpoint: null }),
      readGit(workspaceID, userID),
      active ? readPendingForm(client, active.opencodeSessionId) : Promise.resolve(null),
    ]);
    return {
      ...base,
      available: true,
      workspaceState: "ready",
      state: live.state,
      messages: live.messages,
      pendingForm,
      dirtyFiles: gitStatus ? parseDirtyFiles(gitStatus.files) : [],
      branch: gitStatus?.branch ?? null,
      canUndoLast: Boolean(live.checkpoint),
    };
  }

  const notifyAndRead = async (
    userID: string,
    workspaceID: string,
    projectID: string,
    sessionId?: string,
  ) => {
    await notifyCoding(projectID, workspaceID, userID);
    return readView(userID, workspaceID, sessionId ? { sessionId } : {});
  };

  async function submitForm(
    userID: string,
    workspaceID: string,
    action:
      | { kind: "reply"; input: z.infer<typeof personalCodingFormReplyInput> }
      | { kind: "cancel"; input: z.infer<typeof personalCodingFormCancelInput> },
  ): Promise<PersonalCodingView> {
    const target = await requireReady(
      workspaceID,
      userID,
      true,
      `Workspace must be awake to ${action.kind === "reply" ? "answer" : "dismiss"} this question.`,
    );
    const session = pick(await loadSessions(workspaceID), action.input.sessionId, true);
    if (!session) throw new CommandError("not-found", "Coding session not found.");
    const form = clientFor(target.attemptID).session.form;
    const signal = AbortSignal.timeout(10_000);
    if (action.kind === "reply")
      await form.reply(
        {
          sessionID: session.opencodeSessionId,
          formID: action.input.formID,
          answer: action.input.answer,
        },
        { signal },
      );
    else
      await form.cancel(
        {
          sessionID: session.opencodeSessionId,
          formID: action.input.formID,
          ...(action.input.message !== undefined ? { message: action.input.message } : {}),
        },
        { signal },
      );
    await updateSession(session.id, { state: "working", lastError: null });
    return notifyAndRead(userID, workspaceID, target.projectID, session.id);
  }

  return {
    async listSessions(userID: string, workspaceID: string) {
      await resolveWs(workspaceID, userID);
      return mapSummaries(await loadSessions(workspaceID));
    },
    view: readView,
    async prompt(
      userID: string,
      workspaceID: string,
      raw: z.input<typeof personalCodingPromptInput>,
    ): Promise<PersonalCodingView> {
      const input = personalCodingPromptInput.parse(raw);
      const target = await requireReady(
        workspaceID,
        userID,
        true,
        "Workspace is waking up — please retry in a moment.",
      );
      const [modelId, modelConnection, codingReasoning, sessions] = await Promise.all([
        modelSettings.resolve("build", database.db, {
          projectID: target.projectID,
          userID,
          personal: true,
        }),
        readRoleConnectionReference(database.db, "build").then((r) => r ?? null),
        codingReasoningIn(database.db),
        loadSessions(workspaceID),
      ]);
      if (!modelConnection)
        throw new CommandError(
          "unavailable",
          "No Coding model is configured. Configure a Coding model in Settings → Models before continuing.",
        );
      const existing = pick(sessions, input.sessionId);
      const [rowID, sessionID, promptID, client] = [
        existing?.id ?? crypto.randomUUID(),
        existing?.opencodeSessionId ?? newId("ses"),
        newId("msg"),
        clientFor(target.attemptID),
      ];
      if (existing?.state === "working" && input.delivery === "steer") {
        await client.session
          .prompt(
            { sessionID, id: promptID, text: input.text, delivery: "steer", resume: true },
            { signal: AbortSignal.timeout(10_000) },
          )
          .catch((e) => {
            throw new CommandError(
              "unavailable",
              e instanceof Error ? e.message : "Could not steer coding session",
            );
          });
        return readView(userID, workspaceID, { sessionId: rowID });
      }
      await ensureSession(client, {
        hasSession: Boolean(existing?.opencodeSessionId),
        sessionID,
        title: existing?.title || "Kabiro IDE",
        modelId,
        mode: input.mode,
      });
      const clean = input.text.replace(/\s+/g, " ").trim();
      const title =
        existing?.title || (clean.length > 56 ? `${clean.slice(0, 55)}…` : clean || "Session");
      const fields = {
        opencodeSessionId: sessionID,
        title,
        state: "working" as const,
        activePromptId: promptID,
        modelId,
        codingReasoning: codingReasoning ?? "medium",
        modelConnection,
        lastError: null,
        lastCheckpointTree: promptID,
      };
      await (existing
        ? updateSession(rowID, fields)
        : database.db
            .insert(workspaceCodingSession)
            .values({ id: rowID, workspaceId: workspaceID, ...fields }));
      await notifyPersonalWorkspaceInvalidation(database.db, { workspaceId: workspaceID });
      const usageOpID = `personal:${rowID}:${promptID}`;
      await usage
        .preparePersonal({
          operationID: usageOpID,
          projectID: target.projectID,
          userID,
          modelID: modelId,
          modelConnection,
        })
        .catch(() => {});
      try {
        await client.session.prompt(
          {
            sessionID,
            id: promptID,
            text: input.text,
            delivery: input.delivery ?? "queue",
            resume: true,
          },
          { signal: AbortSignal.timeout(10_000) },
        );
      } catch (cause) {
        const message = cause instanceof Error ? cause.message : "Could not send coding prompt";
        await usage.settlePersonal(usageOpID, client, sessionID).catch(() => {});
        await updateSession(rowID, { state: "failed", activePromptId: null, lastError: message });
        await notifyCoding(target.projectID, workspaceID, userID);
        throw new CommandError("unavailable", message);
      }
      const view = await notifyAndRead(userID, workspaceID, target.projectID, rowID);
      const hasPrompt = view.messages.some((m) => m.id === promptID);
      return {
        ...view,
        state: "working",
        canUndoLast: true,
        messages: hasPrompt
          ? view.messages
          : [
              ...view.messages,
              { id: promptID, role: "user", text: input.text, tools: [], createdAt: Date.now() },
            ],
      };
    },
    replyForm: (
      userID: string,
      workspaceID: string,
      raw: z.input<typeof personalCodingFormReplyInput>,
    ) =>
      submitForm(userID, workspaceID, {
        kind: "reply",
        input: personalCodingFormReplyInput.parse(raw),
      }),
    cancelForm: (
      userID: string,
      workspaceID: string,
      raw: z.input<typeof personalCodingFormCancelInput>,
    ) =>
      submitForm(userID, workspaceID, {
        kind: "cancel",
        input: personalCodingFormCancelInput.parse(raw),
      }),
    async stop(userID: string, workspaceID: string, raw?: ViewInput): Promise<PersonalCodingView> {
      const target = await resolveWs(workspaceID, userID);
      const session = pick(
        await loadSessions(workspaceID),
        personalCodingViewInput.parse(raw ?? {}).sessionId,
      );
      if (!session) return readView(userID, workspaceID, {});
      if (isReady(target, false)) {
        const client = clientFor(target.attemptID);
        await client.session
          .interrupt(
            { sessionID: session.opencodeSessionId },
            { signal: AbortSignal.timeout(4_000) },
          )
          .catch(() => {});
        if (session.activePromptId)
          await usage
            .settlePersonal(
              `personal:${session.id}:${session.activePromptId}`,
              client,
              session.opencodeSessionId,
            )
            .catch(() => {});
      }
      await updateSession(session.id, { state: "idle", activePromptId: null });
      return notifyAndRead(userID, workspaceID, target.projectID, session.id);
    },
    async reset(userID: string, workspaceID: string): Promise<PersonalCodingView> {
      const target = await resolveWs(workspaceID, userID);
      const id = crypto.randomUUID();
      await database.db.insert(workspaceCodingSession).values({
        id,
        workspaceId: workspaceID,
        title: "",
        opencodeSessionId: newId("ses"),
        state: "idle",
      });
      return notifyAndRead(userID, workspaceID, target.projectID, id);
    },
    async undoLast(
      userID: string,
      workspaceID: string,
      raw?: ViewInput,
    ): Promise<PersonalCodingView> {
      const target = await requireReady(
        workspaceID,
        userID,
        false,
        "Workspace must be awake to undo the last turn.",
      );
      const session = pick(
        await loadSessions(workspaceID),
        personalCodingViewInput.parse(raw ?? {}).sessionId,
      );
      if (!session?.lastCheckpointTree)
        throw new CommandError("conflict", "No previous turn checkpoint is available to undo.");
      const [client, signal] = [clientFor(target.attemptID), AbortSignal.timeout(10_000)];
      await client.session.revert.stage(
        { sessionID: session.opencodeSessionId, messageID: session.lastCheckpointTree },
        { signal },
      );
      await client.session.revert.commit({ sessionID: session.opencodeSessionId }, { signal });
      await updateSession(session.id, { lastCheckpointTree: null });
      await notifyInvalidation(database.db, [{ projectId: target.projectID, scope: "system" }]);
      return notifyAndRead(userID, workspaceID, target.projectID, session.id);
    },
    async diffFile(userID: string, workspaceID: string, path: string) {
      await resolveWs(workspaceID, userID);
      return { path, diff: (await git.diff(workspaceID, userID, path)).diff };
    },
    async discard(
      userID: string,
      workspaceID: string,
      path?: string,
      raw?: ViewInput,
    ): Promise<PersonalCodingView> {
      const options = personalCodingViewInput.parse(raw ?? {});
      const target = await resolveWs(workspaceID, userID);
      const status = await readGit(workspaceID, userID);
      const items = path
        ? (status?.files.filter((i) => i.path === path) ?? [{ path, status: " M" }])
        : (status?.files ?? []);
      const staged = items
        .filter((i) => Boolean(i.status[0] && i.status[0] !== " " && i.status[0] !== "?"))
        .map((i) => i.path);
      if (staged.length)
        await git.mutate(workspaceID, userID, "unstage", {
          commandID: crypto.randomUUID(),
          ...(path ? { paths: staged } : {}),
          skipEnrich: true,
        });
      if (items.length)
        await git.mutate(workspaceID, userID, "discard", {
          commandID: crypto.randomUUID(),
          paths: items.map((i) => i.path),
          skipEnrich: true,
          ...(status?.head ? { expectedHead: status.head } : {}),
        });
      await notifyInvalidation(database.db, [{ projectId: target.projectID, scope: "system" }]);
      return notifyAndRead(userID, workspaceID, target.projectID, options.sessionId);
    },
    async shipToReview(
      userID: string,
      workspaceID: string,
      raw?: z.input<typeof personalCodingShipInput>,
    ) {
      const input = personalCodingShipInput.parse(raw ?? {});
      const target = await requireReady(
        workspaceID,
        userID,
        false,
        "Workspace must be awake to ship changes.",
      );
      return shipWorkspaceToReview(database, git, {
        userID,
        workspaceID,
        projectID: target.projectID,
        requestedTitle: input.title,
      });
    },
  };
}
