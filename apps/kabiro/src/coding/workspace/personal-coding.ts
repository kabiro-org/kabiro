import { eq, sql as query } from "drizzle-orm";
import type { z } from "zod";
import type { createDatabase } from "#db/client";
import { notifyInvalidation } from "#db/invalidation";
import { workspaceCodingSession } from "#db/schema";
import { createOpenCodeClient, readOpenCodeWorkspace } from "../../agents/agent/api";
import { createModelSettingsController } from "../../agents/models/api";
import { CommandError } from "../../shared/command-error";
import type { RuntimeHub } from "../runtime/api";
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

type PersonalCodingContext = {
  database: Database;
  hub: Pick<RuntimeHub, "connected" | "request" | "parentOperation">;
  modelSettings: ReturnType<typeof createModelSettingsController>;
  git: ReturnType<typeof createPersonalGit>;
  clientFor: (attemptID: string) => ReturnType<typeof createOpenCodeClient>;
  stream: ReturnType<typeof createPersonalCodingStream>;
  resolveWorkspace: typeof resolvePersonalWorkspace;
  resolveModel: typeof resolveCodingModel;
  loadSessions: (
    database: Database,
    workspaceID: string,
    space: PersonalCodingSpace,
  ) => Promise<Awaited<ReturnType<typeof loadPersonalSessions>>>;
  loadAllSessions: (
    database: Database,
    workspaceID: string,
  ) => Promise<Awaited<ReturnType<typeof loadAllPersonalSessions>>>;
  readGitStatus: typeof readPersonalGitStatus;
};

export type PersonalCodingDeps = Partial<
  Pick<
    PersonalCodingContext,
    | "clientFor"
    | "resolveWorkspace"
    | "resolveModel"
    | "loadSessions"
    | "loadAllSessions"
    | "readGitStatus"
    | "stream"
  >
>;

export function selectWorkspaceState(
  connected: boolean,
  attemptState: string | null,
): "ready" | "waking" | "stopped" | "failed" {
  if (connected) return "ready";
  if (
    attemptState === "create-intended" ||
    attemptState === "starting" ||
    attemptState === "resuming" ||
    attemptState === "ready"
  )
    return "waking";
  if (attemptState === "failed") return "failed";
  return "stopped";
}

async function resolveConnectedSession(
  ctx: PersonalCodingContext,
  attemptID: string,
  activeRow: Awaited<ReturnType<typeof loadPersonalSessions>>[number] | undefined,
  forceSync: boolean,
) {
  const state: "idle" | "working" | "failed" = activeRow?.state ?? "idle";
  const messages = activeRow ? await loadSessionCachedMessages(ctx.database, activeRow) : [];
  const checkpoint = activeRow?.lastCheckpointTree ?? null;
  if (!activeRow || (!forceSync && state !== "working" && messages.length > 0)) {
    return { state, messages, checkpoint };
  }
  const nextState =
    state === "working"
      ? await ctx.stream.syncRunningState(activeRow.id, attemptID, activeRow.opencodeSessionId)
      : state;
  const result = await syncSessionMessages(
    ctx.database,
    ctx.clientFor(attemptID),
    activeRow.id,
    activeRow.opencodeSessionId,
    messages,
    {
      initialCheckpoint: checkpoint,
      skipIfUnchanged: true,
      persist: nextState !== "working",
    },
  );
  return { state: nextState, ...result };
}

