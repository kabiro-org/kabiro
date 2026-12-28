import { and, desc, eq, sql as query } from "drizzle-orm";
import { z } from "zod";
import type { createDatabase } from "#db/client";
import {
  changeInvalidationEvents,
  notifyInvalidation,
  notifyPersonalWorkspaceInvalidation,
  ticketInvalidationEvents,
} from "#db/invalidation";
import { project as projectTable, ticket, workspaceCodingSession } from "#db/schema";
import { contextItemInput } from "#domain/conversation";
import { canonicalRequirementContent } from "#domain/requirement";
import {
  createActivityWake,
  createAttemptOpenCodeClient,
  createOpenCodeEvents,
  ensureNativeOpenCodeSession,
  projectOpenCodeSession,
  subscribeDebouncedOpenCodeEvents,
} from "../../agents/agent/api";
import type { AgentMessage } from "../../agents/agent/contracts";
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
  PersonalCodingPendingForm,
  PersonalCodingView,
} from "./contracts";
import { createPersonalGit } from "./personal-git";

export type { PersonalCodingView } from "./contracts";

const ALLOWED_IMAGE_DATA_URL = /^data:image\/(?:png|jpeg|webp|gif);base64,[A-Za-z0-9+/]+={0,2}$/;
const formBase = { sessionId: z.string().min(1).optional(), formID: z.string().min(1) };

