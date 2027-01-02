import { type personalCodingShipInput, shipWorkspaceToReview } from "./ship-to-review";

export { personalCodingShipInput } from "./ship-to-review";

import { and, desc, eq, isNotNull, isNull, lt, notInArray, or, sql as query } from "drizzle-orm";
import { z } from "zod";
import type { createDatabase, DbExecutor } from "#db/client";
import { notifyInvalidation, notifyPersonalWorkspaceInvalidation } from "#db/invalidation";
import { workspace, workspaceCodingSession } from "#db/schema";
import { type CodingAdmission, codingAdmissionInput } from "#domain/agent-execution";
import { contextItemInput } from "#domain/conversation";
import {
  createAttemptOpenCodeClient,
  type createBuildBrowserController,
  createOpenCodeSessions,
  createWorkspaceDispatch,
  parseRetainedMessages,
  projectOpenCodeSession,
} from "../../agents/agent/api";
import { createPersonalCodingBrowser } from "../../agents/agent/browser-controller";
import {
  type AgentMessage,
  type AgentTodoItem,
  sliceIncrementalMessages,
} from "../../agents/agent/contracts";
import { extractOpenCodeTodos } from "../../agents/agent/message-projection";
import { openCodePromptId } from "../../agents/agent/view";
import type { createModelsController } from "../../agents/models/api";
import type { createModelRelay } from "../../agents/models/relay";
import {
  createSkillController,
  nativeInputSkills,
  nativeSkillManifest,
} from "../../agents/skills/api";
import { resolveAuthorizedWorkspaceIn } from "../../platform/access/workspace";
import { reportFailure } from "../../platform/server/failure-log";
import { admitTokenUsageIn, prepareOpenCodeUsage } from "../../platform/usage/api";
import { CommandError } from "../../shared/command-error";
import { createLiveTTLCache } from "../../shared/singleflight";
import { readWorkspaceCompute } from "../runtime/actor-lifecycle";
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

export const personalCodingPromptInput = z
  .strictObject({
    text: z.string().trim().max(32_000),
    mode: z.enum(["build", "plan"]).default("build"),
    reasoning: z.enum(["low", "medium", "high"]).optional(),
    modelId: z.string().trim().min(1).max(200).optional(),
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
  })
  .refine(
    (v) => v.text.length > 0 || (v.images?.length ?? 0) > 0,
    "Enter a message or attach an image.",
  );
export const personalCodingRevertInput = z.strictObject({
  sessionId: z.uuid().optional(),
  messageId: z.string().min(1).max(200).optional(),
});
export const personalCodingRenameInput = z.strictObject({
  sessionId: z.uuid(),
  title: z.string().trim().min(1).max(120),
});
export const personalCodingDeleteInput = z.strictObject({ sessionId: z.uuid() });
export const personalCodingViewInput = z
  .strictObject({
    sessionId: z.uuid().optional(),
    afterMessageId: z.string().min(1).max(200).optional(),
    beforeCursor: z.string().min(1).max(4000).optional(),
    beforeUpdatedAt: z.iso.datetime().optional(),
    beforeId: z.uuid().optional(),
  })
  .refine((input) => !input.beforeCursor || !input.afterMessageId, {
    message: "Choose older messages or live updates, not both.",
  });
export const personalCodingFormReplyInput = z
  .object({
    ...formBase,
    answer: z
      .record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.array(z.string())]))
      .optional(),
    message: z.string().max(400).optional(),
  })
  .refine((v) => !(v.answer !== undefined && v.message !== undefined), {
    message: "Provide either form answers or a dismissal message, not both",
  });

type Database = ReturnType<typeof createDatabase>;
type OpenCodeClient = ReturnType<typeof createAttemptOpenCodeClient>;
type PersonalGit = ReturnType<typeof createPersonalGit>;
type GitAction = Parameters<PersonalGit["mutate"]>[2];
type ViewInput = z.output<typeof personalCodingViewInput>;
type FormReplyInput = z.output<typeof personalCodingFormReplyInput>;

const NO_MODEL_ERR =
  "No Coding model is configured. Configure a Coding model in Settings → Models before continuing.";