async function readPersonalCodingView(
  ctx: PersonalCodingContext,
  userID: string,
  workspaceID: string,
  rawOptions?: z.input<typeof personalCodingViewInput>,
  forceSync = false,
): Promise<PersonalCodingView> {
  const options = personalCodingViewInput.parse(rawOptions ?? {});
  const space: PersonalCodingSpace = options.space ?? "ide";
  const target = await ctx.resolveWorkspace(ctx.database, workspaceID, userID, false);
  const connected = Boolean(
    target.attemptID && target.attemptState === "ready" && ctx.hub.connected(target.attemptID),
  );
  const workspaceState = selectWorkspaceState(connected, target.attemptState);
  const sessions = await ctx.loadSessions(ctx.database, workspaceID, space);
  const activeRow =
    (options.sessionId ? sessions.find((s) => s.id === options.sessionId) : undefined) ??
    sessions[0];
  const sessionSummaries: PersonalCodingSessionSummary[] = sessions.map((s) => ({
    id: s.id,
    space: s.space,
    title: s.title || "New session",
    state: s.state,
    updatedAt: s.updatedAt.toISOString(),
  }));

  // 0ms Postgres cached history even while the workspace is asleep/waking!
  if (!connected || !target.attemptID) {
    return {
      workspaceID,
      space,
      sessionId: activeRow?.id ?? null,
      sessionTitle: activeRow?.title || "",
      sessions: sessionSummaries,
      available: false,
      workspaceState,
      state: activeRow?.state ?? "idle",
      lastError: activeRow?.lastError ?? null,
      messages: activeRow ? await loadSessionCachedMessages(ctx.database, activeRow) : [],
      pendingForm: null,
      dirtyFiles: [],
      branch: null,
      canUndoLast: Boolean(activeRow?.lastCheckpointTree),
    };
  }

  const [{ state, messages, checkpoint }, gitStatus, pendingForm] = await Promise.all([
    resolveConnectedSession(ctx, target.attemptID, activeRow, forceSync),
    ctx.readGitStatus(ctx.git, workspaceID, userID),
    activeRow
      ? readPendingForm(ctx.clientFor(target.attemptID), activeRow.opencodeSessionId)
      : Promise.resolve(null),
  ]);

  return {
    workspaceID,
    space,
    sessionId: activeRow?.id ?? null,
    sessionTitle: activeRow?.title || "",
    sessions: sessionSummaries,
    available: true,
    workspaceState: "ready",
    state,
    lastError: activeRow?.lastError ?? null,
    messages,
    pendingForm,
    dirtyFiles: gitStatus ? parseDirtyFiles(gitStatus.files) : [],
    branch: gitStatus?.branch ?? null,
    canUndoLast: Boolean(checkpoint),
  };
}

async function ensureSessionReadyForPrompt(
  client: ReturnType<typeof createOpenCodeClient>,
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
        {
          sessionID: params.sessionID,
          permissions: sessionPermissionsForMode(params.mode),
        },
        { signal: AbortSignal.timeout(4_000) },
      );
      return;
    } catch {
      // Fall back to full session creation when the session is absent or restarted.
    }
  }
  const [workspaceResult, openCodeModelID] = await Promise.all([
    readOpenCodeWorkspace(client).then(
      (ws) => ({ ok: true as const, location: ws.location }),
      () => ({ ok: false as const }),
    ),
    resolveOpenCodeModelID(client, params.modelId),
  ]);
  if (!workspaceResult.ok) {
    throw new CommandError(
      "unavailable",
      "Coding Agent is starting in your Personal Workspace. Retry in a moment.",
    );
  }
  await ensureOpenCodeSession(client, {
    sessionID: params.sessionID,
    title: params.title,
    location: workspaceResult.location,
    modelID: openCodeModelID,
    mode: params.mode,
  });
}

