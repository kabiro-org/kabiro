import { eq, sql as query } from "drizzle-orm";
import type { z } from "zod";
import type { createDatabase } from "#db/client";
import { notifyInvalidation } from "#db/invalidation";
import { workspaceCodingSession } from "#db/schema";
import { createAttemptOpenCodeClient, readOpenCodeWorkspace } from "../../agents/agent/api";
import { createModelSettingsController } from "../../agents/models/api";
import { createRecordedOpenCodeUsage } from "../../platform/usage/record-opencode";
import { CommandError } from "../../shared/command-error";
import type { RuntimeHub } from "../runtime/api";
import { isRuntimeStartingState } from "../runtime/contracts";
import type {
  PersonalCodingMessage,
  PersonalCodingPendingForm,
  PersonalCodingSessionSummary,
  PersonalCodingView,
} from "./contracts";
import {
  createPersonalCodingStream,
  deriveSessionTitle,
  ensureOpenCodeSession,
  loadPersonalSessions,
  loadSessionCachedMessages,
  newPromptID,
  newSessionID,
  notifyPersonalCoding,
  parseDirtyFiles,
  personalCodingFormCancelInput,
  personalCodingFormReplyInput,
  personalCodingPromptInput,
  personalCodingShipInput,
  personalCodingViewInput,
  readPendingForm,
  readPersonalGitStatus,
  resolveCodingModel,
  resolveOpenCodeModelID,
  resolvePersonalWorkspace,
  sessionPermissionsForMode,
  syncSessionMessages,
  upsertCodingSession,
} from "./personal-coding-sessions";
import { shipWorkspaceToReview } from "./personal-coding-ship";
import { createPersonalGit } from "./personal-git";

export type { PersonalCodingView } from "./contracts";
export {
  personalCodingFormCancelInput,
  personalCodingFormReplyInput,
  personalCodingPromptInput,
  personalCodingShipInput,
  personalCodingViewInput,
};

type Database = ReturnType<typeof createDatabase>;
type OpenCodeClient = ReturnType<typeof createAttemptOpenCodeClient>;
type SessionRow = Awaited<ReturnType<typeof loadPersonalSessions>>[number];
type GitStatus = Awaited<ReturnType<typeof readPersonalGitStatus>>;

type PersonalCodingDeps = Partial<{
  clientFor: (attemptID: string) => OpenCodeClient;
  stream: ReturnType<typeof createPersonalCodingStream>;
  resolveWorkspace: typeof resolvePersonalWorkspace;
  resolveModel: typeof resolveCodingModel;
  loadSessions: (database: Database, workspaceID: string) => Promise<SessionRow[]>;
  readGitStatus: typeof readPersonalGitStatus;
  prepareUsage: (input: {
    operationID: string;
    projectID: string;
    userID: string;
    modelID: string;
    modelConnection?: { connectionID: string; version: number } | undefined;
  }) => Promise<void>;
  settleUsage: (
    operationID: string,
    client: OpenCodeClient,
    root: string,
    outcome: "completed" | "failed" | "interrupted" | "unknown",
  ) => Promise<void>;
}>;

const mapSessionSummaries = (
  rows: ReadonlyArray<{
    id: string;
    title: string;
    state: PersonalCodingSessionSummary["state"];
    updatedAt: Date;
  }>,
): PersonalCodingSessionSummary[] =>
  rows.map((s) => ({
    id: s.id,
    title: s.title || "New session",
    state: s.state,
    updatedAt: s.updatedAt.toISOString(),
  }));

const pickSession = (
  sessions: readonly SessionRow[],
  sessionId: string | undefined,
  matchOpenCode = false,
): SessionRow | undefined =>
  !sessionId
    ? sessions[0]
    : (sessions.find(
        (s) => s.id === sessionId || (matchOpenCode && s.opencodeSessionId === sessionId),
      ) ?? sessions[0]);

