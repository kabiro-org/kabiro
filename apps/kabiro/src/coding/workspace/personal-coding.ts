import { and, desc, eq, sql as query } from "drizzle-orm";
import { z } from "zod";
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
  type createModelSettingsController,
  readRoleConnectionReference,
} from "../../agents/models/api";
import { resolveAuthorizedWorkspaceIn } from "../../platform/access/workspace";
import { createRecordedOpenCodeUsage } from "../../platform/usage/api";
import { CommandError } from "../../shared/command-error";
import type { RuntimeHub } from "../runtime/api";
import type {
  PersonalCodingDirtyFile,
  PersonalCodingFormField,
  PersonalCodingMessage,
  PersonalCodingPendingForm,
  PersonalCodingView,
} from "./contracts";
import { createPersonalGit } from "./personal-git";

export type { PersonalCodingView } from "./contracts";

const formBase = { sessionId: z.string().min(1).optional(), formID: z.string().min(1) };
const ALLOWED_IMAGE_DATA_URL = /^data:image\/(?:png|jpeg|webp|gif);base64,[A-Za-z0-9+/]+={0,2}$/;

const personalCodingImageInput = z.strictObject({
  dataUrl: z
    .string()
    .min(1)
    .max(500_000)
    .regex(
      ALLOWED_IMAGE_DATA_URL,
      "Only PNG, JPEG, WebP, or GIF base64 image data URLs are allowed",
    ),
  name: z.string().trim().min(1).max(120).optional(),
});

export const personalCodingPromptInput = z.strictObject({
  text: z.string().trim().min(1).max(32_000),
  mode: z.enum(["build", "plan"]).default("build"),
  reasoning: z.enum(["low", "medium", "high"]).optional(),
  files: z.array(z.string().trim().min(1).max(400)).max(8).optional(),
  images: z
    .array(personalCodingImageInput)
    .max(4)
    .refine(
      (imgs) => imgs.reduce((sum, img) => sum + img.dataUrl.length, 0) <= 1_600_000,
      "Total image attachments must stay under 1.6 MB",
    )
    .optional(),
  sessionId: z.uuid().optional(),
  delivery: z.enum(["steer", "queue"]).optional(),
});
export const personalCodingRevertInput = z.strictObject({
  sessionId: z.uuid().optional(),
  messageId: z.string().min(1).max(200),
});
export const personalCodingRenameInput = z.strictObject({
  sessionId: z.uuid(),
  title: z.string().trim().min(1).max(120),
});
export const personalCodingDeleteInput = z.strictObject({
  sessionId: z.uuid(),
});
export const personalCodingViewInput = z.strictObject({ sessionId: z.uuid().optional() });
export const personalCodingShipInput = z.strictObject({
  title: z.string().trim().min(1).max(180).optional(),
});
export const personalCodingFormReplyInput = z.object({
  ...formBase,
  answer: z.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.array(z.string())])),
});
export const personalCodingFormCancelInput = z.object({
  ...formBase,
  message: z.string().max(400).optional(),
});

type Database = ReturnType<typeof createDatabase>;
type OpenCodeClient = ReturnType<typeof createAttemptOpenCodeClient>;
type PersonalGit = ReturnType<typeof createPersonalGit>;
type GitAction = Parameters<PersonalGit["mutate"]>[2];
type GitStatus = NonNullable<Awaited<ReturnType<typeof readGitStatus>>>;
type SessionState = "idle" | "working" | "failed";
type ViewInput = z.output<typeof personalCodingViewInput>;
type FormReplyInput = z.output<typeof personalCodingFormReplyInput>;
type FormCancelInput = z.output<typeof personalCodingFormCancelInput>;

export type ShippedWorkspaceRecord = {
  projectID: string;
  userID: string;
  title: string;
  branch: string;
  baseSha: string;
  commitSha: string;
  ticketId: string;
  revisionId: string;
  canonicalSpec: string;
  contentDigest: string;
};