async function promptPersonalCoding(
  ctx: PersonalCodingContext,
  userID: string,
  workspaceID: string,
  raw: z.input<typeof personalCodingPromptInput>,
): Promise<PersonalCodingView> {
  const input = personalCodingPromptInput.parse(raw);
  const space: PersonalCodingSpace = input.space ?? "ide";
  const target = await ctx.resolveWorkspace(ctx.database, workspaceID, userID, true);
  if (
    !target.attemptID ||
    target.attemptState !== "ready" ||
    !ctx.hub.connected(target.attemptID)
  ) {
    throw new CommandError("unavailable", "Workspace is waking up — please retry in a moment.");
  }

  const resolvedModel = await ctx.resolveModel(
    ctx.database,
    ctx.modelSettings,
    target.projectID,
    userID,
  );
  const existingList = await ctx.loadSessions(ctx.database, workspaceID, space);
  const existing =
    (input.sessionId ? existingList.find((s) => s.id === input.sessionId) : undefined) ??
    existingList[0];

  const rowID = existing?.id ?? crypto.randomUUID();
  const sessionID = existing?.opencodeSessionId ?? newSessionID();
  const promptID = newPromptID();
  const client = ctx.clientFor(target.attemptID);

  // Mid-turn steer into an already-working session: inject without clobbering in-flight cached messages
  // or flipping the running session to "failed" on transient transport errors.
  if (existing?.state === "working" && input.delivery === "steer") {
    try {
      await client.session.prompt(
        {
          sessionID,
          id: promptID,
          text: `${buildFocusPrefix(input.studioFocus)}${input.text}`,
          delivery: "steer",
          resume: true,
        },
        { signal: AbortSignal.timeout(10_000) },
      );
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : "Could not steer coding session";
      throw new CommandError("unavailable", message);
    }
    return readPersonalCodingView(ctx, userID, workspaceID, { space, sessionId: rowID }, true);
  }

  await ensureSessionReadyForPrompt(client, {
    hasExistingSession: Boolean(existing?.opencodeSessionId),
    sessionID,
    title: existing?.title || `Kabiro ${space}`,
    modelId: resolvedModel.modelId,
    mode: input.mode,
  });

  const prevCached = existing ? await loadSessionCachedMessages(ctx.database, existing) : [];
  const nextCached = [
    ...prevCached,
    {
      id: promptID,
      role: "user" as const,
      text: input.text,
      ...(input.studioFocus ? { studioFocus: input.studioFocus } : {}),
      tools: [],
      createdAt: Date.now(),
    },
  ].slice(-50);

  await upsertCodingSession(ctx.database, {
    existing: Boolean(existing),
    rowID,
    workspaceID,
    space,
    title: existing?.title || deriveSessionTitle(input.text, input.studioFocus),
    attemptID: target.attemptID,
    sessionID,
    promptID,
    modelId: resolvedModel.modelId,
    modelConnection: resolvedModel.modelConnection,
    nextCached,
  });

  try {
    await client.session.prompt(
      {
        sessionID,
        id: promptID,
        text: `${buildFocusPrefix(input.studioFocus)}${input.text}`,
        delivery: input.delivery ?? "queue",
        resume: true,
      },
      { signal: AbortSignal.timeout(10_000) },
    );
  } catch (cause) {
    const message = cause instanceof Error ? cause.message : "Could not send coding prompt";
    await ctx.database.db
      .update(workspaceCodingSession)
      .set({
        state: "failed",
        activePromptId: null,
        lastError: message,
        updatedAt: query`now()`,
      })
      .where(eq(workspaceCodingSession.id, rowID));
    await notifyInvalidation(ctx.database.db, {
      projectId: target.projectID,
      scope: "personal-coding",
      resourceId: workspaceID,
      audience: userID,
    });
    throw new CommandError("unavailable", message);
  }

  ctx.stream.startWatcher(rowID, target.attemptID, sessionID, nextCached, {
    workspaceID,
    projectID: target.projectID,
    userID,
  });
  return readPersonalCodingView(ctx, userID, workspaceID, { space, sessionId: rowID });
}

async function resolveSessionForForm(
  ctx: PersonalCodingContext,
  userID: string,
  workspaceID: string,
  space: PersonalCodingSpace,
  sessionId: string | undefined,
  unavailableMessage: string,
) {
  const target = await ctx.resolveWorkspace(ctx.database, workspaceID, userID, true);
  if (
    !target.attemptID ||
    target.attemptState !== "ready" ||
    !ctx.hub.connected(target.attemptID)
  ) {
    throw new CommandError("unavailable", unavailableMessage);
  }
  const sessions = await ctx.loadSessions(ctx.database, workspaceID, space);
  const session =
    (sessionId
      ? sessions.find((s) => s.id === sessionId || s.opencodeSessionId === sessionId)
      : undefined) ?? sessions[0];
  if (!session) throw new CommandError("not-found", "Coding session not found.");
  return { target, attemptID: target.attemptID, session };
}

async function resumeAfterFormInteraction(
  ctx: PersonalCodingContext,
  params: {
    userID: string;
    workspaceID: string;
    projectID: string;
    attemptID: string;
    space: PersonalCodingSpace;
    session: Awaited<ReturnType<typeof loadPersonalSessions>>[number];
  },
): Promise<PersonalCodingView> {
  const prevCached = await loadSessionCachedMessages(ctx.database, params.session);
  await ctx.database.db
    .update(workspaceCodingSession)
    .set({ state: "working", lastError: null, updatedAt: query`now()` })
    .where(eq(workspaceCodingSession.id, params.session.id));
  await notifyInvalidation(ctx.database.db, {
    projectId: params.projectID,
    scope: "personal-coding",
    resourceId: params.workspaceID,
    audience: params.userID,
  });
  ctx.stream.startWatcher(
    params.session.id,
    params.attemptID,
    params.session.opencodeSessionId,
    prevCached,
    {
      workspaceID: params.workspaceID,
      projectID: params.projectID,
      userID: params.userID,
    },
  );
  return readPersonalCodingView(ctx, params.userID, params.workspaceID, {
    space: params.space,
    sessionId: params.session.id,
  });
}