const buildReadyView = (
  base: Pick<
    PersonalCodingView,
    "workspaceID" | "sessionId" | "sessionTitle" | "sessions" | "lastError"
  >,
  live: {
    state: PersonalCodingView["state"];
    messages: PersonalCodingMessage[];
    pendingForm: PersonalCodingPendingForm | null;
    gitStatus: GitStatus;
    canUndoLast: boolean;
  },
): PersonalCodingView => ({
  ...base,
  available: true,
  workspaceState: "ready",
  state: live.state,
  messages: live.messages,
  pendingForm: live.pendingForm,
  dirtyFiles: live.gitStatus ? parseDirtyFiles(live.gitStatus.files) : [],
  branch: live.gitStatus?.branch ?? null,
  canUndoLast: live.canUndoLast,
});

export function createPersonalCoding(
  database: Database,
  hub: Pick<RuntimeHub, "connected" | "request" | "parentOperation">,
  deps?: PersonalCodingDeps,
) {
  const modelSettings = createModelSettingsController(database);
  const git = createPersonalGit(database, hub);
  const clientFor =
    deps?.clientFor ?? ((attemptID: string) => createAttemptOpenCodeClient(hub, attemptID));
  const openCodeUsage = createRecordedOpenCodeUsage(database);
  const settleUsage: NonNullable<PersonalCodingDeps["settleUsage"]> =
    deps?.settleUsage ??
    ((operationID, client, root, outcome) =>
      openCodeUsage.settlePersonal(operationID, client, root, outcome));
  const stream =
    deps?.stream ??
    createPersonalCodingStream(database, clientFor, Date.now, (operationID, client, sessionID) =>
      settleUsage(operationID, client, sessionID, "completed"),
    );
  const resolveWorkspace = deps?.resolveWorkspace ?? resolvePersonalWorkspace;
  const resolveModel = deps?.resolveModel ?? resolveCodingModel;
  const loadSessions = deps?.loadSessions ?? loadPersonalSessions;
  const readGitStatus = deps?.readGitStatus ?? readPersonalGitStatus;
  const prepareUsage: NonNullable<PersonalCodingDeps["prepareUsage"]> =
    deps?.prepareUsage ?? ((input) => openCodeUsage.preparePersonal(input));

  const isReady = (
    target: { attemptID: string | null; attemptState: string | null },
    requireReadyState = true,
  ): target is { attemptID: string; attemptState: string | null } =>
    Boolean(
      target.attemptID &&
        (!requireReadyState || target.attemptState === "ready") &&
        hub.connected(target.attemptID),
    );

  async function loadViewScope(
    userID: string,
    workspaceID: string,
    rawOptions?: z.input<typeof personalCodingViewInput>,
  ) {
    const options = personalCodingViewInput.parse(rawOptions ?? {});
    const target = await resolveWorkspace(database, workspaceID, userID);
    return { options, target };
  }

  async function resolveConnectedSession(
    attemptID: string,
    activeRow: SessionRow | undefined,
    forceSync: boolean,
  ) {
    const state: "idle" | "working" | "failed" = activeRow?.state ?? "idle";
    const messages = activeRow ? await loadSessionCachedMessages(database, activeRow) : [];
    const checkpoint = activeRow?.lastCheckpointTree ?? null;
    if (!activeRow || (!forceSync && state !== "working" && messages.length > 0))
      return { state, messages, checkpoint };
    const nextState =
      state === "working"
        ? await stream.syncRunningState(activeRow.id, attemptID, activeRow.opencodeSessionId)
        : state;
    const result = await syncSessionMessages(
      database,
      clientFor(attemptID),
      activeRow.id,
      activeRow.opencodeSessionId,
      messages,
      { initialCheckpoint: checkpoint, skipIfUnchanged: true, persist: nextState !== "working" },
    );
    return { state: nextState, ...result };
  }

  const warmedAttempts = new Map<string, number>();
  const prewarmAgent = (attemptID: string) => {
    const now = Date.now();
    const expiresAt = warmedAttempts.get(attemptID);
    if (expiresAt !== undefined && expiresAt > now) return;
    if (warmedAttempts.size > 200) {
      for (const [id, exp] of warmedAttempts) if (exp <= now) warmedAttempts.delete(id);
    }
    warmedAttempts.set(attemptID, now + 120_000);
    void clientFor(attemptID)
      .server.info({ signal: AbortSignal.timeout(25_000) })
      .catch(() => {
        warmedAttempts.delete(attemptID);
      });
  };

  async function readView(
    userID: string,
    workspaceID: string,
    rawOptions?: z.input<typeof personalCodingViewInput>,
    forceSync = false,
  ): Promise<PersonalCodingView> {
    const { options, target } = await loadViewScope(userID, workspaceID, rawOptions);
    const sessions = await loadSessions(database, workspaceID);
    const activeRow = pickSession(sessions, options.sessionId);
    const base = {
      workspaceID,
      sessionId: activeRow?.id ?? null,
      sessionTitle: activeRow?.title || "",
      sessions: mapSessionSummaries(sessions),
      lastError: activeRow?.lastError ?? null,
    };
    if (!isReady(target, true)) {
      const workspaceState =
        isRuntimeStartingState(target.attemptState) || target.attemptState === "ready"
          ? "waking"
          : target.attemptState === "failed"
            ? "failed"
            : "stopped";
      return {
        ...base,
        available: false,
        workspaceState,
        state: activeRow?.state ?? "idle",
        messages: activeRow ? await loadSessionCachedMessages(database, activeRow) : [],
        pendingForm: null,
        dirtyFiles: [],
        branch: null,
        canUndoLast: Boolean(activeRow?.lastCheckpointTree),
      };
    }
    // User explicitly opened the Personal Coding chat pane while the workspace is awake:
    // trigger a non-inference HTTP wake so lazy opencode-server is already warm before Enter.
    if (!activeRow) prewarmAgent(target.attemptID);
    const [{ state, messages, checkpoint }, gitStatus, pendingForm] = await Promise.all([
      resolveConnectedSession(target.attemptID, activeRow, forceSync),
      readGitStatus(git, workspaceID, userID),
      activeRow
        ? readPendingForm(clientFor(target.attemptID), activeRow.opencodeSessionId)
        : Promise.resolve(null),
    ]);
    return buildReadyView(base, {
      state,
      messages,
      pendingForm,
      gitStatus,
      canUndoLast: Boolean(checkpoint),
    });
  }

  async function notifyAndRead(
    userID: string,
    workspaceID: string,
    projectID: string,
    sessionId?: string,
    forceSync = false,
  ) {
    await notifyPersonalCoding(database, projectID, workspaceID, userID);
    return readView(userID, workspaceID, sessionId ? { sessionId } : {}, forceSync);
  }

  async function ensureSessionReady(
    client: OpenCodeClient,
    params: {
      hasExistingSession: boolean;
      sessionID: string;
      title: string;
      modelId: string;
      mode: "build" | "plan";
    },
  ) {
    // Personal workspaces keep the OpenCode `agent` process lazy (`autoStart: false`).
    // Allow up to 30s on first prompt so the runtime-connector finishes cold-starting it
    // instead of bouncing the user with a transient "starting" error after 5s.
    const lazyStartSignal = AbortSignal.timeout(30_000);
    if (params.hasExistingSession) {
      try {
        await client.session.update(
          { sessionID: params.sessionID, permissions: sessionPermissionsForMode(params.mode) },
          { signal: lazyStartSignal },
        );
        return;
      } catch {
        /* Fall back to full session creation when absent or restarted. */
      }
    }
    const [workspaceResult, openCodeModelID] = await Promise.all([
      readOpenCodeWorkspace(client, lazyStartSignal).then(
        (ws) => ({ ok: true as const, location: ws.location }),
        () => ({ ok: false as const }),
      ),
      resolveOpenCodeModelID(client, params.modelId, lazyStartSignal),
    ]);
    if (!workspaceResult.ok)
      throw new CommandError(
        "unavailable",
        "Coding Agent is starting in your Personal Workspace. Retry in a moment.",
      );
    await ensureOpenCodeSession(client, {
      sessionID: params.sessionID,
      title: params.title,
      location: workspaceResult.location,
      modelID: openCodeModelID,
      mode: params.mode,
    });
  }

  async function submitForm(
    userID: string,
    workspaceID: string,
    action:
      | { kind: "reply"; input: z.infer<typeof personalCodingFormReplyInput> }
      | { kind: "cancel"; input: z.infer<typeof personalCodingFormCancelInput> },
  ): Promise<PersonalCodingView> {
    const target = await resolveWorkspace(database, workspaceID, userID);
    if (!isReady(target, true))
      throw new CommandError(
        "unavailable",
        action.kind === "reply"
          ? "Workspace must be awake to answer this question."
          : "Workspace must be awake to dismiss this question.",
      );
    const session = pickSession(
      await loadSessions(database, workspaceID),
      action.input.sessionId,
      true,
    );
    if (!session) throw new CommandError("not-found", "Coding session not found.");
    const formClient = clientFor(target.attemptID).session.form;
    const signal = AbortSignal.timeout(10_000);
    if (action.kind === "reply")
      await formClient.reply(
        {
          sessionID: session.opencodeSessionId,
          formID: action.input.formID,
          answer: action.input.answer,
        },
        { signal },
      );
    else
      await formClient.cancel(
        {
          sessionID: session.opencodeSessionId,
          formID: action.input.formID,
          ...(action.input.message !== undefined ? { message: action.input.message } : {}),
        },
        { signal },
      );
    const prevCached = await loadSessionCachedMessages(database, session);
    await database.db
      .update(workspaceCodingSession)
      .set({ state: "working", lastError: null, updatedAt: query`now()` })
      .where(eq(workspaceCodingSession.id, session.id));
    stream.startWatcher(session.id, target.attemptID, session.opencodeSessionId, prevCached, {
      workspaceID,
      projectID: target.projectID,
      userID,
    });
    return notifyAndRead(userID, workspaceID, target.projectID, session.id);
  }

  const sendOpenCodePrompt = (
    client: OpenCodeClient,
    sessionID: string,
    id: string,
    text: string,
    delivery: "steer" | "queue",
  ) =>
    client.session.prompt(
      { sessionID, id, text, delivery, resume: true },
      { signal: AbortSignal.timeout(10_000) },
    );

  async function dispatchPromptOrFail(
    client: OpenCodeClient,
    params: {
      rowID: string;
      sessionID: string;
      promptID: string;
      promptText: string;
      delivery: "steer" | "queue";
      usageOperationID: string;
      projectID: string;
      workspaceID: string;
      userID: string;
    },
  ) {
    try {
      await sendOpenCodePrompt(
        client,
        params.sessionID,
        params.promptID,
        params.promptText,
        params.delivery,
      );
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : "Could not send coding prompt";
      await settleUsage(params.usageOperationID, client, params.sessionID, "failed").catch(
        () => {},
      );
      await database.db
        .update(workspaceCodingSession)
        .set({ state: "failed", activePromptId: null, lastError: message, updatedAt: query`now()` })
        .where(eq(workspaceCodingSession.id, params.rowID));
      await notifyPersonalCoding(database, params.projectID, params.workspaceID, params.userID);
      throw new CommandError("unavailable", message);
    }
  }

  return {
    async listSessions(userID: string, workspaceID: string) {
      await resolveWorkspace(database, workspaceID, userID);
      return mapSessionSummaries(await loadSessions(database, workspaceID));
    },

    view: (
      userID: string,
      workspaceID: string,
      rawOptions?: z.input<typeof personalCodingViewInput>,
    ) => readView(userID, workspaceID, rawOptions),

    async prompt(
      userID: string,
      workspaceID: string,
      raw: z.input<typeof personalCodingPromptInput>,
    ): Promise<PersonalCodingView> {
      const input = personalCodingPromptInput.parse(raw);
      const target = await resolveWorkspace(database, workspaceID, userID);
      if (!isReady(target, true))
        throw new CommandError("unavailable", "Workspace is waking up — please retry in a moment.");
      const [resolvedModel, sessions] = await Promise.all([
        resolveModel(database, modelSettings, target.projectID, userID),
        loadSessions(database, workspaceID),
      ]);
      const existing = pickSession(sessions, input.sessionId);
      const rowID = existing?.id ?? crypto.randomUUID();
      const sessionID = existing?.opencodeSessionId ?? newSessionID();
      const promptID = newPromptID();
      const client = clientFor(target.attemptID);
      const promptText = input.text;

      if (existing?.state === "working" && input.delivery === "steer") {
        await sendOpenCodePrompt(client, sessionID, promptID, promptText, "steer").catch(
          (cause) => {
            throw new CommandError(
              "unavailable",
              cause instanceof Error ? cause.message : "Could not steer coding session",
            );
          },
        );
        return readView(userID, workspaceID, { sessionId: rowID }, true);
      }

      const prevCached = existing ? await loadSessionCachedMessages(database, existing) : [];
      await ensureSessionReady(client, {
        hasExistingSession: Boolean(existing?.opencodeSessionId),
        sessionID,
        title: existing?.title || "Kabiro IDE",
        modelId: resolvedModel.modelId,
        mode: input.mode,
      });

      const title = existing?.title || deriveSessionTitle(input.text);
      const nowMS = Date.now();
      const nextCached = [
        ...prevCached,
        {
          id: promptID,
          role: "user" as const,
          text: input.text,
          tools: [],
          createdAt: nowMS,
        },
      ].slice(-50);

      await upsertCodingSession(database, {
        existing: Boolean(existing),
        rowID,
        workspaceID,
        title,
        attemptID: target.attemptID,
        sessionID,
        promptID,
        modelId: resolvedModel.modelId,
        codingReasoning: resolvedModel.codingReasoning ?? "medium",
        modelConnection: resolvedModel.modelConnection,
        nextCached,
      });

      const usageOperationID = `personal:${rowID}:${promptID}`;
      await prepareUsage({
        operationID: usageOperationID,
        projectID: target.projectID,
        userID,
        modelID: resolvedModel.modelId,
        modelConnection: resolvedModel.modelConnection,
      }).catch(() => {});

      const gitStatusPromise = readGitStatus(git, workspaceID, userID);
      await dispatchPromptOrFail(client, {
        rowID,
        sessionID,
        promptID,
        promptText,
        delivery: input.delivery ?? "queue",
        usageOperationID,
        projectID: target.projectID,
        workspaceID,
        userID,
      });

      stream.startWatcher(rowID, target.attemptID, sessionID, nextCached, {
        workspaceID,
        projectID: target.projectID,
        userID,
        usageOperationID,
      });
      return buildReadyView(
        {
          workspaceID,
          sessionId: rowID,
          sessionTitle: title,
          sessions: [
            {
              id: rowID,
              title: title || "New session",
              state: "working",
              updatedAt: new Date(nowMS).toISOString(),
            },
            ...mapSessionSummaries(sessions).filter((s) => s.id !== rowID),
          ],
          lastError: null,
        },
        {
          state: "working",
          messages: nextCached,
          pendingForm: null,
          gitStatus: await gitStatusPromise,
          canUndoLast: true,
        },
      );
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

    async stop(
      userID: string,
      workspaceID: string,
      rawOptions?: z.input<typeof personalCodingViewInput>,
    ): Promise<PersonalCodingView> {
      const { options, target } = await loadViewScope(userID, workspaceID, rawOptions);
      const session = pickSession(await loadSessions(database, workspaceID), options.sessionId);
      if (session) {
        stream.stopWatcher(session.id);
        if (isReady(target, false)) {
          await clientFor(target.attemptID)
            .session.interrupt(
              { sessionID: session.opencodeSessionId },
              { signal: AbortSignal.timeout(4_000) },
            )
            .catch((cause) =>
              console.debug("personal-coding: interrupt ignored for idle session", cause),
            );
          await syncSessionMessages(
            database,
            clientFor(target.attemptID),
            session.id,
            session.opencodeSessionId,
            await loadSessionCachedMessages(database, session),
            { markIdle: true, initialCheckpoint: session.lastCheckpointTree },
          );
        } else {
          await database.db
            .update(workspaceCodingSession)
            .set({ state: "idle", activePromptId: null, updatedAt: query`now()` })
            .where(eq(workspaceCodingSession.id, session.id));
          return notifyAndRead(userID, workspaceID, target.projectID, session.id);
        }
      }
      return readView(userID, workspaceID, session?.id ? { sessionId: session.id } : {});
    },

    async reset(
      userID: string,
      workspaceID: string,
      rawOptions?: z.input<typeof personalCodingViewInput>,
    ): Promise<PersonalCodingView> {
      const { target } = await loadViewScope(userID, workspaceID, rawOptions);
      const newRowID = crypto.randomUUID();
      await database.db.insert(workspaceCodingSession).values({
        id: newRowID,
        workspaceId: workspaceID,
        title: "",
        runtimeAttemptId: target.attemptID ?? null,
        opencodeSessionId: newSessionID(),
        state: "idle",
        cachedMessages: [],
      });
      return notifyAndRead(userID, workspaceID, target.projectID, newRowID);
    },

    async undoLast(
      userID: string,
      workspaceID: string,
      rawOptions?: z.input<typeof personalCodingViewInput>,
    ): Promise<PersonalCodingView> {
      const { options, target } = await loadViewScope(userID, workspaceID, rawOptions);
      if (!isReady(target, false))
        throw new CommandError("unavailable", "Workspace must be awake to undo the last turn.");
      const session = pickSession(await loadSessions(database, workspaceID), options.sessionId);
      if (!session?.lastCheckpointTree)
        throw new CommandError("conflict", "No previous turn checkpoint is available to undo.");
      const client = clientFor(target.attemptID);
      const signal = AbortSignal.timeout(10_000);
      await client.session.revert.stage(
        { sessionID: session.opencodeSessionId, messageID: session.lastCheckpointTree },
        { signal },
      );
      await client.session.revert.commit({ sessionID: session.opencodeSessionId }, { signal });
      await database.db
        .update(workspaceCodingSession)
        .set({ lastCheckpointTree: null, updatedAt: query`now()` })
        .where(eq(workspaceCodingSession.id, session.id));
      await notifyInvalidation(database.db, [{ projectId: target.projectID, scope: "system" }]);
      return notifyAndRead(userID, workspaceID, target.projectID, session.id, true);
    },

    async diffFile(userID: string, workspaceID: string, path: string) {
      await resolveWorkspace(database, workspaceID, userID);
      return { path, diff: (await git.diff(workspaceID, userID, path)).diff };
    },

    async discard(
      userID: string,
      workspaceID: string,
      path?: string,
      rawOptions?: z.input<typeof personalCodingViewInput>,
    ): Promise<PersonalCodingView> {
      const { options, target } = await loadViewScope(userID, workspaceID, rawOptions);
      const status = await readGitStatus(git, workspaceID, userID);
      const matched = path ? (status?.files.filter((i) => i.path === path) ?? []) : [];
      const items = path
        ? matched.length > 0
          ? matched
          : [{ path, status: " M" }]
        : (status?.files ?? []);
      const stagedPaths = items
        .filter((i) => Boolean(i.status[0] && i.status[0] !== " " && i.status[0] !== "?"))
        .map((i) => i.path);
      if (stagedPaths.length > 0)
        await git.mutate(workspaceID, userID, "unstage", {
          commandID: crypto.randomUUID(),
          ...(path ? { paths: stagedPaths } : {}),
          skipEnrich: true,
        });
      const discardPaths = items.map((i) => i.path);
      if (discardPaths.length > 0)
        await git.mutate(workspaceID, userID, "discard", {
          commandID: crypto.randomUUID(),
          paths: discardPaths,
          skipEnrich: true,
          ...(status?.head ? { expectedHead: status.head } : {}),
        });
      await notifyInvalidation(database.db, [{ projectId: target.projectID, scope: "system" }]);
      return notifyAndRead(userID, workspaceID, target.projectID, options.sessionId);
    },

    async shipToReview(
      userID: string,
      workspaceID: string,
      rawInput?: z.input<typeof personalCodingShipInput>,
    ) {
      const input = personalCodingShipInput.parse(rawInput ?? {});
      const target = await resolveWorkspace(database, workspaceID, userID);
      if (!isReady(target, false))
        throw new CommandError("unavailable", "Workspace must be awake to ship changes.");
      return shipWorkspaceToReview(database, git, {
        userID,
        workspaceID,
        projectID: target.projectID,
        requestedTitle: input.title,
      });
    },
  };
}