const DEFAULT_MODEL = "kabiro-coding-model";
const sig = (ms: number) => ({ signal: AbortSignal.timeout(ms) });
const errMsg = (e: unknown, fallback: string) => (e instanceof Error ? e.message : fallback);
const allow = (action: string) => ({ action, resource: "*", effect: "allow" as const });

export const sessionPermissionsForMode = (mode: "build" | "plan") =>
  mode === "plan"
    ? [
        ...["read", "glob", "grep", "list", "question"].map(allow),
        { action: "*", resource: "*", effect: "deny" as const },
      ]
    : [allow("*")];

export const offlineWorkspaceState = (state: string | null) =>
  state === "starting" || state === "ready"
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

async function readGitStatus(git: PersonalGit, wsID: string, userID: string) {
  const raw = await git.read(wsID, userID, undefined, { skipEnrich: true }).catch(() => null);
  return raw && "files" in raw ? raw : null;
}

const mutateGit = (
  git: PersonalGit,
  wsID: string,
  userID: string,
  action: GitAction,
  payload?: Record<string, unknown>,
) =>
  git.mutate(wsID, userID, action, {
    commandID: crypto.randomUUID(),
    skipEnrich: true,
    ...payload,
  });

export async function readPendingForm(
  client: OpenCodeClient,
  sessionID: string,
): Promise<PersonalCodingPendingForm | null> {
  try {
    for (const form of await client.session.form.list({ sessionID }, sig(3_000))) {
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

const capText = (raw: unknown, max = 6_000): string | undefined => {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  return trimmed.length <= max ? trimmed : `${trimmed.slice(0, max)}\n…`;
};

function toPersonalMessage(
  item: RawOpenCodeMessage,
): { msg: PersonalCodingMessage; tokens: number } | null {
  const ex = extractOpenCodeMessageContent(item);
  if (!ex) return null;
  const tools = ex.tools.map(({ name, status, filePath, content, output, metadata, error }) => {
    const contentText = content
      ?.filter((part) => part.type === "text" && typeof part.text === "string" && part.text.trim())
      .map((part) => (part.text as string).trim())
      .join("\n");
    const diff = capText(metadata?.["diff"]);
    const out = capText(contentText || output);
    const errStr =
      typeof error === "string"
        ? capText(error, 1_000)
        : error && typeof error === "object" && "message" in error
          ? capText((error as { message?: unknown }).message, 1_000)
          : undefined;
    return {
      name,
      status,
      ...(filePath ? { title: filePath, filePath } : {}),
      ...(out ? { output: out } : {}),
      ...(diff ? { diff } : {}),
      ...(errStr ? { error: errStr } : {}),
    };
  });
  const raw = ex.textParts.join("\n").trim();
  const reasoning = capText(ex.reasoningParts.join("\n\n"), 8_000);
  const text = ex.role === "user" ? raw : raw || (ex.errorText ? `Error: ${ex.errorText}` : "");
  if (!text && !tools.length && !reasoning) return null;
  return {
    msg: {
      id: item.id,
      role: ex.role === "user" ? "user" : "assistant",
      text,
      ...(reasoning ? { reasoning } : {}),
      tools,
      createdAt: item.time?.created ?? Date.now(),
    },
    tokens: ex.tokens ?? 0,
  };
}

async function readLiveSession(
  client: OpenCodeClient,
  session: { opencodeSessionId: string; state: SessionState; lastCheckpointTree: string | null },
): Promise<{
  state: SessionState;
  messages: PersonalCodingMessage[];
  checkpoint: string | null;
  contextTokens: number | null;
}> {
  const { opencodeSessionId: sessionID, state: fallback, lastCheckpointTree: fallbackCp } = session;
  try {
    const [listed, active] = await Promise.all([
      client.message.list({ sessionID, limit: 80, order: "desc" }, sig(5_000)),
      client.session.active(sig(3_000)).catch(() => null),
    ]);
    const parsed = (listed.data as unknown as ReadonlyArray<RawOpenCodeMessage>)
      .map(toPersonalMessage)
      .filter((m): m is { msg: PersonalCodingMessage; tokens: number } => Boolean(m))
      .sort((a, b) => (a.msg.createdAt ?? 0) - (b.msg.createdAt ?? 0));
    const messages = parsed.map((p) => p.msg).slice(-50);
    const latestTokens = parsed.findLast((p) => p.tokens > 0)?.tokens ?? null;
    const state: SessionState =
      active === null
        ? fallback
        : active[sessionID]
          ? "working"
          : fallback === "failed"
            ? "failed"
            : "idle";
    return {
      state,
      messages,
      checkpoint: messages.findLast((m) => m.role === "user")?.id ?? fallbackCp,
      contextTokens: latestTokens,
    };
  } catch {
    return { state: fallback, messages: [], checkpoint: fallbackCp, contextTokens: null };
  }
}

async function persistShippedRecord(database: Database, r: ShippedWorkspaceRecord) {
  await database.db.transaction(async (tx) => {
    const [proj] = await tx
      .select({ slug: projectTable.slug })
      .from(projectTable)
      .where(eq(projectTable.id, r.projectID))
      .limit(1);
    const now = new Date();
    const { projectID: projectId, ticketId } = r;
    const description = `Live Workspace change on branch \`${r.branch}\` (${proj?.slug ?? "project"}).`;
    await tx.insert(ticket).values({
      id: ticketId,
      projectId,
      title: r.title,
      description,
      currentContent: r.canonicalSpec,
      state: "ready",
      branchName: r.branch,
      baseSha: r.baseSha,
      headSha: r.commitSha,
      deliveryState: "verifying",
      createdBy: r.userID,
      createdAt: now,
      updatedAt: now,
    });
    await tx.insert(ticketRevision).values({
      id: r.revisionId,
      ticketId,
      kind: "requirement",
      ordinal: 1,
      canonicalContent: r.canonicalSpec,
      contentDigest: r.contentDigest,
      meta: { title: r.title, description },
      createdBy: r.userID,
      createdAt: now,
    });
    await tx
      .update(ticket)
      .set({
        approvedRequirementRevisionId: r.revisionId,
        requirementApprovedBy: r.userID,
        requirementApprovedAt: now,
      })
      .where(eq(ticket.id, ticketId));
    await notifyInvalidation(tx, [
      ...ticketInvalidationEvents({ projectId, ticketId, planning: true, conversation: true }),
      ...changeInvalidationEvents({ projectId, changeId: ticketId, ticketId }),
      { projectId, scope: "review", resourceId: ticketId },
      { projectId, scope: "system" },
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
  const { hasSession, sessionID, title, modelId, mode } = opts;
  const signal = AbortSignal.timeout(30_000);
  const permissions = sessionPermissionsForMode(mode);
  const updated =
    hasSession &&
    (await client.session.update({ sessionID, permissions }, { signal }).then(
      () => true,
      () => false,
    ));
  if (updated) return;
  const [location, modelID] = await Promise.all([
    readOpenCodeWorkspace(client, signal).then(
      (w) => w.location,
      () => null,
    ),
    client.model.list(undefined, { signal }).then(
      (r) => {
        const m = r.data.filter((i) => i.providerID === "kabiro");
        return m.some((i) => i.id === modelId) ? modelId : (m[0]?.id ?? DEFAULT_MODEL);
      },
      () => DEFAULT_MODEL,
    ),
  ]);
  if (!location)
    throw new CommandError(
      "unavailable",
      "Coding Agent is starting in your Personal Workspace. Retry in a moment.",
    );
  await ensureNativeOpenCodeSession(client, { sessionID, title, location, modelID, permissions });
}

function resolveBaseSha(status: GitStatus, commitSha: string): string {
  if (status.files.length > 0 && status.head && status.head !== commitSha) return status.head;
  if (status.baseSha && status.baseSha !== commitSha) return status.baseSha;
  return (
    status.commits?.findLast((c) => c.sha && c.sha !== commitSha)?.sha ?? status.head ?? commitSha
  );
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
  const { userID, workspaceID, projectID, requestedTitle } = params;
  const status = await readGitStatus(git, workspaceID, userID);
  if (!status) throw new CommandError("unavailable", "Could not read Git status from workspace.");
  const onDefault =
    !status.branch || [status.defaultBranch, "main", "master"].includes(status.branch);
  if (!status.files.length && (onDefault || !(status.commits?.length ?? 0)))
    throw new CommandError("conflict", "There are no workspace changes to ship.");
  const names = status.files
    .slice(0, 2)
    .map((c) => c.path)
    .join(", ");
  const title =
    requestedTitle?.trim() || `Workspace: update ${names || status.branch}`.slice(0, 180);
  const headOpt = status.head ? { expectedHead: status.head } : {};
  const gitOp = (action: GitAction, payload?: Record<string, unknown>) =>
    mutateGit(git, workspaceID, userID, action, payload);
  const branch = `kabiro/change-${crypto.randomUUID().replaceAll("-", "").slice(0, 12)}`;
  await gitOp("branch-create", { targetBranch: branch, ...headOpt });
  let committedHead = status.head;
  if (status.files.length) {
    await gitOp("stage", headOpt);
    const committed = (await gitOp("commit", { message: title, ...headOpt })) as
      | { head?: string }
      | undefined;
    committedHead =
      committed?.head || (await readGitStatus(git, workspaceID, userID))?.head || status.head;
  }
  const commitSha = committedHead || "0".repeat(40);
  await gitOp("push", committedHead ? { expectedHead: committedHead } : {});
  const canonicalSpec = buildShipSpec(title, branch, status.files);
  const ticketId = crypto.randomUUID();
  const record: ShippedWorkspaceRecord = {
    projectID,
    userID,
    title,
    branch,
    baseSha: resolveBaseSha(status, commitSha),
    commitSha,
    ticketId,
    revisionId: crypto.randomUUID(),
    canonicalSpec,
    contentDigest: requirementDigest(canonicalSpec),
  };
  await (persist ? persist(record) : persistShippedRecord(database, record));
  return { ticketId, changeId: ticketId, branch, commitSha };
}

export function createPersonalCoding(
  database: Database,
  hub: Pick<RuntimeHub, "connected" | "request" | "parentOperation">,
  modelSettings: ReturnType<typeof createModelSettingsController>,
) {
  const { db } = database;
  const sess = workspaceCodingSession;
  const git = createPersonalGit(database, hub);
  const usage = createRecordedOpenCodeUsage(database);
  const clientFor = (attemptID: string) => createAttemptOpenCodeClient(hub, attemptID);
  const newId = (p: "ses" | "msg") => `${p}_${crypto.randomUUID().replaceAll("-", "")}`;
  const opKey = (id: string, promptId: string) => `personal:${id}:${promptId}`;
  const settle = (id: string, promptId: string | null) =>
    promptId ? usage.settleOperation(opKey(id, promptId)).catch(() => {}) : undefined;

  const resolveWs = async (workspaceID: string, userID: string) => {
    const r = await resolveAuthorizedWorkspaceIn(
      db,
      { workspaceID, userID },
      { kind: "personal", attempt: "latest", notFoundMessage: "Personal workspace not found" },
    );
    const stopped = r.attemptState === "stopped";
    return {
      userID,
      workspaceID: r.workspaceID,
      projectID: r.projectID,
      attemptID: stopped ? null : r.attemptID,
      attemptState: stopped ? null : r.attemptState,
    };
  };
  type Target = Awaited<ReturnType<typeof resolveWs>>;
  const isReady = (t: Target, strict = true): t is Target & { attemptID: string } =>
    Boolean(t.attemptID && (!strict || t.attemptState === "ready") && hub.connected(t.attemptID));
  const requireReady = async (wsID: string, userID: string, msg: string, strict = true) => {
    const target = await resolveWs(wsID, userID);
    if (!isReady(target, strict)) throw new CommandError("unavailable", msg);
    return target;
  };
  const requireAwake = (wsID: string, userID: string, action: string, strict = false) =>
    requireReady(wsID, userID, `Workspace must be awake to ${action}.`, strict);
  const loadSessions = (wsID: string) =>
    db
      .select({
        id: sess.id,
        title: sess.title,
        opencodeSessionId: sess.opencodeSessionId,
        state: sess.state,
        activePromptId: sess.activePromptId,
        modelId: sess.modelId,
        codingReasoning: sess.codingReasoning,
        lastError: sess.lastError,
        lastCheckpointTree: sess.lastCheckpointTree,
        updatedAt: sess.updatedAt,
      })
      .from(sess)
      .where(eq(sess.workspaceId, wsID))
      .orderBy(desc(sess.updatedAt))
      .limit(20);
  const loadExactSession = async (wsID: string, id?: string) => {
    if (!id) return (await loadSessions(wsID))[0];
    const [row] = await db
      .select({
        id: sess.id,
        title: sess.title,
        opencodeSessionId: sess.opencodeSessionId,
        state: sess.state,
        activePromptId: sess.activePromptId,
        modelId: sess.modelId,
        codingReasoning: sess.codingReasoning,
        lastError: sess.lastError,
        lastCheckpointTree: sess.lastCheckpointTree,
        updatedAt: sess.updatedAt,
      })
      .from(sess)
      .where(and(eq(sess.workspaceId, wsID), eq(sess.id, id)))
      .limit(1);
    return row;
  };
  const pick = <T extends { id: string; opencodeSessionId: string }>(
    rows: readonly T[],
    id?: string,
    matchOC = false,
  ) =>
    !id
      ? rows[0]
      : (rows.find((s) => s.id === id || (matchOC && s.opencodeSessionId === id)) ?? rows[0]);
  const loadSession = async (wsID: string, id?: string, matchOC = false) =>
    pick(await loadSessions(wsID), id, matchOC);
  const mapSummaries = (rows: Awaited<ReturnType<typeof loadSessions>>) =>
    rows.map((s) => ({
      id: s.id,
      title: s.title || "New session",
      state: s.state,
      updatedAt: s.updatedAt.toISOString(),
    }));
  const updateSession = (id: string, values: Partial<typeof sess.$inferInsert>) =>
    db
      .update(sess)
      .set({ ...values, updatedAt: query`now()` })
      .where(eq(sess.id, id));
  const notifyCoding = (t: Target, includeSystem = false) =>
    notifyInvalidation(db, [
      ...(includeSystem ? [{ projectId: t.projectID, scope: "system" as const }] : []),
      {
        projectId: t.projectID,
        scope: "personal-coding",
        resourceId: t.workspaceID,
        audience: t.userID,
      },
    ]);

  async function buildView(t: Target, sessionId?: string): Promise<PersonalCodingView> {
    const sessions = await loadSessions(t.workspaceID);
    const active = pick(sessions, sessionId);
    const client = isReady(t, true) ? clientFor(t.attemptID) : null;
    const fallback = {
      state: active?.state ?? ("idle" as const),
      messages: [] as PersonalCodingMessage[],
      checkpoint: active?.lastCheckpointTree ?? null,
      contextTokens: null as number | null,
    };
    const [live, gitStatus, pendingForm] = client
      ? await Promise.all([
          active ? readLiveSession(client, active) : fallback,
          readGitStatus(git, t.workspaceID, t.userID),
          active ? readPendingForm(client, active.opencodeSessionId) : null,
        ])
      : [fallback, null, null];
    return {
      workspaceID: t.workspaceID,
      sessionId: active?.id ?? null,
      sessionTitle: active?.title || "",
      sessions: mapSummaries(sessions),
      lastError: active?.lastError ?? null,
      available: Boolean(client),
      workspaceState: client ? "ready" : offlineWorkspaceState(t.attemptState),
      state: live.state,
      messages: live.messages,
      pendingForm,
      dirtyFiles: gitStatus ? parseDirtyFiles(gitStatus.files) : [],
      branch: gitStatus?.branch ?? null,
      canUndoLast: Boolean(live.checkpoint),
      codingReasoning:
        active?.codingReasoning === "low" ||
        active?.codingReasoning === "medium" ||
        active?.codingReasoning === "high"
          ? active.codingReasoning
          : null,
      contextTokens: live.contextTokens,
    };
  }

  const notifyAndRead = async (t: Target, sessionId?: string, includeSystem = false) => {
    await notifyCoding(t, includeSystem);
    return buildView(t, sessionId);
  };

  async function submitForm(userID: string, wsID: string, input: FormReplyInput | FormCancelInput) {
    const verb = "answer" in input ? "answer" : "dismiss";
    const t = await requireAwake(wsID, userID, `${verb} this question`, true);
    const session = await loadSession(wsID, input.sessionId, true);
    if (!session) throw new CommandError("not-found", "Coding session not found.");
    const form = clientFor(t.attemptID).session.form;
    const base = { sessionID: session.opencodeSessionId, formID: input.formID };
    if ("answer" in input) await form.reply({ ...base, answer: input.answer }, sig(10_000));
    else
      await form.cancel(
        { ...base, ...(input.message !== undefined ? { message: input.message } : {}) },
        sig(10_000),
      );
    await updateSession(session.id, { state: "working", lastError: null });
    return notifyAndRead(t, session.id);
  }

  return {
    async listSessions(userID: string, wsID: string) {
      await resolveWs(wsID, userID);
      return mapSummaries(await loadSessions(wsID));
    },
    view: async (userID: string, wsID: string, options?: ViewInput) =>
      buildView(await resolveWs(wsID, userID), options?.sessionId),
    async prompt(userID: string, wsID: string, input: z.output<typeof personalCodingPromptInput>) {
      const t = await requireReady(
        wsID,
        userID,
        "Workspace is waking up — please retry in a moment.",
      );
      const [modelId, modelConnection, codingReasoning, sessions] = await Promise.all([
        modelSettings.resolve("build", db, { projectID: t.projectID, userID, personal: true }),
        readRoleConnectionReference(db, "build").then((r) => r ?? null),
        codingReasoningIn(db),
        loadSessions(wsID),
      ]);
      if (!modelConnection)
        throw new CommandError(
          "unavailable",
          "No Coding model is configured. Configure a Coding model in Settings → Models before continuing.",
        );
      const existing = pick(sessions, input.sessionId);
      const rowID = existing?.id ?? crypto.randomUUID();
      const sessionID = existing?.opencodeSessionId ?? newId("ses");
      const promptID = newId("msg");
      const client = clientFor(t.attemptID);
      const effectiveReasoning = input.reasoning ?? codingReasoning ?? "medium";
      const filePrefix =
        input.files && input.files.length > 0
          ? `Context files:\n${input.files.map((f) => `- @${f}`).join("\n")}\n\n`
          : "";
      const composedText = `${filePrefix}${input.text}`;
      const sendPrompt = (delivery: "steer" | "queue") =>
        client.session.prompt(
          {
            sessionID,
            id: promptID,
            text: composedText,
            ...(input.images?.length
              ? {
                  files: input.images.map((img, i) => ({
                    uri: img.dataUrl,
                    name: img.name ?? `paste-${i + 1}.png`,
                    source: { type: "inline" as const },
                  })),
                }
              : {}),
            delivery,
            resume: true,
          },
          sig(10_000),
        );
      if (existing?.state === "working" && input.delivery === "steer") {
        await sendPrompt("steer").catch((e) => {
          throw new CommandError("unavailable", errMsg(e, "Could not steer coding session"));
        });
        return buildView(t, rowID);
      }
      await ensureSession(client, {
        hasSession: Boolean(existing?.opencodeSessionId),
        sessionID,
        title: existing?.title || "Kabiro IDE",
        modelId,
        mode: input.mode,
      });
      const clean = input.text.replace(/\s+/g, " ").trim();
      const fields = {
        opencodeSessionId: sessionID,
        title:
          existing?.title || (clean.length > 56 ? `${clean.slice(0, 55)}…` : clean || "Session"),
        state: "working" as const,
        activePromptId: promptID,
        modelId,
        codingReasoning: effectiveReasoning,
        modelConnection,
        lastError: null,
        lastCheckpointTree: promptID,
      };
      await (existing
        ? updateSession(rowID, fields)
        : db.insert(sess).values({ id: rowID, workspaceId: wsID, ...fields }));
      await notifyPersonalWorkspaceInvalidation(db, { workspaceId: wsID });
      await usage
        .preparePersonal({
          operationID: opKey(rowID, promptID),
          projectID: t.projectID,
          userID,
          modelID: modelId,
          modelConnection,
        })
        .catch(() => {});
      try {
        await sendPrompt(input.delivery ?? "queue");
      } catch (cause) {
        const message = errMsg(cause, "Could not send coding prompt");
        await settle(rowID, promptID);
        await updateSession(rowID, { state: "failed", activePromptId: null, lastError: message });
        await notifyCoding(t);
        throw new CommandError("unavailable", message);
      }
      const view = await notifyAndRead(t, rowID);
      const userMsg: PersonalCodingMessage = {
        id: promptID,
        role: "user",
        text: input.text,
        tools: [],
        createdAt: Date.now(),
      };
      const messages = view.messages.some((m) => m.id === promptID)
        ? view.messages
        : [...view.messages, userMsg];
      return { ...view, state: "working" as const, canUndoLast: true, messages };
    },
    replyForm: (u: string, w: string, i: FormReplyInput) => submitForm(u, w, i),
    cancelForm: (u: string, w: string, i: FormCancelInput) => submitForm(u, w, i),
    async stop(userID: string, wsID: string, options?: ViewInput) {
      const t = await resolveWs(wsID, userID);
      const session = await loadSession(wsID, options?.sessionId);
      if (!session) return buildView(t);
      if (isReady(t, false))
        await clientFor(t.attemptID)
          .session.interrupt({ sessionID: session.opencodeSessionId }, sig(4_000))
          .catch(() => {});
      await settle(session.id, session.activePromptId);
      await updateSession(session.id, { state: "idle", activePromptId: null });
      return notifyAndRead(t, session.id);
    },
    async reset(userID: string, wsID: string) {
      const t = await resolveWs(wsID, userID);
      const id = crypto.randomUUID();
      await db.insert(sess).values({
        id,
        workspaceId: wsID,
        title: "",
        opencodeSessionId: newId("ses"),
        state: "idle",
      });
      return notifyAndRead(t, id);
    },
    async undoLast(userID: string, wsID: string, options?: ViewInput) {
      const t = await requireAwake(wsID, userID, "undo the last turn");
      const session = await loadExactSession(wsID, options?.sessionId);
      if (!session?.lastCheckpointTree)
        throw new CommandError("conflict", "No previous turn checkpoint is available to undo.");
      const { stage, commit } = clientFor(t.attemptID).session.revert;
      const [sessionID, opt] = [session.opencodeSessionId, sig(10_000)];
      await stage({ sessionID, messageID: session.lastCheckpointTree }, opt);
      await commit({ sessionID }, opt);
      await updateSession(session.id, { lastCheckpointTree: null });
      return notifyAndRead(t, session.id, true);
    },
    async revertToMessage(
      userID: string,
      wsID: string,
      input: z.output<typeof personalCodingRevertInput>,
    ) {
      const t = await requireAwake(wsID, userID, "revert to this checkpoint");
      const session = await loadExactSession(wsID, input.sessionId);
      if (!session) throw new CommandError("not-found", "Coding session not found.");
      const { stage, commit } = clientFor(t.attemptID).session.revert;
      const [sessionID, opt] = [session.opencodeSessionId, sig(10_000)];
      await stage({ sessionID, messageID: input.messageId }, opt);
      await commit({ sessionID }, opt);
      await updateSession(session.id, { lastCheckpointTree: null, state: "idle" });
      return notifyAndRead(t, session.id, true);
    },
    async renameSession(
      userID: string,
      wsID: string,
      input: z.output<typeof personalCodingRenameInput>,
    ) {
      const t = await resolveWs(wsID, userID);
      const session = await loadExactSession(wsID, input.sessionId);
      if (!session) throw new CommandError("not-found", "Coding session not found.");
      await updateSession(session.id, { title: input.title });
      return notifyAndRead(t, session.id);
    },
    async deleteSession(
      userID: string,
      wsID: string,
      input: z.output<typeof personalCodingDeleteInput>,
    ) {
      const t = await resolveWs(wsID, userID);
      const session = await loadExactSession(wsID, input.sessionId);
      if (!session) throw new CommandError("not-found", "Coding session not found.");
      if (isReady(t, true)) {
        await clientFor(t.attemptID)
          .session.remove({ sessionID: session.opencodeSessionId }, sig(5_000))
          .catch(() => undefined);
      }
      await db.delete(sess).where(eq(sess.id, session.id));
      return notifyAndRead(t);
    },
    async compactSession(userID: string, wsID: string, options?: ViewInput) {
      const t = await requireAwake(wsID, userID, "compact this session");
      const session = await loadExactSession(wsID, options?.sessionId);
      if (!session) throw new CommandError("not-found", "Coding session not found.");
      const [modelId, modelConnection] = await Promise.all([
        modelSettings.resolve("build", db, { projectID: t.projectID, userID, personal: true }),
        readRoleConnectionReference(db, "build").then((r) => r ?? null),
      ]);
      if (!modelConnection)
        throw new CommandError(
          "unavailable",
          "No Coding model is configured. Configure a Coding model in Settings → Models before continuing.",
        );
      const compactPromptId = newId("msg");
      await usage
        .preparePersonal({
          operationID: opKey(session.id, compactPromptId),
          projectID: t.projectID,
          userID,
          modelID: modelId,
          modelConnection,
        })
        .catch(() => {});
      await updateSession(session.id, {
        state: "working",
        activePromptId: compactPromptId,
        modelId,
        modelConnection,
        lastError: null,
      });
      try {
        await clientFor(t.attemptID).session.compact(
          { sessionID: session.opencodeSessionId },
          sig(20_000),
        );
        await settle(session.id, compactPromptId);
        await updateSession(session.id, { state: "idle", activePromptId: null });
      } catch (cause) {
        const message = errMsg(cause, "Could not compact session context.");
        await settle(session.id, compactPromptId);
        await updateSession(session.id, {
          state: "failed",
          activePromptId: null,
          lastError: message,
        });
        throw new CommandError("unavailable", message);
      }
      return notifyAndRead(t, session.id);
    },
    async diffFile(userID: string, wsID: string, path: string) {
      await resolveWs(wsID, userID);
      return { path, diff: (await git.diff(wsID, userID, path)).diff };
    },
    async discard(userID: string, wsID: string, path?: string, options?: ViewInput) {
      const t = await resolveWs(wsID, userID);
      const status = await readGitStatus(git, wsID, userID);
      const items = path
        ? (status?.files.filter((i) => i.path === path) ?? [{ path, status: " M" }])
        : (status?.files ?? []);
      const staged = items
        .filter((i) => i.status[0] && i.status[0] !== " " && i.status[0] !== "?")
        .map((i) => i.path);
      if (staged.length)
        await mutateGit(git, wsID, userID, "unstage", path ? { paths: staged } : {});
      if (items.length)
        await mutateGit(git, wsID, userID, "discard", {
          paths: items.map((i) => i.path),
          ...(status?.head ? { expectedHead: status.head } : {}),
        });
      return notifyAndRead(t, options?.sessionId, true);
    },
    async shipToReview(
      userID: string,
      wsID: string,
      input?: z.output<typeof personalCodingShipInput>,
    ) {
      const t = await requireAwake(wsID, userID, "ship changes");
      return shipWorkspaceToReview(database, git, {
        userID,
        workspaceID: wsID,
        projectID: t.projectID,
        requestedTitle: input?.title,
      });
    },
  };
}