async function replyPersonalCodingForm(
  ctx: PersonalCodingContext,
  userID: string,
  workspaceID: string,
  raw: z.input<typeof personalCodingFormReplyInput>,
): Promise<PersonalCodingView> {
  const input = personalCodingFormReplyInput.parse(raw);
  const space: PersonalCodingSpace = input.space ?? "ide";
  const { target, attemptID, session } = await resolveSessionForForm(
    ctx,
    userID,
    workspaceID,
    space,
    input.sessionId,
    "Workspace must be awake to answer this question.",
  );
  await ctx.clientFor(attemptID).session.form.reply(
    {
      sessionID: session.opencodeSessionId,
      formID: input.formID,
      answer: input.answer,
    },
    { signal: AbortSignal.timeout(10_000) },
  );
  return resumeAfterFormInteraction(ctx, {
    userID,
    workspaceID,
    projectID: target.projectID,
    attemptID,
    space,
    session,
  });
}

async function cancelPersonalCodingForm(
  ctx: PersonalCodingContext,
  userID: string,
  workspaceID: string,
  raw: z.input<typeof personalCodingFormCancelInput>,
): Promise<PersonalCodingView> {
  const input = personalCodingFormCancelInput.parse(raw);
  const space: PersonalCodingSpace = input.space ?? "ide";
  const { target, attemptID, session } = await resolveSessionForForm(
    ctx,
    userID,
    workspaceID,
    space,
    input.sessionId,
    "Workspace must be awake to dismiss this question.",
  );
  await ctx.clientFor(attemptID).session.form.cancel(
    {
      sessionID: session.opencodeSessionId,
      formID: input.formID,
      ...(input.message !== undefined ? { message: input.message } : {}),
    },
    { signal: AbortSignal.timeout(10_000) },
  );
  return resumeAfterFormInteraction(ctx, {
    userID,
    workspaceID,
    projectID: target.projectID,
    attemptID,
    space,
    session,
  });
}

async function stopPersonalCodingSession(
  ctx: PersonalCodingContext,
  userID: string,
  workspaceID: string,
  rawOptions?: z.input<typeof personalCodingViewInput>,
): Promise<PersonalCodingView> {
  const options = personalCodingViewInput.parse(rawOptions ?? {});
  const space: PersonalCodingSpace = options.space ?? "ide";
  const target = await ctx.resolveWorkspace(ctx.database, workspaceID, userID, true);
  const sessions = await ctx.loadSessions(ctx.database, workspaceID, space);
  const session =
    (options.sessionId ? sessions.find((s) => s.id === options.sessionId) : undefined) ??
    sessions[0];
  if (session) {
    ctx.stream.stopWatcher(session.id);
    if (target.attemptID && ctx.hub.connected(target.attemptID)) {
      try {
        await ctx
          .clientFor(target.attemptID)
          .session.interrupt(
            { sessionID: session.opencodeSessionId },
            { signal: AbortSignal.timeout(4_000) },
          );
      } catch (cause) {
        console.debug("personal-coding: interrupt ignored for idle session", cause);
      }
      const prevCached = await loadSessionCachedMessages(ctx.database, session);
      await syncSessionMessages(
        ctx.database,
        ctx.clientFor(target.attemptID),
        session.id,
        session.opencodeSessionId,
        prevCached,
        { markIdle: true, initialCheckpoint: session.lastCheckpointTree },
      );
    } else {
      await ctx.database.db
        .update(workspaceCodingSession)
        .set({ state: "idle", activePromptId: null, updatedAt: query`now()` })
        .where(eq(workspaceCodingSession.id, session.id));
      await notifyInvalidation(ctx.database.db, {
        projectId: target.projectID,
        scope: "personal-coding",
        resourceId: workspaceID,
        audience: userID,
      });
    }
  }
  return readPersonalCodingView(ctx, userID, workspaceID, {
    space,
    ...(session?.id ? { sessionId: session.id } : {}),
  });
}

