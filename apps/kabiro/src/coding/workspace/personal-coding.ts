import { eq, sql as query } from "drizzle-orm";
import type { z } from "zod";
import type { createDatabase } from "#db/client";
import { workspaceCodingSession } from "#db/schema";
import { createOpenCodeClient, readOpenCodeWorkspace } from "../../agents/agent/api";
import { createModelSettingsController } from "../../agents/models/api";
import { assertSpendingBudgetIn } from "../../platform/usage/api";
import { createRecordedOpenCodeUsage } from "../../platform/usage/record-opencode";
import { CommandError } from "../../shared/command-error";
import type { RuntimeHub } from "../runtime/api";
import { isRuntimePreparingState } from "../runtime/contracts";
import type {
  PersonalCodingSessionSummary,
  PersonalCodingSpace,
  PersonalCodingView,
} from "./contracts";
import {
  buildFocusPrefix,
  createPersonalCodingStream,
  deriveSessionTitle,
  ensureOpenCodeSession,
  loadAllPersonalSessions,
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
type OpenCodeClient = ReturnType<typeof createOpenCodeClient>;
type SessionRow = Awaited<ReturnType<typeof loadPersonalSessions>>[number];

export type PersonalCodingDeps = Partial<{
  clientFor: (attemptID: string) => OpenCodeClient;
  stream: ReturnType<typeof createPersonalCodingStream>;
  resolveWorkspace: typeof resolvePersonalWorkspace;
  resolveModel: typeof resolveCodingModel;
  loadSessions: (
    database: Database,
    workspaceID: string,
    space: PersonalCodingSpace,
  ) => Promise<SessionRow[]>;
  loadAllSessions: (
    database: Database,
    workspaceID: string,
  ) => Promise<Awaited<ReturnType<typeof loadAllPersonalSessions>>>;
  readGitStatus: typeof readPersonalGitStatus;
  assertSpendingBudget: (input: {
    projectID: string;
    userID: string;
    modelID: string;
    modelConnection?: { connectionID: string; version: number } | undefined;
  }) => Promise<void>;
  prepareUsage: (input: {
    operationID: string;
    projectID: string;
    userID: string;
    modelID: string;
    modelConnection?: { connectionID: string; version: number } | undefined;
    client: OpenCodeClient;
    root: string;
  }) => Promise<void>;
  settleUsage: (
    operationID: string,
    client: OpenCodeClient,
    root: string,
    outcome: "completed" | "failed" | "interrupted" | "unknown",
  ) => Promise<void>;
}>;

function selectWorkspaceState(
  connected: boolean,
  attemptState: string | null,
): "ready" | "waking" | "stopped" | "failed" {
  if (connected) return "ready";
  if (isRuntimePreparingState(attemptState) || attemptState === "ready") return "waking";
  return attemptState === "failed" ? "failed" : "stopped";
}

const mapSessionSummaries = (
  rows: ReadonlyArray<{
    id: string;
    space: PersonalCodingSpace;
    title: string;
    state: PersonalCodingSessionSummary["state"];
    updatedAt: Date;
  }>,
): PersonalCodingSessionSummary[] =>
  rows.map((s) => ({
    id: s.id,
    space: s.space,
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

export function createPersonalCoding(
  database: Database,
  hub: Pick<RuntimeHub, "connected" | "request" | "parentOperation">,
  deps?: PersonalCodingDeps,
) {
  const modelSettings = createModelSettingsController(database);
  const git = createPersonalGit(database, hub);
  const clientFor =
    deps?.clientFor ??
    ((attemptID: string) =>
      createOpenCodeClient((request, path) => hub.request(attemptID, "agent", request, path)));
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
  const loadAllSessions = deps?.loadAllSessions ?? loadAllPersonalSessions;
  const readGitStatus = deps?.readGitStatus ?? readPersonalGitStatus;
  const assertSpendingBudget: NonNullable<PersonalCodingDeps["assertSpendingBudget"]> =
    deps?.assertSpendingBudget ??
    (async (budgetInput) => {
      await assertSpendingBudgetIn(database, database.client, {
        ...budgetInput,
        purpose: "coding",
      });
    });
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

  async function readView(
    userID: string,
    workspaceID: string,
    rawOptions?: z.input<typeof personalCodingViewInput>,
    forceSync = false,
  ): Promise<PersonalCodingView> {
    const options = personalCodingViewInput.parse(rawOptions ?? {});
    const space: PersonalCodingSpace = options.space ?? "ide";
    const target = await resolveWorkspace(database, workspaceID, userID, false);
    const sessions = await loadSessions(database, workspaceID, space);
    const activeRow = pickSession(sessions, options.sessionId);
    const base = {
      workspaceID,
      space,
      sessionId: activeRow?.id ?? null,
      sessionTitle: activeRow?.title || "",
      sessions: mapSessionSummaries(sessions),
      lastError: activeRow?.lastError ?? null,
    };

    if (!isReady(target, true)) {
      return {
        ...base,
        available: false,
        workspaceState: selectWorkspaceState(false, target.attemptState),
        state: activeRow?.state ?? "idle",
        messages: activeRow ? await loadSessionCachedMessages(database, activeRow) : [],
        pendingForm: null,
        dirtyFiles: [],
        branch: null,
        canUndoLast: Boolean(activeRow?.lastCheckpointTree),
      };
    }

    const [{ state, messages, checkpoint }, gitStatus, pendingForm] = await Promise.all([
      resolveConnectedSession(target.attemptID, activeRow, forceSync),
      readGitStatus(git, workspaceID, userID),
      activeRow
        ? readPendingForm(clientFor(target.attemptID), activeRow.opencodeSessionId)
        : Promise.resolve(null),
    ]);
    return {
      ...base,
      available: true,
      workspaceState: "ready",
      state,
      messages,
      pendingForm,
      dirtyFiles: gitStatus ? parseDirtyFiles(gitStatus.files) : [],
      branch: gitStatus?.branch ?? null,
      canUndoLast: Boolean(checkpoint),
    };
  }

  async function notifyAndRead(
    userID: string,
    workspaceID: string,
    projectID: string,
    space: PersonalCodingSpace,
    sessionId?: string,
    forceSync = false,
  ) {
    await notifyPersonalCoding(database, projectID, workspaceID, userID);
    return readView(userID, workspaceID, { space, ...(sessionId ? { sessionId } : {}) }, forceSync);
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
    if (params.hasExistingSession) {
      try {
        await client.session.update(
          { sessionID: params.sessionID, permissions: sessionPermissionsForMode(params.mode) },
          { signal: AbortSignal.timeout(4_000) },
        );
        return;
      } catch {
        /* Fall back to full session creation when absent or restarted. */
      }
    }
    const [workspaceResult, openCodeModelID] = await Promise.all([
      readOpenCodeWorkspace(client).then(
        (ws) => ({ ok: true as const, location: ws.location }),
        () => ({ ok: false as const }),
      ),
      resolveOpenCodeModelID(client, params.modelId),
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
    const space: PersonalCodingSpace = action.input.space ?? "ide";
    const target = await resolveWorkspace(database, workspaceID, userID, true);
    if (!isReady(target, true))
      throw new CommandError(
        "unavailable",
        action.kind === "reply"
          ? "Workspace must be awake to answer this question."
          : "Workspace must be awake to dismiss this question.",
      );
    const session = pickSession(
      await loadSessions(database, workspaceID, space),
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
    return notifyAndRead(userID, workspaceID, target.projectID, space, session.id);
  }

  async function dispatchPrompt(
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
      await client.session.prompt(
        {
          sessionID: params.sessionID,
          id: params.promptID,
          text: params.promptText,
          delivery: params.delivery,
          resume: true,
        },
        { signal: AbortSignal.timeout(10_000) },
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

  function buildPromptedView(params: {
    workspaceID: string;
    space: PersonalCodingSpace;
    rowID: string;
    title: string;
    nowMS: number;
    sessions: readonly SessionRow[];
    messages: PersonalCodingView["messages"];
    gitStatus: Awaited<ReturnType<typeof readPersonalGitStatus>>;
    canUndoLast: boolean;
  }): PersonalCodingView {
    const updatedSummary: PersonalCodingSessionSummary = {
      id: params.rowID,
      space: params.space,
      title: params.title || "New session",
      state: "working",
      updatedAt: new Date(params.nowMS).toISOString(),
    };
    return {
      workspaceID: params.workspaceID,
      space: params.space,
      sessionId: params.rowID,
      sessionTitle: params.title,
      sessions: [
        updatedSummary,
        ...mapSessionSummaries(params.sessions).filter((s) => s.id !== params.rowID),
      ],
      lastError: null,
      available: true,
      workspaceState: "ready",
      state: "working",
      messages: params.messages,
      pendingForm: null,
      dirtyFiles: params.gitStatus ? parseDirtyFiles(params.gitStatus.files) : [],
      branch: params.gitStatus?.branch ?? null,
      canUndoLast: params.canUndoLast,
    };
  }

  return {
    async listSessions(
      userID: string,
      workspaceID: string,
    ): Promise<PersonalCodingSessionSummary[]> {
      await resolveWorkspace(database, workspaceID, userID, false);
      return mapSessionSummaries(await loadAllSessions(database, workspaceID));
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
      const space: PersonalCodingSpace = input.space ?? "ide";
      const target = await resolveWorkspace(database, workspaceID, userID, true);
      if (!isReady(target, true))
        throw new CommandError("unavailable", "Workspace is waking up — please retry in a moment.");

      const [resolvedModel, sessions] = await Promise.all([
        resolveModel(database, modelSettings, target.projectID, userID),
        loadSessions(database, workspaceID, space),
      ]);
      const existing = pickSession(sessions, input.sessionId);
      const rowID = existing?.id ?? crypto.randomUUID();
      const sessionID = existing?.opencodeSessionId ?? newSessionID();
      const promptID = newPromptID();
      const client = clientFor(target.attemptID);
      const promptText = `${buildFocusPrefix(input.studioFocus)}${input.text}`;

      if (existing?.state === "working" && input.delivery === "steer") {
        try {
          await client.session.prompt(
            { sessionID, id: promptID, text: promptText, delivery: "steer", resume: true },
            { signal: AbortSignal.timeout(10_000) },
          );
        } catch (cause) {
          throw new CommandError(
            "unavailable",
            cause instanceof Error ? cause.message : "Could not steer coding session",
          );
        }
        return readView(userID, workspaceID, { space, sessionId: rowID }, true);
      }

      const [, prevCached] = await Promise.all([
        assertSpendingBudget({
          projectID: target.projectID,
          userID,
          modelID: resolvedModel.modelId,
          modelConnection: resolvedModel.modelConnection,
        }),
        existing ? loadSessionCachedMessages(database, existing) : Promise.resolve([]),
      ]);
      await ensureSessionReady(client, {
        hasExistingSession: Boolean(existing?.opencodeSessionId),
        sessionID,
        title: existing?.title || `Kabiro ${space}`,
        modelId: resolvedModel.modelId,
        mode: input.mode,
      });

      const title = existing?.title || deriveSessionTitle(input.text, input.studioFocus);
      const nowMS = Date.now();
      const nextCached = [
        ...prevCached,
        {
          id: promptID,
          role: "user" as const,
          text: input.text,
          ...(input.studioFocus ? { studioFocus: input.studioFocus } : {}),
          tools: [],
          createdAt: nowMS,
        },
      ].slice(-50);

      await upsertCodingSession(database, {
        existing: Boolean(existing),
        rowID,
        workspaceID,
        space,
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
        client,
        root: sessionID,
      }).catch(() => {});

      const gitStatusPromise = readGitStatus(git, workspaceID, userID);
      await dispatchPrompt(client, {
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
      const gitStatus = await gitStatusPromise;
      return buildPromptedView({
        workspaceID,
        space,
        rowID,
        title,
        nowMS,
        sessions,
        messages: nextCached,
        gitStatus,
        canUndoLast: true,
      });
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
      const options = personalCodingViewInput.parse(rawOptions ?? {});
      const space: PersonalCodingSpace = options.space ?? "ide";
      const target = await resolveWorkspace(database, workspaceID, userID, true);
      const session = pickSession(
        await loadSessions(database, workspaceID, space),
        options.sessionId,
      );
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
          const prevCached = await loadSessionCachedMessages(database, session);
          await syncSessionMessages(
            database,
            clientFor(target.attemptID),
            session.id,
            session.opencodeSessionId,
            prevCached,
            { markIdle: true, initialCheckpoint: session.lastCheckpointTree },
          );
        } else {
          await database.db
            .update(workspaceCodingSession)
            .set({ state: "idle", activePromptId: null, updatedAt: query`now()` })
            .where(eq(workspaceCodingSession.id, session.id));
          return notifyAndRead(userID, workspaceID, target.projectID, space, session.id);
        }
      }
      return readView(userID, workspaceID, {
        space,
        ...(session?.id ? { sessionId: session.id } : {}),
      });
    },

    async reset(
      userID: string,
      workspaceID: string,
      rawOptions?: z.input<typeof personalCodingViewInput>,
    ): Promise<PersonalCodingView> {
      const space: PersonalCodingSpace =
        personalCodingViewInput.parse(rawOptions ?? {}).space ?? "ide";
      const target = await resolveWorkspace(database, workspaceID, userID, true);
      const newRowID = crypto.randomUUID();
      await database.db.insert(workspaceCodingSession).values({
        id: newRowID,
        workspaceId: workspaceID,
        space,
        title: "",
        runtimeAttemptId: target.attemptID ?? null,
        opencodeSessionId: newSessionID(),
        state: "idle",
        cachedMessages: [],
      });
      return notifyAndRead(userID, workspaceID, target.projectID, space, newRowID);
    },

    async undoLast(
      userID: string,
      workspaceID: string,
      rawOptions?: z.input<typeof personalCodingViewInput>,
    ): Promise<PersonalCodingView> {
      const options = personalCodingViewInput.parse(rawOptions ?? {});
      const space: PersonalCodingSpace = options.space ?? "ide";
      const target = await resolveWorkspace(database, workspaceID, userID, true);
      if (!isReady(target, false))
        throw new CommandError("unavailable", "Workspace must be awake to undo the last turn.");
      const session = pickSession(
        await loadSessions(database, workspaceID, space),
        options.sessionId,
      );
      if (!session?.lastCheckpointTree)
        throw new CommandError("conflict", "No previous turn checkpoint is available to undo.");
      const client = clientFor(target.attemptID);
      await client.session.revert.stage(
        { sessionID: session.opencodeSessionId, messageID: session.lastCheckpointTree },
        { signal: AbortSignal.timeout(10_000) },
      );
      await client.session.revert.commit(
        { sessionID: session.opencodeSessionId },
        { signal: AbortSignal.timeout(10_000) },
      );
      await database.db
        .update(workspaceCodingSession)
        .set({ lastCheckpointTree: null, updatedAt: query`now()` })
        .where(eq(workspaceCodingSession.id, session.id));
      return notifyAndRead(userID, workspaceID, target.projectID, space, session.id, true);
    },

    async diffFile(
      userID: string,
      workspaceID: string,
      path: string,
    ): Promise<{ path: string; diff: string }> {
      await resolveWorkspace(database, workspaceID, userID, false);
      return { path, diff: (await git.diff(workspaceID, userID, path)).diff };
    },

    async discard(
      userID: string,
      workspaceID: string,
      path?: string,
      rawOptions?: z.input<typeof personalCodingViewInput>,
    ): Promise<PersonalCodingView> {
      const options = personalCodingViewInput.parse(rawOptions ?? {});
      const space: PersonalCodingSpace = options.space ?? "ide";
      const target = await resolveWorkspace(database, workspaceID, userID, true);
      const status = await readGitStatus(git, workspaceID, userID);
      const matched = path ? (status?.files.filter((i) => i.path === path) ?? []) : [];
      const items = path
        ? matched.length > 0
          ? matched
          : [{ path, status: " M" }]
        : (status?.files ?? []);
      const isStaged = (item: { status: string }) =>
        Boolean(item.status[0] && item.status[0] !== " " && item.status[0] !== "?");
      const stagedPaths = items.filter(isStaged).map((i) => i.path);
      if (stagedPaths.length > 0) {
        await git.mutate(workspaceID, userID, "unstage", {
          commandID: crypto.randomUUID(),
          ...(path ? { paths: stagedPaths } : {}),
          skipEnrich: true,
        });
      }
      const discardPaths = items.map((i) => i.path);
      if (discardPaths.length > 0) {
        await git.mutate(workspaceID, userID, "discard", {
          commandID: crypto.randomUUID(),
          paths: discardPaths,
          skipEnrich: true,
          ...(status?.head ? { expectedHead: status.head } : {}),
        });
      }
      return notifyAndRead(userID, workspaceID, target.projectID, space, options.sessionId);
    },

    async shipToReview(
      userID: string,
      workspaceID: string,
      rawInput?: z.input<typeof personalCodingShipInput>,
    ): Promise<{ ticketId: string; changeId: string; branch: string; commitSha: string }> {
      const input = personalCodingShipInput.parse(rawInput ?? {});
      const target = await resolveWorkspace(database, workspaceID, userID, true);
      if (!isReady(target, false))
        throw new CommandError("unavailable", "Workspace must be awake to ship changes.");
      return shipWorkspaceToReview(database, git, {
        userID,
        workspaceID,
        projectID: target.projectID,
        space: input.space ?? "system",
        requestedTitle: input.title,
      });
    },
  };
}