export const personalCodingPromptInput = z.strictObject({
  text: z.string().trim().min(1).max(32_000),
  mode: z.enum(["build", "plan"]).default("build"),
  reasoning: z.enum(["low", "medium", "high"]).optional(),
  files: z.array(z.string().trim().min(1).max(400)).max(8).optional(),
  contextItems: z.array(contextItemInput).max(6).optional(),
  images: z
    .array(
      z.strictObject({
        dataUrl: z
          .string()
          .min(1)
          .max(500_000)
          .regex(
            ALLOWED_IMAGE_DATA_URL,
            "Only PNG, JPEG, WebP, or GIF base64 image data URLs are allowed",
          ),
        name: z.string().trim().min(1).max(120).optional(),
      }),
    )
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
export const personalCodingDeleteInput = z.strictObject({ sessionId: z.uuid() });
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
  canonicalSpec: string;
};

const DEFAULT_MODEL = "kabiro-coding-model";
const NO_MODEL_ERR =
  "No Coding model is configured. Configure a Coding model in Settings → Models before continuing.";
const INJECTED_CONTEXT_RE =
  /^(?:Context files:\n(?:- @[^\n]+\n?)+(?:\n\n)?|Referenced project context:\n(?:- \[[^\n]+\n?)+(?:\n\n)?)+/;
const SESSION_COLS = {
  id: workspaceCodingSession.id,
  title: workspaceCodingSession.title,
  opencodeSessionId: workspaceCodingSession.opencodeSessionId,
  state: workspaceCodingSession.state,
  activePromptId: workspaceCodingSession.activePromptId,
  modelId: workspaceCodingSession.modelId,
  codingReasoning: workspaceCodingSession.codingReasoning,
  lastError: workspaceCodingSession.lastError,
  lastCheckpointTree: workspaceCodingSession.lastCheckpointTree,
  updatedAt: workspaceCodingSession.updatedAt,
};

const sig = (ms: number) => ({ signal: AbortSignal.timeout(ms) });
const errMsg = (e: unknown, fallback: string) => (e instanceof Error ? e.message : fallback);
const allow = (action: string) => ({ action, resource: "*", effect: "allow" as const });
const stripInjectedContext = (raw: string) => raw.replace(INJECTED_CONTEXT_RE, "").trim() || raw;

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

async function readLiveSession(
  client: OpenCodeClient,
  session: { opencodeSessionId: string; state: SessionState; lastCheckpointTree: string | null },
) {
  const { opencodeSessionId: sessionID, state: fallback, lastCheckpointTree: fallbackCp } = session;
  try {
    const [listed, active] = await Promise.all([
      client.message.list({ sessionID, limit: 80, order: "desc" }, sig(5_000)),
      client.session.active(sig(3_000)).catch(() => null),
    ]);
    const { messages, contextTokens } = projectOpenCodeSession(listed, {
      limit: 50,
      includeReasoning: true,
      stripUserPrefix: stripInjectedContext,
    });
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
      contextTokens,
    };
  } catch {
    return {
      state: fallback,
      messages: [] as AgentMessage[],
      checkpoint: fallbackCp,
      contextTokens: null as number | null,
    };
  }
}

function resolveBaseSha(status: GitStatus, commitSha: string): string {
  if (status.files.length > 0 && status.head && status.head !== commitSha) return status.head;
  if (status.baseSha && status.baseSha !== commitSha) return status.baseSha;
  return (
    status.commits?.findLast((c) => c.sha && c.sha !== commitSha)?.sha ?? status.head ?? commitSha
  );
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
  const changed = status.files.slice(0, 30).map((c) => c.path);
  const canonicalSpec = canonicalRequirementContent({
    summary: [
      `${title} — shipped directly from Workspace live workspace on branch \`${branch}\`.`,
      ...(changed.length ? ["", "Changed files:", ...changed.map((f) => `- \`${f}\``)] : []),
    ].join("\n"),
    acceptanceCriteria: [
      changed.length
        ? `All ${status.files.length} workspace file change(s) (${changed.slice(0, 3).join(", ")}${status.files.length > 3 ? ", …" : ""}) are committed on branch ${branch} and pass Verification checks.`
        : `All commits on branch ${branch} pass Verification checks and Candidate Review.`,
      "Candidate Review confirms the changes match the intended workspace update without unintended regressions.",
    ],
    nonGoals: [],
  });
  const ticketId = crypto.randomUUID();
  const record: ShippedWorkspaceRecord = {
    projectID,
    userID,
    title,
    branch,
    baseSha: resolveBaseSha(status, commitSha),
    commitSha,
    ticketId,
    canonicalSpec,
  };
  if (persist) {
    await persist(record);
  } else {
    await database.db.transaction(async (tx) => {
      const [proj] = await tx
        .select({ slug: projectTable.slug })
        .from(projectTable)
        .where(eq(projectTable.id, projectID))
        .limit(1);
      const now = new Date();
      await tx.insert(ticket).values({
        id: ticketId,
        projectId: projectID,
        title,
        description: `Live Workspace change on branch \`${branch}\` (${proj?.slug ?? "project"}).`,
        currentContent: canonicalSpec,
        state: "ready",
        requirementApprovedAt: now,
        branchName: branch,
        baseSha: record.baseSha,
        headSha: commitSha,
        deliveryState: "verifying",
        createdBy: userID,
        createdAt: now,
        updatedAt: now,
      });
      await notifyInvalidation(tx, [
        ...ticketInvalidationEvents({
          projectId: projectID,
          ticketId,
          planning: true,
          conversation: true,
        }),
        ...changeInvalidationEvents({ projectId: projectID, changeId: ticketId, ticketId }),
        { projectId: projectID, scope: "review", resourceId: ticketId },
        { projectId: projectID, scope: "system" },
      ]);
    });
  }
  return { ticketId, changeId: ticketId, branch, commitSha };
}

function composeCodingPromptText(input: z.output<typeof personalCodingPromptInput>): string {
  const uniqueFiles = [
    ...new Set([
      ...(input.files ?? []),
      ...(input.contextItems ?? []).filter((c) => c.kind === "file").map((c) => c.id),
    ]),
  ];
  const otherContext = (input.contextItems ?? []).filter((c) => c.kind !== "file");
  const sections: string[] = [];
  if (uniqueFiles.length)
    sections.push(`Context files:\n${uniqueFiles.map((f) => `- @${f}`).join("\n")}`);
  if (otherContext.length)
    sections.push(
      `Referenced project context:\n${otherContext
        .map((c) => `- [${c.kind}] ${c.label}${c.subtitle ? ` (${c.subtitle})` : ""} (id: ${c.id})`)
        .join("\n")}`,
    );
  return sections.length ? `${sections.join("\n\n")}\n\n${input.text}` : input.text;
}

const withOptimisticUserMessage = (
  view: PersonalCodingView,
  id: string,
  text: string,
  extra?: Partial<PersonalCodingView>,
): PersonalCodingView => ({
  ...view,
  state: "working",
  ...extra,
  messages: view.messages.some((m) => m.id === id)
    ? view.messages
    : [...view.messages, { id, role: "user", text, at: Date.now() }],
});

export async function pollWatchedSession(ctx: {
  client: OpenCodeClient;
  sessionID: string;
  connected: () => boolean;
  signal: AbortSignal;
  wake: ReturnType<typeof createActivityWake>;
  onForm: () => void;
  onSettled: () => Promise<void>;
  idleConfirmMs?: number;
  pollMs?: number;
}) {
  const [idleMs, pollMs] = [ctx.idleConfirmMs ?? 300, ctx.pollMs ?? 5_000];
  let [idleCount, offlineCount] = [0, 0];
  while (!ctx.signal.aborted) {
    const rev = ctx.wake.revision();
    const active = ctx.connected()
      ? await ctx.client.session
          .active({ signal: AbortSignal.any([ctx.signal, AbortSignal.timeout(4_000)]) })
          .catch(() => null)
      : null;
    if (ctx.signal.aborted) return;
    if (active === null) {
      if (++offlineCount >= 6) {
        await ctx.onSettled();
        return;
      }
      await ctx.wake.wait(rev, pollMs);
      continue;
    }
    offlineCount = 0;
    if (active[ctx.sessionID]) {
      idleCount = 0;
      await ctx.wake.wait(rev, pollMs);
      continue;
    }
    if (await readPendingForm(ctx.client, ctx.sessionID)) {
      idleCount = 0;
      ctx.onForm();
      await ctx.wake.wait(rev, pollMs);
      continue;
    }
    if (++idleCount < 2) {
      await ctx.wake.wait(rev, idleMs);
      continue;
    }
    await ctx.onSettled();
    return;
  }
}

export function createPersonalCoding(
  database: Database,
  hub: Pick<RuntimeHub, "connected" | "request" | "parentOperation">,
  modelSettings: ReturnType<typeof createModelSettingsController>,
  git: PersonalGit = createPersonalGit(database, hub),
  sharedEvents?: ReturnType<typeof createOpenCodeEvents>,
  onShipped?: (ticketID: string) => void,
) {
  const { db } = database;
  const sess = workspaceCodingSession;
  const usage = createRecordedOpenCodeUsage(database);
  const clientFor = (attemptID: string) => createAttemptOpenCodeClient(hub, attemptID);
  const ownsEvents = !sharedEvents;
  const nativeEvents = sharedEvents ?? createOpenCodeEvents(clientFor);
  const watchers = new Map<string, AbortController>();
  const watcherTasks = new Set<Promise<void>>();
  let closed = false;
  const newId = (p: "ses" | "msg") => `${p}_${crypto.randomUUID().replaceAll("-", "")}`;
  const opKey = (id: string, promptId: string) => `personal:${id}:${promptId}`;
  const settle = (id: string, promptId: string | null) =>
    promptId ? usage.settleOperation(opKey(id, promptId)).catch(() => {}) : undefined;
  const stopWatcher = (rowID: string) => {
    const prev = watchers.get(rowID);
    if (!prev) return;
    watchers.delete(rowID);
    prev.abort();
  };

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
  const loadSessions = (wsID: string, exactId?: string) =>
    db
      .select(SESSION_COLS)
      .from(sess)
      .where(
        exactId
          ? and(eq(sess.workspaceId, wsID), eq(sess.id, exactId))
          : eq(sess.workspaceId, wsID),
      )
      .orderBy(desc(sess.updatedAt))
      .limit(exactId ? 1 : 20);
  const requireSession = async (wsID: string, id?: string) => {
    const s = (await loadSessions(wsID, id))[0];
    if (!s) throw new CommandError("not-found", "Coding session not found.");
    return s;
  };
  const pick = <T extends { id: string; opencodeSessionId: string }>(
    rows: readonly T[],
    id?: string,
    matchOC = false,
  ) =>
    !id
      ? rows[0]
      : (rows.find((s) => s.id === id || (matchOC && s.opencodeSessionId === id)) ?? rows[0]);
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
  const resolveBuildModel = async (projectID: string, userID: string) => {
    const [modelId, modelConnection] = await Promise.all([
      modelSettings.resolve("build", db, { projectID, userID, personal: true }),
      readRoleConnectionReference(db, "build").then((r) => r ?? null),
    ]);
    if (!modelConnection) throw new CommandError("unavailable", NO_MODEL_ERR);
    return { modelId, modelConnection };
  };

  const liveSessionCache = new Map<
    string,
    { at: number; promise: ReturnType<typeof readLiveSession> }
  >();
  const gitStatusCache = new Map<
    string,
    { at: number; promise: ReturnType<typeof readGitStatus> }
  >();
  const cachedLiveSession = (
    workspaceID: string,
    client: ReturnType<typeof clientFor>,
    active: NonNullable<ReturnType<typeof pick<Awaited<ReturnType<typeof loadSessions>>[number]>>>,
  ) => {
    const key = `${workspaceID}:${active.opencodeSessionId}`;
    const hit = liveSessionCache.get(key);
    const now = Date.now();
    if (hit && now - hit.at < 500) return hit.promise;
    const promise = readLiveSession(client, active)
      .then((res) => {
        if (!res.messages.length && active.state === "working") {
          if (liveSessionCache.get(key)?.promise === promise) liveSessionCache.delete(key);
        }
        return res;
      })
      .catch((cause) => {
        if (liveSessionCache.get(key)?.promise === promise) liveSessionCache.delete(key);
        throw cause;
      });
    if (liveSessionCache.size >= 128) liveSessionCache.clear();
    liveSessionCache.set(key, { at: now, promise });
    return promise;
  };
  const cachedGitStatus = (workspaceID: string, userID: string, watching: boolean) => {
    const hit = gitStatusCache.get(workspaceID);
    const now = Date.now();
    if (hit && now - hit.at < (watching ? 2_500 : 800)) return hit.promise;
    const promise = readGitStatus(git, workspaceID, userID)
      .then((res) => {
        if (res === null && gitStatusCache.get(workspaceID)?.promise === promise)
          gitStatusCache.delete(workspaceID);
        return res;
      })
      .catch((cause) => {
        if (gitStatusCache.get(workspaceID)?.promise === promise)
          gitStatusCache.delete(workspaceID);
        throw cause;
      });
    if (gitStatusCache.size >= 128) gitStatusCache.clear();
    gitStatusCache.set(workspaceID, { at: now, promise });
    return promise;
  };
  const invalidateWorkspaceCaches = (workspaceID: string, includeGit = true) => {
    for (const k of liveSessionCache.keys())
      if (k.startsWith(`${workspaceID}:`)) liveSessionCache.delete(k);
    if (includeGit) gitStatusCache.delete(workspaceID);
  };

  async function buildView(t: Target, sessionId?: string): Promise<PersonalCodingView> {
    const sessions = await loadSessions(t.workspaceID);
    const active = pick(sessions, sessionId);
    const client = isReady(t, true) ? clientFor(t.attemptID) : null;
    const fallback = {
      state: active?.state ?? ("idle" as const),
      messages: [] as AgentMessage[],
      checkpoint: active?.lastCheckpointTree ?? null,
      contextTokens: null as number | null,
    };
    const watching = Boolean(active && watchers.has(active.id));
    const [live, gitStatus, pendingForm] = client
      ? await Promise.all([
          active ? cachedLiveSession(t.workspaceID, client, active) : fallback,
          cachedGitStatus(t.workspaceID, t.userID, watching),
          active ? readPendingForm(client, active.opencodeSessionId) : null,
        ])
      : [fallback, null, null];
    const r = active?.codingReasoning;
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
      codingReasoning: r === "low" || r === "medium" || r === "high" ? r : null,
      contextTokens: live.contextTokens,
    };
  }

  const notifyAndRead = async (t: Target, sessionId?: string, includeSystem = false) => {
    invalidateWorkspaceCaches(t.workspaceID, true);
    await notifyCoding(t, includeSystem);
    return buildView(t, sessionId);
  };

  function watchSession(
    t: Target & { attemptID: string },
    rowID: string,
    sessionID: string,
    promptID: string,
  ) {
    stopWatcher(rowID);
    if (closed) return;
    const abort = new AbortController();
    watchers.set(rowID, abort);
    const { signal } = abort;
    const client = clientFor(t.attemptID);
    const wake = createActivityWake(signal);
    const subscription = subscribeDebouncedOpenCodeEvents(nativeEvents, t.attemptID, {
      debounceMs: 600,
      ignoreDisconnect: true,
      wake,
      active: () => !signal.aborted && !closed,
      onNotify: () => {
        invalidateWorkspaceCaches(t.workspaceID, false);
        void notifyCoding(t).catch(() => {});
      },
    });
    const task = pollWatchedSession({
      client,
      sessionID,
      connected: () => !closed && hub.connected(t.attemptID),
      signal,
      wake,
      onForm: () => subscription.notifyNow(),
      onSettled: async () => {
        invalidateWorkspaceCaches(t.workspaceID, true);
        await settle(rowID, promptID);
        await db
          .update(sess)
          .set({ state: "idle", activePromptId: null, updatedAt: query`now()` })
          .where(and(eq(sess.id, rowID), eq(sess.activePromptId, promptID)))
          .catch(() => {});
        await notifyCoding(t, true).catch(() => {});
      },
    })
      .catch(() => {})
      .finally(() => {
        subscription.dispose();
        wake.dispose();
        if (watchers.get(rowID) === abort) watchers.delete(rowID);
      })
      .finally(() => watcherTasks.delete(task));
    watcherTasks.add(task);
  }

  async function runTrackedOp(
    t: Target,
    sessionRowID: string,
    opID: string,
    model: Awaited<ReturnType<typeof resolveBuildModel>>,
    fallbackError: string,
    run: () => Promise<void>,
    settleOnSuccess = false,
  ) {
    await usage
      .preparePersonal({
        operationID: opKey(sessionRowID, opID),
        projectID: t.projectID,
        userID: t.userID,
        modelID: model.modelId,
        modelConnection: model.modelConnection,
      })
      .catch(() => {});
    try {
      await run();
      if (settleOnSuccess) {
        await settle(sessionRowID, opID);
        await updateSession(sessionRowID, { state: "idle", activePromptId: null });
      }
    } catch (cause) {
      const message = errMsg(cause, fallbackError);
      await settle(sessionRowID, opID);
      await updateSession(sessionRowID, {
        state: "failed",
        activePromptId: null,
        lastError: message,
      });
      await notifyCoding(t);
      throw new CommandError("unavailable", message);
    }
  }

  async function revertSession(
    userID: string,
    wsID: string,
    sessionId: string | undefined,
    messageId?: string,
  ) {
    const t = await requireReady(
      wsID,
      userID,
      `Workspace must be awake to ${messageId ? "revert to this checkpoint" : "undo the last turn"}.`,
      false,
    );
    const session = await requireSession(wsID, sessionId);
    const targetMsg = messageId ?? session.lastCheckpointTree;
    if (!targetMsg)
      throw new CommandError("conflict", "No previous turn checkpoint is available to undo.");
    const { stage, commit } = clientFor(t.attemptID).session.revert;
    const [sessionID, opt] = [session.opencodeSessionId, sig(10_000)];
    await stage({ sessionID, messageID: targetMsg }, opt);
    await commit({ sessionID }, opt);
    await updateSession(session.id, {
      lastCheckpointTree: null,
      ...(messageId ? { state: "idle" } : {}),
    });
    return notifyAndRead(t, session.id, true);
  }

  async function submitForm(userID: string, wsID: string, input: FormReplyInput | FormCancelInput) {
    const t = await requireReady(
      wsID,
      userID,
      `Workspace must be awake to ${"answer" in input ? "answer" : "dismiss"} this question.`,
      true,
    );
    const session = pick(await loadSessions(wsID), input.sessionId, true);
    if (!session) throw new CommandError("not-found", "Coding session not found.");
    const form = clientFor(t.attemptID).session.form;
    const base = { sessionID: session.opencodeSessionId, formID: input.formID };
    if ("answer" in input) await form.reply({ ...base, answer: input.answer }, sig(10_000));
    else
      await form.cancel(
        { ...base, ...(input.message !== undefined ? { message: input.message } : {}) },
        sig(10_000),
      );
    const watchPromptId = session.activePromptId ?? newId("msg");
    await updateSession(session.id, {
      state: "working",
      activePromptId: watchPromptId,
      lastError: null,
    });
    watchSession(t, session.id, session.opencodeSessionId, watchPromptId);
    return notifyAndRead(t, session.id);
  }

  return {
    async shutdown() {
      closed = true;
      for (const abort of watchers.values()) abort.abort();
      watchers.clear();
      await Promise.allSettled([...(ownsEvents ? [nativeEvents.shutdown()] : []), ...watcherTasks]);
    },
    view: async (userID: string, wsID: string, options?: ViewInput) =>
      buildView(await resolveWs(wsID, userID), options?.sessionId),
    async prompt(userID: string, wsID: string, input: z.output<typeof personalCodingPromptInput>) {
      const t = await requireReady(
        wsID,
        userID,
        "Workspace is waking up — please retry in a moment.",
      );
      const [model, codingReasoning, sessions] = await Promise.all([
        resolveBuildModel(t.projectID, userID),
        codingReasoningIn(db),
        loadSessions(wsID),
      ]);
      const existing = pick(sessions, input.sessionId);
      const rowID = existing?.id ?? crypto.randomUUID();
      const sessionID = existing?.opencodeSessionId ?? newId("ses");
      const promptID = newId("msg");
      const client = clientFor(t.attemptID);
      const sendPrompt = (delivery: "steer" | "queue") =>
        client.session.prompt(
          {
            sessionID,
            id: promptID,
            text: composeCodingPromptText(input),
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
        if (!watchers.has(rowID))
          watchSession(t, rowID, sessionID, existing.activePromptId ?? promptID);
        return withOptimisticUserMessage(await notifyAndRead(t, rowID), promptID, input.text);
      }
      await ensureNativeOpenCodeSession(client, {
        hasSession: Boolean(existing?.opencodeSessionId),
        sessionID,
        title: existing?.title || "Kabiro IDE",
        modelID: model.modelId,
        defaultModelID: DEFAULT_MODEL,
        permissions: sessionPermissionsForMode(input.mode),
      });
      const clean = input.text.replace(/\s+/g, " ").trim();
      const fields = {
        opencodeSessionId: sessionID,
        title:
          existing?.title || (clean.length > 56 ? `${clean.slice(0, 55)}…` : clean || "Session"),
        state: "working" as const,
        activePromptId: promptID,
        modelId: model.modelId,
        codingReasoning: input.reasoning ?? codingReasoning ?? "medium",
        modelConnection: model.modelConnection,
        lastError: null,
        lastCheckpointTree: promptID,
      };
      if (existing?.activePromptId && existing.activePromptId !== promptID) {
        stopWatcher(rowID);
        await settle(rowID, existing.activePromptId);
      }
      await (existing
        ? updateSession(rowID, fields)
        : db.insert(sess).values({ id: rowID, workspaceId: wsID, ...fields }));
      await notifyPersonalWorkspaceInvalidation(db, { workspaceId: wsID });
      await runTrackedOp(t, rowID, promptID, model, "Could not send coding prompt", async () => {
        await sendPrompt(input.delivery ?? "queue");
      });
      watchSession(t, rowID, sessionID, promptID);
      return withOptimisticUserMessage(await notifyAndRead(t, rowID), promptID, input.text, {
        canUndoLast: true,
      });
    },
    replyForm: (u: string, w: string, i: FormReplyInput) => submitForm(u, w, i),
    cancelForm: (u: string, w: string, i: FormCancelInput) => submitForm(u, w, i),
    async stop(userID: string, wsID: string, options?: ViewInput) {
      const t = await resolveWs(wsID, userID);
      const session = pick(await loadSessions(wsID), options?.sessionId);
      if (!session) return buildView(t);
      stopWatcher(session.id);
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
    undoLast: (userID: string, wsID: string, options?: ViewInput) =>
      revertSession(userID, wsID, options?.sessionId),
    revertToMessage: (
      userID: string,
      wsID: string,
      input: z.output<typeof personalCodingRevertInput>,
    ) => revertSession(userID, wsID, input.sessionId, input.messageId),
    async renameSession(
      userID: string,
      wsID: string,
      input: z.output<typeof personalCodingRenameInput>,
    ) {
      const t = await resolveWs(wsID, userID);
      const session = await requireSession(wsID, input.sessionId);
      await updateSession(session.id, { title: input.title });
      return notifyAndRead(t, session.id);
    },
    async deleteSession(
      userID: string,
      wsID: string,
      input: z.output<typeof personalCodingDeleteInput>,
    ) {
      const t = await resolveWs(wsID, userID);
      const session = await requireSession(wsID, input.sessionId);
      stopWatcher(session.id);
      await settle(session.id, session.activePromptId);
      if (isReady(t, true))
        await clientFor(t.attemptID)
          .session.remove({ sessionID: session.opencodeSessionId }, sig(5_000))
          .catch(() => undefined);
      await db.delete(sess).where(eq(sess.id, session.id));
      return notifyAndRead(t);
    },
    async compactSession(userID: string, wsID: string, options?: ViewInput) {
      const t = await requireReady(
        wsID,
        userID,
        "Workspace must be awake to compact this session.",
        false,
      );
      const session = await requireSession(wsID, options?.sessionId);
      const model = await resolveBuildModel(t.projectID, userID);
      const compactPromptId = newId("msg");
      await updateSession(session.id, {
        state: "working",
        activePromptId: compactPromptId,
        modelId: model.modelId,
        modelConnection: model.modelConnection,
        lastError: null,
      });
      await runTrackedOp(
        t,
        session.id,
        compactPromptId,
        model,
        "Could not compact session context.",
        async () => {
          await clientFor(t.attemptID).session.compact(
            { sessionID: session.opencodeSessionId },
            sig(20_000),
          );
        },
        true,
      );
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
      const t = await requireReady(wsID, userID, "Workspace must be awake to ship changes.", false);
      const shipped = await shipWorkspaceToReview(database, git, {
        userID,
        workspaceID: wsID,
        projectID: t.projectID,
        requestedTitle: input?.title,
      });
      onShipped?.(shipped.ticketId);
      return shipped;
    },
  };
}