async function resetPersonalCodingSession(
  ctx: PersonalCodingContext,
  userID: string,
  workspaceID: string,
  rawOptions?: z.input<typeof personalCodingViewInput>,
): Promise<PersonalCodingView> {
  const options = personalCodingViewInput.parse(rawOptions ?? {});
  const space: PersonalCodingSpace = options.space ?? "ide";
  const target = await ctx.resolveWorkspace(ctx.database, workspaceID, userID, true);
  const newRowID = crypto.randomUUID();
  await ctx.database.db.insert(workspaceCodingSession).values({
    id: newRowID,
    workspaceId: workspaceID,
    space,
    title: "",
    runtimeAttemptId: target.attemptID ?? null,
    opencodeSessionId: newSessionID(),
    state: "idle",
    cachedMessages: [],
  });
  await notifyInvalidation(ctx.database.db, {
    projectId: target.projectID,
    scope: "personal-coding",
    resourceId: workspaceID,
    audience: userID,
  });
  return readPersonalCodingView(ctx, userID, workspaceID, { space, sessionId: newRowID });
}

async function undoLastPersonalTurn(
  ctx: PersonalCodingContext,
  userID: string,
  workspaceID: string,
  rawOptions?: z.input<typeof personalCodingViewInput>,
): Promise<PersonalCodingView> {
  const options = personalCodingViewInput.parse(rawOptions ?? {});
  const space: PersonalCodingSpace = options.space ?? "ide";
  const target = await ctx.resolveWorkspace(ctx.database, workspaceID, userID, true);
  if (!target.attemptID || !ctx.hub.connected(target.attemptID)) {
    throw new CommandError("unavailable", "Workspace must be awake to undo the last turn.");
  }
  const sessions = await ctx.loadSessions(ctx.database, workspaceID, space);
  const session =
    (options.sessionId ? sessions.find((s) => s.id === options.sessionId) : undefined) ??
    sessions[0];
  if (!session?.lastCheckpointTree) {
    throw new CommandError("conflict", "No previous turn checkpoint is available to undo.");
  }
  const client = ctx.clientFor(target.attemptID);
  await client.session.revert.stage(
    { sessionID: session.opencodeSessionId, messageID: session.lastCheckpointTree },
    { signal: AbortSignal.timeout(10_000) },
  );
  await client.session.revert.commit(
    { sessionID: session.opencodeSessionId },
    { signal: AbortSignal.timeout(10_000) },
  );
  await ctx.database.db
    .update(workspaceCodingSession)
    .set({ lastCheckpointTree: null, updatedAt: query`now()` })
    .where(eq(workspaceCodingSession.id, session.id));
  await notifyInvalidation(ctx.database.db, {
    projectId: target.projectID,
    scope: "personal-coding",
    resourceId: workspaceID,
    audience: userID,
  });
  return readPersonalCodingView(ctx, userID, workspaceID, { space, sessionId: session.id }, true);
}

async function discardPersonalChanges(
  ctx: PersonalCodingContext,
  userID: string,
  workspaceID: string,
  path?: string,
  rawOptions?: z.input<typeof personalCodingViewInput>,
): Promise<PersonalCodingView> {
  const options = personalCodingViewInput.parse(rawOptions ?? {});
  const space: PersonalCodingSpace = options.space ?? "ide";
  await ctx.resolveWorkspace(ctx.database, workspaceID, userID, true);
  if (path) {
    await ctx.git.mutate(workspaceID, userID, "discard", {
      commandID: crypto.randomUUID(),
      path,
    });
  } else {
    const status = await ctx.readGitStatus(ctx.git, workspaceID, userID);
    for (const item of status?.files ?? []) {
      await ctx.git.mutate(workspaceID, userID, "discard", {
        commandID: crypto.randomUUID(),
        path: item.path,
      });
    }
  }
  return readPersonalCodingView(ctx, userID, workspaceID, {
    space,
    ...(options.sessionId ? { sessionId: options.sessionId } : {}),
  });
}