const INJECTED_CONTEXT_RE =
  /^(?:Context files:\n(?:- @[^\n]+\n?)+(?:\n\n)?|Referenced project context:\n(?:- \[[^\n]+\n?)+(?:\n\n)?)+/;
const SESSION_COLS = {
  id: workspaceCodingSession.id,
  offlineTitle: workspaceCodingSession.offlineTitle,
  opencodeSessionId: workspaceCodingSession.opencodeSessionId,
  admission: workspaceCodingSession.admission,
  updatedAt: workspaceCodingSession.updatedAt,
  cursorUpdatedAt: query<string>`to_char(${workspaceCodingSession.updatedAt} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`,
};

const sig = (ms: number) => ({ signal: AbortSignal.timeout(ms) });
const errMsg = (e: unknown, fallback: string) => (e instanceof Error ? e.message : fallback);
const allow = (action: string) => ({ action, resource: "*", effect: "allow" as const });
const stripInjectedContext = (raw: string) => raw.replace(INJECTED_CONTEXT_RE, "").trim() || raw;
type NativeSessionView = Awaited<ReturnType<ReturnType<typeof createOpenCodeSessions>["read"]>>;
const nonEmptyTodos = (todos: AgentTodoItem[]) => (todos.length ? todos : undefined);
function projectPersonalSession(snapshot: NativeSessionView | null | undefined) {
  if (!snapshot)
    return {
      state: "unavailable" as const,
      messages: [] as AgentMessage[],
      todos: [] as AgentTodoItem[],
      checkpoint: null,
      contextTokens: null as number | null,
      pendingForm: null,
      error: null as string | null,
    };
  const projected = projectOpenCodeSession(snapshot.page, {
    limit: snapshot.page.data.length,
    includeReasoning: true,
    stripUserPrefix: stripInjectedContext,
  });
  return {
    ...projected,
    todos: extractOpenCodeTodos(snapshot.page),
    state: snapshot.state,
    checkpoint: snapshot.page.data.find((m) => m.type === "user")?.id ?? null,
    pendingForm: projectPendingForm(snapshot.forms),
    error:
      snapshot.outcome.state === "failed"
        ? errMsg(snapshot.outcome.error, "Coding agent execution failed")
        : null,
  };
}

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

const MAX_PERSONAL_ARCHIVE_MESSAGES = 40;
const MAX_PERSONAL_ARCHIVE_TEXT = 1_500;
const MAX_ARCHIVED_SESSIONS_PER_WORKSPACE = 20;

export function compactPersonalTranscript(messages: readonly AgentMessage[]) {
  return {
    messages: messages.slice(-MAX_PERSONAL_ARCHIVE_MESSAGES).map((m) => ({
      id: m.id,
      role: m.role,
      text:
        m.text.length > MAX_PERSONAL_ARCHIVE_TEXT
          ? `${m.text.slice(0, MAX_PERSONAL_ARCHIVE_TEXT - 1)}…`
          : m.text,
      at: m.at,
    })),
    archivedAt: new Date().toISOString(),
  };
}

export const parseDirtyFiles = (
  files: ReadonlyArray<{
    path: string;
    status: string;
    additions?: number | undefined;
    deletions?: number | undefined;
  }>,
): PersonalCodingDirtyFile[] =>
  files.slice(0, 80).map(({ path, status: s, additions, deletions }) => ({
    path,
    ...(additions !== undefined ? { additions } : {}),
    ...(deletions !== undefined ? { deletions } : {}),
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

export function projectPendingForm(
  forms: Awaited<ReturnType<OpenCodeClient["session"]["form"]["list"]>>,
): PersonalCodingPendingForm | null {
  for (const form of forms) {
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
    if (fields.length) return { id: form.id, sessionId: form.sessionID, title: form.title, fields };
  }
  return null;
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
    sections.push(
      `Context files:\n${uniqueFiles
        .map((f) => {
          const lines = input.contextItems?.find((c) => c.kind === "file" && c.id === f)?.meta?.[
            "lines"
          ];
          return `- @${f}${lines ? ` (lines ${lines})` : ""}`;
        })
        .join("\n")}`,
    );
  if (otherContext.length)
    sections.push(
      `Referenced project context:\n${otherContext
        .map((c) => `- [${c.kind}] ${c.label}${c.subtitle ? ` (${c.subtitle})` : ""} (id: ${c.id})`)
        .join("\n")}`,
    );
  const body = input.text || (input.images?.length ? "See attached image." : "");
  return sections.length ? `${sections.join("\n\n")}\n\n${body}` : body;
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

export function createPersonalCoding(
  database: Database,
  hub: Pick<RuntimeHub, "connected" | "request" | "parentOperation"> &
    Partial<Pick<RuntimeHub, "onConnectivityChange">>,
  models: ReturnType<typeof createModelsController>,
  git: PersonalGit = createPersonalGit(database, hub),
  sharedSessions?: ReturnType<typeof createOpenCodeSessions>,
  onShipped?: (ticketID: string) => void,
  browser?: Pick<ReturnType<typeof createBuildBrowserController>, "prepare" | "closeTurn">,
  relay?: Pick<ReturnType<typeof createModelRelay>, "admitSession" | "revokeSession">,
) {
  const { db } = database;
  const sess = workspaceCodingSession;
  const clientFor = (attemptID: string) => createAttemptOpenCodeClient(hub, attemptID);
  const ownsSessions = !sharedSessions;
  const nativeSessions = sharedSessions ?? createOpenCodeSessions(clientFor);
  const dispatchWorkspace = createWorkspaceDispatch(database, hub, nativeSessions);
  const skills = createSkillController(database);
  const observing = new AbortController();
  let closed = false;
  const newId = (p: "ses" | "msg") => `${p}_${crypto.randomUUID().replaceAll("-", "")}`;
  const opKey = (id: string, promptId: string) => `personal:${id}:${promptId}`;
  const inputID = (admission: CodingAdmission) => openCodePromptId(admission.id);
  const resolveWs = async (workspaceID: string, userID: string) => {
    const r = await resolveAuthorizedWorkspaceIn(
      db,
      { workspaceID, userID },
      { kind: "personal", notFoundMessage: "Personal workspace not found" },
    );
    const compute =
      hub.connected(r.workspaceID) || !r.attemptReadable
        ? null
        : await readWorkspaceCompute(db, r.workspaceID, undefined, observing.signal);
    return {
      userID,
      workspaceID: r.workspaceID,
      projectID: r.projectID,
      attemptID: r.attemptID,
      workspaceActorUID: r.workspaceActorUID,
      computeState: compute?.state ?? null,
    };
  };
  type Target = Awaited<ReturnType<typeof resolveWs>>;
  const browserConnection = createPersonalCodingBrowser(
    browser,
    clientFor,
    async (id) => (await loadSessions(id)).some((s) => s.admission),
    () => closed,
  );
  const isReady = (t: Target): t is Target & { attemptID: string } =>
    Boolean(t.attemptID && hub.connected(t.attemptID));
  const requireReady = async (wsID: string, userID: string, msg: string) => {
    const target = await resolveWs(wsID, userID);
    if (!isReady(target)) throw new CommandError("unavailable", msg);
    return target;
  };
  const loadSessions = (
    wsID: string,
    exactId?: string,
    executor: DbExecutor = db,
    cursor?: ViewInput,
  ) =>
    executor
      .select(SESSION_COLS)
      .from(sess)
      .where(
        exactId
          ? and(eq(sess.workspaceId, wsID), eq(sess.id, exactId))
          : and(
              eq(sess.workspaceId, wsID),
              cursor?.beforeUpdatedAt
                ? or(
                    lt(sess.updatedAt, query`${cursor.beforeUpdatedAt}::timestamptz`),
                    cursor.beforeId
                      ? and(
                          eq(sess.updatedAt, query`${cursor.beforeUpdatedAt}::timestamptz`),
                          lt(sess.id, cursor.beforeId),
                        )
                      : undefined,
                  )
                : undefined,
            ),
      )
      .orderBy(desc(sess.updatedAt), desc(sess.id))
      .limit(exactId ? 1 : 51);
  const findSession = async (wsID: string, id: string, matchOC = false) => {
    const isUuid = z.uuid().safeParse(id).success;
    const condition = matchOC
      ? isUuid
        ? and(eq(sess.workspaceId, wsID), or(eq(sess.id, id), eq(sess.opencodeSessionId, id)))
        : and(eq(sess.workspaceId, wsID), eq(sess.opencodeSessionId, id))
      : isUuid
        ? and(eq(sess.workspaceId, wsID), eq(sess.id, id))
        : null;
    if (!condition) return undefined;
    const [row] = await db.select(SESSION_COLS).from(sess).where(condition).limit(1);
    return row;
  };
  const requireSession = async (wsID: string, id?: string, matchOC = false) => {
    const s = id ? await findSession(wsID, id, matchOC) : (await loadSessions(wsID))[0];
    if (!s) throw new CommandError("not-found", "Coding session not found.");
    return s;
  };
  const updateSession = (id: string, values: Partial<typeof sess.$inferInsert>) =>
    db
      .update(sess)
      .set({ ...values, updatedAt: query`now()` })
      .where(eq(sess.id, id));
  const admitSession = (
    wsID: string,
    values: typeof sess.$inferInsert & { id: string; admission: CodingAdmission },
    existing: boolean,
  ) =>
    db.transaction(async (tx) => {
      await tx.update(workspace).set({ updatedAt: query`now()` }).where(eq(workspace.id, wsID));
      const sessions = await loadSessions(wsID, undefined, tx);
      const next = values.admission;
      if (
        next &&
        sessions.some(
          (session) =>
            session.admission &&
            (session.admission.subagentModelId ?? session.admission.modelId) !==
              (next.subagentModelId ?? next.modelId),
        )
      )
        throw new CommandError(
          "conflict",
          "Stop the active coding sessions before changing the fast model.",
        );
      if (existing)
        await tx
          .update(sess)
          .set({ admission: next, updatedAt: query`now()` })
          .where(eq(sess.id, values.id));
      else await tx.insert(sess).values(values);
    });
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
    const model = await models.resolveRole("build", db, { projectID, userID, personal: true });
    const { modelConnection } = model;
    if (!modelConnection) throw new CommandError("unavailable", NO_MODEL_ERR);
    return { ...model, modelConnection };
  };
  async function resolveThreadModel(
    t: Target & { attemptID: string },
    session: Awaited<ReturnType<typeof loadSessions>>[number] | undefined,
    fallback: Awaited<ReturnType<typeof resolveBuildModel>>,
    selected?: string,
    nativeSession?: Awaited<ReturnType<typeof nativeSessions.get>> | null,
  ) {
    const { models: approved } = await models.get(db);
    if (
      (selected && !approved.includes(selected)) ||
      (fallback.subagentModelId && !approved.includes(fallback.subagentModelId))
    )
      throw new CommandError("conflict", "Choose a model from the approved catalogue");
    const current =
      session?.admission?.modelId ??
      (nativeSession !== undefined
        ? nativeSession?.model?.id
        : session
          ? await nativeSessions.get(t.attemptID, session.opencodeSessionId).then(
              (s) => s.model?.id,
              () => undefined,
            )
          : undefined);
    const modelId =
      selected ?? (current && approved.includes(current) ? current : fallback.modelId);
    if (!approved.includes(modelId))
      throw new CommandError("conflict", "Choose a model from the approved catalogue");
    return {
      modelId,
      modelConnection: await models.resolveConnectionForModel(
        db,
        modelId,
        modelId === session?.admission?.modelId
          ? (session.admission.modelConnection ?? fallback.modelConnection)
          : fallback.modelConnection,
      ),
    };
  }

  const gitStatusCache = createLiveTTLCache<Awaited<ReturnType<typeof readGitStatus>>>();
  const nativeListCache = createLiveTTLCache<Awaited<ReturnType<typeof nativeSessions.list>>>();
  const modelMetaCache = createLiveTTLCache<{
    availableModels: readonly string[];
    personalModelId: string | null;
  }>();
  const cachedGitStatus = (workspaceID: string, userID: string, watching: boolean) =>
    gitStatusCache.get(
      workspaceID,
      watching ? 2_500 : 800,
      () => readGitStatus(git, workspaceID, userID),
      (res) => res === null,
    );
  const cachedNativeList = (attemptID: string) =>
    nativeListCache.get(attemptID, 5_000, () => nativeSessions.list(attemptID).catch(() => []));
  const cachedModelMeta = (projectID: string, userID: string) =>
    modelMetaCache.get(`${projectID}:${userID}`, 5_000, async () => {
      const resolved = await models
        .resolveRole("build", db, { projectID, userID, personal: true })
        .catch(() => null);
      if (resolved)
        return {
          availableModels: resolved.availableModels,
          personalModelId: resolved.modelId,
        };
      const catalogue = await models.get(db);
      return {
        availableModels: catalogue.models,
        personalModelId: null,
      };
    });
  const invalidateWorkspaceCaches = (workspaceID: string, includeGit = true) => {
    nativeSessions.invalidate(workspaceID);
    nativeListCache.delete(workspaceID);
    if (includeGit) gitStatusCache.delete(workspaceID);
  };

  const readLiveWorkspaceData = async (
    t: Target,
    active: Awaited<ReturnType<typeof loadSessions>>[number] | undefined,
  ) => {
    if (!isReady(t)) return [null, null, null, []] as const;
    const [snapshot, fallbackActive, gitStatus, nativeList] = await Promise.all([
      active
        ? nativeSessions
            .read(
              t.attemptID,
              active.opencodeSessionId,
              active.admission ? inputID(active.admission) : undefined,
            )
            .catch(() => null)
        : null,
      active ? null : nativeSessions.active(t.attemptID).catch(() => null),
      cachedGitStatus(t.workspaceID, t.userID, Boolean(active?.admission)),
      cachedNativeList(t.attemptID),
    ]);
    return [
      snapshot,
      snapshot ? snapshot.work.activeSessions : fallbackActive,
      gitStatus,
      nativeList,
    ] as const;
  };

  async function loadViewSessions(wsID: string, sessionId?: string, cursor?: ViewInput) {
    const recent = await loadSessions(wsID, undefined, db, cursor);
    const hasMoreSessions = recent.length > 50;
    recent.splice(50);
    const inRecent = sessionId ? recent.find((s) => s.id === sessionId) : undefined;
    const explicit = sessionId && !inRecent ? await findSession(wsID, sessionId) : undefined;
    const last = recent.at(-1);
    return {
      hasMoreSessions,
      olderSessionsCursor: last ? { updatedAt: last.cursorUpdatedAt, id: last.id } : undefined,
      sessions: explicit ? [...recent, explicit] : recent,
      active: sessionId ? (inRecent ?? explicit ?? recent[0]) : recent[0],
    };
  }

  async function resolveViewMessages(
    older: Awaited<ReturnType<typeof readMessagePage>>,
    liveMessages: readonly AgentMessage[],
    activeId: string | undefined,
  ) {
    if (older) {
      return projectOpenCodeSession(older, {
        limit: older.data.length,
        includeReasoning: true,
        stripUserPrefix: stripInjectedContext,
      }).messages;
    }
    if (liveMessages.length > 0) return [...liveMessages];
    return activeId ? loadRetainedPersonalTranscript(activeId) : [];
  }

  async function buildView(
    t: Target,
    sessionId?: string,
    afterMessageId?: string,
    options?: ViewInput,
  ): Promise<PersonalCodingView> {
    const { sessions, active, hasMoreSessions, olderSessionsCursor } = await loadViewSessions(
      t.workspaceID,
      sessionId,
      options,
    );
    const available = isReady(t);
    const [[snapshot, nativeActive, gitStatus, nativeList], modelMeta] = await Promise.all([
      readLiveWorkspaceData(t, active),
      cachedModelMeta(t.projectID, t.userID),
    ]);
    const nativeTitles = new Map(nativeList.map((s) => [s.id, s.title]));
    const live = projectPersonalSession(snapshot);
    const older = await readMessagePage(t, active, snapshot, options?.beforeCursor, afterMessageId);
    const r = active?.admission?.codingReasoning ?? snapshot?.work.session.model?.variant;
    const sliced = sliceIncrementalMessages(
      await resolveViewMessages(older, live.messages, active?.id),
      afterMessageId,
    );
    return {
      workspaceID: t.workspaceID,
      sessionId: active?.id ?? null,
      sessionTitle: snapshot?.work.session.title ?? active?.offlineTitle ?? "",
      modelId:
        active?.admission?.modelId ??
        snapshot?.work.session.model?.id ??
        modelMeta.personalModelId ??
        null,
      availableModels: sliced.incremental ? [] : modelMeta.availableModels,
      sessions: sessions.map((s) => ({
        id: s.id,
        title: nativeTitles.get(s.opencodeSessionId) ?? (s.offlineTitle || "New session"),
        state: summaryState(s, active?.id, live.state, nativeActive),
        updatedAt: s.updatedAt.toISOString(),
      })),
      hasMoreSessions,
      olderSessionsCursor,
      hasMoreMessages: Boolean((older ?? snapshot?.page)?.cursor?.next),
      olderCursor: (older ?? snapshot?.page)?.cursor?.next ?? undefined,
      lastError: live.error,
      available,
      workspaceState: available ? "ready" : offlineWorkspaceState(t.computeState),
      state: available && !snapshot && !active?.admission ? "idle" : live.state,
      messages: sliced.messages,
      ...(sliced.incremental
        ? { incremental: true as const, afterMessageId: sliced.afterMessageId }
        : {}),
      todos: nonEmptyTodos(live.todos),
      pendingForm: live.pendingForm,
      dirtyFiles: gitStatus ? parseDirtyFiles(gitStatus.files) : [],
      branch: gitStatus?.branch ?? null,
      canUndoLast: Boolean(live.checkpoint),
      codingReasoning: personalCodingPromptInput.shape.reasoning.safeParse(r).data ?? null,
      contextTokens: live.contextTokens,
    };
  }

  async function readMessagePage(
    t: Target,
    active: Awaited<ReturnType<typeof loadSessions>>[number] | undefined,
    snapshot: NativeSessionView | null,
    cursor?: string,
    afterMessageId?: string,
  ) {
    const root = afterMessageId?.split(":")[0];
    if (
      !cursor &&
      (!root || !snapshot || snapshot.page.data.some((message) => message.id === root))
    )
      return undefined;
    if (!active || !isReady(t))
      throw new CommandError("unavailable", "Wake the workspace to load older messages.");
    return nativeSessions.messages(t.attemptID, active.opencodeSessionId, cursor, afterMessageId);
  }

  function summaryState(
    session: Awaited<ReturnType<typeof loadSessions>>[number],
    selected: string | undefined,
    selectedState: NativeSessionView["state"],
    active: Awaited<ReturnType<ReturnType<typeof createOpenCodeSessions>["active"]>> | null,
  ) {
    if (!active) return "unavailable" as const;
    if (active[session.opencodeSessionId]) return "working" as const;
    if (selected === session.id) return selectedState;
    return "idle" as const;
  }

  async function loadRetainedPersonalTranscript(sessionRowID: string): Promise<AgentMessage[]> {
    const [row] = await db
      .select({ transcript: sess.transcript })
      .from(sess)
      .where(eq(sess.id, sessionRowID))
      .limit(1);
    return row?.transcript ? parseRetainedMessages(row.transcript) : [];
  }

  async function archiveSessionTranscript(wsID: string, rowID: string, opencodeSessionID: string) {
    if (!hub.connected(wsID)) return;
    try {
      const page = await nativeSessions.messages(wsID, opencodeSessionID);
      const { messages } = projectOpenCodeSession(page, {
        includeReasoning: false,
        stripUserPrefix: stripInjectedContext,
      });
      if (!messages.length) return;
      await db
        .update(sess)
        .set({ transcript: compactPersonalTranscript(messages) })
        .where(eq(sess.id, rowID));
      // Enforce strict per-workspace retention cap (newest 20 sessions keep transcripts).
      const keep = await db
        .select({ id: sess.id })
        .from(sess)
        .where(eq(sess.workspaceId, wsID))
        .orderBy(desc(sess.updatedAt), desc(sess.id))
        .limit(MAX_ARCHIVED_SESSIONS_PER_WORKSPACE);
      const keepIds = keep.map((r) => r.id);
      if (keepIds.length) {
        await db
          .update(sess)
          .set({ transcript: null })
          .where(
            and(
              eq(sess.workspaceId, wsID),
              isNotNull(sess.transcript),
              notInArray(sess.id, keepIds),
            ),
          );
      }
    } catch {}
  }

  async function archiveWorkspace(wsID: string) {
    if (!hub.connected(wsID)) return;
    const recent = await db
      .select({ id: sess.id, opencodeSessionId: sess.opencodeSessionId })
      .from(sess)
      .where(eq(sess.workspaceId, wsID))
      .orderBy(desc(sess.updatedAt), desc(sess.id))
      .limit(5);
    for (const row of recent) {
      await archiveSessionTranscript(wsID, row.id, row.opencodeSessionId);
    }
  }

  const notifyAndRead = async (t: Target, sessionId?: string, includeSystem = false) => {
    invalidateWorkspaceCaches(t.workspaceID, true);
    await notifyCoding(t, includeSystem);
    return buildView(t, sessionId);
  };

  function execute(
    t: Target & { attemptID: string },
    rowID: string,
    sessionID: string,
    admission: CodingAdmission,
    dispatch?: (signal: AbortSignal) => Promise<unknown>,
    previous?: CodingAdmission | null,
  ) {
    browserConnection.track(t.workspaceID);
    relay?.admitSession(t.workspaceID, sessionID, admission.id);
    return nativeSessions.execute(t.attemptID, sessionID, inputID(admission), {
      signal: observing.signal,
      ...(dispatch && { dispatch }),
      onNotify: () => void notifyCoding(t).catch(() => {}),
      onError: reportFailure("Personal Coding observation is unavailable"),
      onObservationError: reportFailure("Personal Coding observation is unavailable"),
      release: async (rejected?: boolean) => {
        relay?.revokeSession(t.workspaceID, sessionID, admission.id);
        gitStatusCache.delete(t.workspaceID);
        if (!rejected) await archiveSessionTranscript(t.workspaceID, rowID, sessionID);
        await db
          .update(sess)
          .set({ admission: rejected ? (previous ?? null) : null, updatedAt: query`now()` })
          .where(
            and(eq(sess.id, rowID), eq(query<string>`${sess.admission}->>'id'`, admission.id)),
          );
        await browserConnection.closeIdle(t.workspaceID);
        await notifyCoding(t, true);
        if (rejected && previous) await execute(t, rowID, sessionID, previous);
      },
    });
  }

  async function recoverWorkspace(workspaceID?: string) {
    const rows = await db
      .select({
        id: sess.id,
        workspaceID: sess.workspaceId,
        sessionID: sess.opencodeSessionId,
        admission: sess.admission,
        userID: workspace.ownerUserId,
      })
      .from(sess)
      .innerJoin(workspace, eq(workspace.id, sess.workspaceId))
      .where(
        and(
          eq(workspace.kind, "personal"),
          isNotNull(sess.admission),
          workspaceID ? eq(workspace.id, workspaceID) : undefined,
        ),
      );
    for (const row of rows) {
      if (closed || !row.userID || !row.admission) continue;
      const target = await resolveWs(row.workspaceID, row.userID);
      if (!closed && isReady(target))
        void execute(target, row.id, row.sessionID, row.admission).catch(
          reportFailure("Personal Coding recovery"),
        );
    }
  }
  const detachRecovery = nativeSessions.recoverOnReady(
    hub,
    recoverWorkspace,
    reportFailure("Personal Coding recovery"),
  );
  const buildPersonalAdmission = (
    commandId: string,
    userId: string,
    threadModel: Awaited<ReturnType<typeof resolveThreadModel>>,
    model: Awaited<ReturnType<typeof resolveBuildModel>>,
    extra: Partial<Pick<CodingAdmission, "mode" | "codingReasoning" | "skillRevisionIds">> = {},
  ) =>
    codingAdmissionInput.parse({
      id: crypto.randomUUID(),
      commandId,
      kind: "build",
      userId,
      ...threadModel,
      subagentModelId: model.subagentModelId,
      subagentModelConnection: model.subagentModelConnection,
      subagentReasoning: model.subagentReasoning,
      skillRevisionIds: [],
      ...extra,
    });

  return {
    recover: () => recoverWorkspace(),
    async shutdown() {
      closed = true;
      detachRecovery?.();
      observing.abort();
      await browserConnection.shutdown();
      if (ownsSessions) await nativeSessions.shutdown();
    },
    view: async (userID: string, wsID: string, options?: ViewInput) =>
      buildView(
        await resolveWs(wsID, userID),
        options?.sessionId,
        options?.afterMessageId,
        options,
      ),
    async prompt(userID: string, wsID: string, input: z.output<typeof personalCodingPromptInput>) {
      const t = await requireReady(
        wsID,
        userID,
        "Workspace is waking up — please retry in a moment.",
      );
      const [model, existing, assigned] = await Promise.all([
        resolveBuildModel(t.projectID, userID),
        input.sessionId
          ? requireSession(wsID, input.sessionId)
          : loadSessions(wsID).then((rows) => rows[0]),
        skills.resolveAssignment("build", db, { projectID: t.projectID, userID, personal: true }),
      ]);
      const [, existingNative] = await Promise.all([
        admitTokenUsageIn(db, t.projectID),
        existing
          ? nativeSessions.get(t.attemptID, existing.opencodeSessionId).catch(() => null)
          : Promise.resolve(null),
      ]);
      const threadModel = await resolveThreadModel(
        t,
        existing,
        model,
        input.modelId,
        existingNative,
      );
      const rowID = existing?.id ?? crypto.randomUUID();
      const sessionID = existing?.opencodeSessionId ?? newId("ses");
      const admission = buildPersonalAdmission(rowID, userID, threadModel, model, {
        mode: input.mode,
        codingReasoning:
          input.reasoning ??
          existing?.admission?.codingReasoning ??
          model.reasoning.build ??
          "medium",
        skillRevisionIds: assigned.revisionIds,
      });
      const promptID = inputID(admission);
      const clean = input.text.replace(/\s+/g, " ").trim();
      const title =
        existingNative?.title ||
        existing?.offlineTitle ||
        (clean.length > 56 ? `${clean.slice(0, 55)}…` : clean || "Session");
      await admitSession(
        wsID,
        {
          id: rowID,
          workspaceId: wsID,
          opencodeSessionId: sessionID,
          offlineTitle: title,
          admission,
        },
        Boolean(existing),
      );
      await notifyPersonalWorkspaceInvalidation(db, { workspaceId: wsID });
      await execute(
        t,
        rowID,
        sessionID,
        admission,
        (signal) =>
          dispatchWorkspace({
            personal: true,
            mode: input.mode,
            workspaceID: t.attemptID,
            workspaceActorUID: t.workspaceActorUID,
            ...(admission.subagentModelId && { subagentModelID: admission.subagentModelId }),
            signal: AbortSignal.any([signal, AbortSignal.timeout(90_000)]),
            authorized: () => !closed && !signal.aborted,
            skillManifest: { ...nativeSkillManifest(assigned.revisions), replace: true },
            session: {
              hasSession: Boolean(existing),
              sessionID,
              title,
              modelID: admission.modelId,
              variant: admission.codingReasoning,
              permissions: sessionPermissionsForMode(input.mode),
            },
            afterEnsure: async (client) => {
              await browserConnection.prepare(t, client);
            },
            usage: {
              operationID: opKey(rowID, promptID),
              projectID: t.projectID,
              userID,
              modelID: admission.modelId,
              modelConnection: admission.modelConnection,
            },
            beforePrompt: async () => {
              const row = await requireSession(wsID, rowID);
              if (row.admission?.id !== admission.id)
                throw new CommandError("conflict", "Coding admission was revoked before dispatch");
            },
            prompt: {
              sessionID,
              id: promptID,
              text: composeCodingPromptText(input),
              skills: nativeInputSkills(input.text, assigned.revisions),
              ...(input.images?.length
                ? {
                    files: input.images.map((img, i) => ({
                      uri: img.dataUrl,
                      name: img.name ?? `paste-${i + 1}.png`,
                      source: { type: "inline" as const },
                    })),
                  }
                : {}),
              delivery: input.delivery ?? "queue",
              resume: true,
            },
          }),
        existing?.admission,
      );
      return withOptimisticUserMessage(await notifyAndRead(t, rowID), promptID, input.text, {
        canUndoLast: true,
      });
    },
    async replyForm(userID: string, wsID: string, input: FormReplyInput) {
      const t = await requireReady(
        wsID,
        userID,
        `Workspace must be awake to ${input.answer !== undefined ? "answer" : "dismiss"} this question.`,
      );
      const session = await requireSession(wsID, input.sessionId, true);
      const form = clientFor(t.attemptID).session.form;
      const base = { sessionID: session.opencodeSessionId, formID: input.formID };
      if (input.answer !== undefined)
        await form.reply({ ...base, answer: input.answer }, sig(10_000));
      else
        await form.cancel(
          { ...base, ...(input.message !== undefined ? { message: input.message } : {}) },
          sig(10_000),
        );
      if (session.admission)
        await execute(t, session.id, session.opencodeSessionId, session.admission);
      return notifyAndRead(t, session.id);
    },
    async stop(userID: string, wsID: string, options?: ViewInput) {
      const t = await resolveWs(wsID, userID);
      const session = options?.sessionId
        ? await requireSession(wsID, options.sessionId)
        : (await loadSessions(wsID))[0];
      if (!session) return buildView(t);
      relay?.revokeSession(wsID, session.opencodeSessionId, session.admission?.id);
      if (
        isReady(t) &&
        (await nativeSessions.interrupt(t.attemptID, session.opencodeSessionId)) === "unconfirmed"
      )
        throw new CommandError(
          "unavailable",
          "Coding agent stop is not confirmed. Its execution remains observable.",
        );
      await db.transaction(async (tx) => {
        await tx.update(workspace).set({ updatedAt: query`now()` }).where(eq(workspace.id, wsID));
        const claimed = await tx
          .update(sess)
          .set({ admission: null, updatedAt: query`now()` })
          .where(
            and(
              eq(sess.id, session.id),
              session.admission
                ? eq(query<string>`${sess.admission}->>'id'`, session.admission.id)
                : isNull(sess.admission),
            ),
          )
          .returning({ id: sess.id });
        if (!claimed.length) return;
      });
      await browserConnection.closeIdle(wsID);
      return notifyAndRead(t, session.id);
    },
    async reset(userID: string, wsID: string) {
      const t = await resolveWs(wsID, userID);
      const id = crypto.randomUUID();
      await db.insert(sess).values({
        id,
        workspaceId: wsID,
        opencodeSessionId: newId("ses"),
      });
      return notifyAndRead(t, id);
    },
    async revertToMessage(
      userID: string,
      wsID: string,
      input: z.output<typeof personalCodingRevertInput>,
    ) {
      const t = await requireReady(
        wsID,
        userID,
        `Workspace must be awake to ${input.messageId ? "revert to this checkpoint" : "undo the last turn"}.`,
      );
      const session = await requireSession(wsID, input.sessionId);
      await nativeSessions.revert(t.attemptID, session.opencodeSessionId, input.messageId);
      return notifyAndRead(t, session.id, true);
    },
    async renameSession(
      userID: string,
      wsID: string,
      input: z.output<typeof personalCodingRenameInput>,
    ) {
      const t = await requireReady(wsID, userID, "Workspace must be awake to rename this session.");
      const session = await requireSession(wsID, input.sessionId);
      await nativeSessions.rename(t.attemptID, session.opencodeSessionId, input.title);
      await updateSession(session.id, { offlineTitle: input.title });
      return notifyAndRead(t, session.id);
    },
    async deleteSession(
      userID: string,
      wsID: string,
      input: z.output<typeof personalCodingDeleteInput>,
    ) {
      const t = await requireReady(wsID, userID, "Workspace must be awake to delete this session.");
      const session = await requireSession(wsID, input.sessionId);
      await nativeSessions.remove(t.attemptID, session.opencodeSessionId);
      relay?.revokeSession(wsID, session.opencodeSessionId);
      await db.delete(sess).where(eq(sess.id, session.id));
      await browserConnection.closeIdle(wsID);
      return notifyAndRead(t);
    },
    async compactSession(userID: string, wsID: string, options?: ViewInput) {
      const t = await requireReady(
        wsID,
        userID,
        "Workspace must be awake to compact this session.",
      );
      const session = await requireSession(wsID, options?.sessionId);
      await admitTokenUsageIn(db, t.projectID);
      const model = await resolveBuildModel(t.projectID, userID);
      const threadModel = await resolveThreadModel(t, session, model);
      const admission = buildPersonalAdmission(session.id, userID, threadModel, model);
      await admitSession(
        wsID,
        {
          id: session.id,
          workspaceId: wsID,
          opencodeSessionId: session.opencodeSessionId,
          admission,
        },
        true,
      );
      await prepareOpenCodeUsage(database, {
        operationID: opKey(session.id, inputID(admission)),
        projectID: t.projectID,
        userID,
        modelID: admission.modelId,
        modelConnection: admission.modelConnection,
      }).catch(() => {});
      await execute(
        t,
        session.id,
        session.opencodeSessionId,
        admission,
        (signal) =>
          nativeSessions.compact(
            t.attemptID,
            session.opencodeSessionId,
            inputID(admission),
            admission.modelId,
            signal,
          ),
        session.admission,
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
      const t = await requireReady(wsID, userID, "Workspace must be awake to ship changes.");
      const shipped = await shipWorkspaceToReview(database, git, {
        userID,
        workspaceID: wsID,
        projectID: t.projectID,
        requestedTitle: input?.title,
      });
      onShipped?.(shipped.ticketId);
      return shipped;
    },
    archiveWorkspace,
  };
}