export function createPersonalCoding(
  database: Database,
  hub: Pick<RuntimeHub, "connected" | "request" | "parentOperation">,
  deps?: PersonalCodingDeps,
) {
  const clientFor =
    deps?.clientFor ??
    ((attemptID: string) =>
      createOpenCodeClient((request, path) => hub.request(attemptID, "agent", request, path)));
  const ctx: PersonalCodingContext = {
    database,
    hub,
    modelSettings: createModelSettingsController(database),
    git: createPersonalGit(database, hub),
    clientFor,
    stream: deps?.stream ?? createPersonalCodingStream(database, clientFor),
    resolveWorkspace: deps?.resolveWorkspace ?? resolvePersonalWorkspace,
    resolveModel: deps?.resolveModel ?? resolveCodingModel,
    loadSessions: deps?.loadSessions ?? loadPersonalSessions,
    loadAllSessions: deps?.loadAllSessions ?? loadAllPersonalSessions,
    readGitStatus: deps?.readGitStatus ?? readPersonalGitStatus,
  };

  return {
    listSessions: async (
      userID: string,
      workspaceID: string,
    ): Promise<PersonalCodingSessionSummary[]> => {
      await ctx.resolveWorkspace(database, workspaceID, userID, false);
      const rows = await ctx.loadAllSessions(database, workspaceID);
      return rows.map((s) => ({
        id: s.id,
        space: s.space,
        title: s.title || "New session",
        state: s.state,
        updatedAt: s.updatedAt.toISOString(),
      }));
    },
    view: (
      userID: string,
      workspaceID: string,
      rawOptions?: z.input<typeof personalCodingViewInput>,
    ) => readPersonalCodingView(ctx, userID, workspaceID, rawOptions),
    prompt: (userID: string, workspaceID: string, raw: z.input<typeof personalCodingPromptInput>) =>
      promptPersonalCoding(ctx, userID, workspaceID, raw),
    replyForm: (
      userID: string,
      workspaceID: string,
      raw: z.input<typeof personalCodingFormReplyInput>,
    ) => replyPersonalCodingForm(ctx, userID, workspaceID, raw),
    cancelForm: (
      userID: string,
      workspaceID: string,
      raw: z.input<typeof personalCodingFormCancelInput>,
    ) => cancelPersonalCodingForm(ctx, userID, workspaceID, raw),
    stop: (
      userID: string,
      workspaceID: string,
      rawOptions?: z.input<typeof personalCodingViewInput>,
    ) => stopPersonalCodingSession(ctx, userID, workspaceID, rawOptions),
    reset: (
      userID: string,
      workspaceID: string,
      rawOptions?: z.input<typeof personalCodingViewInput>,
    ) => resetPersonalCodingSession(ctx, userID, workspaceID, rawOptions),
    undoLast: (
      userID: string,
      workspaceID: string,
      rawOptions?: z.input<typeof personalCodingViewInput>,
    ) => undoLastPersonalTurn(ctx, userID, workspaceID, rawOptions),
    diffFile: async (
      userID: string,
      workspaceID: string,
      path: string,
    ): Promise<{ path: string; diff: string }> => {
      await ctx.resolveWorkspace(database, workspaceID, userID, false);
      const res = await ctx.git.diff(workspaceID, userID, path);
      return { path, diff: res.diff };
    },
    discard: (
      userID: string,
      workspaceID: string,
      path?: string,
      rawOptions?: z.input<typeof personalCodingViewInput>,
    ) => discardPersonalChanges(ctx, userID, workspaceID, path, rawOptions),
    shipToReview: async (
      userID: string,
      workspaceID: string,
      rawInput?: z.input<typeof personalCodingShipInput>,
    ): Promise<{ ticketId: string; changeId: string; branch: string; commitSha: string }> => {
      const input = personalCodingShipInput.parse(rawInput ?? {});
      const space: PersonalCodingSpace = input.space ?? "system";
      const target = await ctx.resolveWorkspace(database, workspaceID, userID, true);
      if (!target.attemptID || !hub.connected(target.attemptID)) {
        throw new CommandError("unavailable", "Workspace must be awake to ship changes.");
      }
      return shipWorkspaceToReview(database, ctx.git, {
        userID,
        workspaceID,
        projectID: target.projectID,
        space,
        requestedTitle: input.title,
      });
    },
  };
}
