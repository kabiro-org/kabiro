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
type SessionRow = Awaited<ReturnType<typeof loadPersonalSessions>>[number];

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
  ) => Promise<SessionRow[]>;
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
  return attemptState === "failed" ? "failed" : "stopped";
}

function isWorkspaceReady(
  hub: PersonalCodingContext["hub"],
  target: { attemptID: string | null; attemptState: string | null },
  requireReadyState = true,
): target is { attemptID: string; attemptState: string | null } {
  return Boolean(
    target.attemptID &&
      (!requireReadyState || target.attemptState === "ready") &&
      hub.connected(target.attemptID),
  );
}

function mapSessionSummaries(
  rows: ReadonlyArray<{
    id: string;
    space: PersonalCodingSpace;
    title: string;
    state: PersonalCodingSessionSummary["state"];
    updatedAt: Date;
  }>,
): PersonalCodingSessionSummary[] {
  return rows.map((s) => ({
    id: s.id,
    space: s.space,
    title: s.title || "New session",
    state: s.state,
    updatedAt: s.updatedAt.toISOString(),
  }));
}

function pickSession(
  sessions: readonly SessionRow[],
  sessionId: string | undefined,
  matchOpenCode = false,
): SessionRow | undefined {
  if (!sessionId) return sessions[0];
  return (
    sessions.find(
      (s) => s.id === sessionId || (matchOpenCode && s.opencodeSessionId === sessionId),
    ) ?? sessions[0]
  );
}

async function notifyPersonalCoding(
  database: Database,
  projectId: string,
  workspaceId: string,
  userId: string,
) {
  await notifyInvalidation(database.db, {
    projectId,
    scope: "personal-coding",
    resourceId: workspaceId,
    audience: userId,
  });
}

async function resolveConnectedSession(
  ctx: PersonalCodingContext,
  attemptID: string,
  activeRow: SessionRow | undefined,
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
  const connected = isWorkspaceReady(ctx.hub, target, true);
  const sessions = await ctx.loadSessions(ctx.database, workspaceID, space);
  const activeRow = pickSession(sessions, options.sessionId);
  const base = {
    workspaceID,
    space,
    sessionId: activeRow?.id ?? null,
    sessionTitle: activeRow?.title || "",
    sessions: mapSessionSummaries(sessions),
    lastError: activeRow?.lastError ?? null,
  };

  // 0ms Postgres cached history even while the workspace is asleep/waking!
  if (!connected || !target.attemptID) {
    return {
      ...base,
      available: false,
      workspaceState: selectWorkspaceState(false, target.attemptState),
      state: activeRow?.state ?? "idle",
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

async function notifyAndReadView(
  ctx: PersonalCodingContext,
  params: {
    userID: string;
    workspaceID: string;
    projectID: string;
    space: PersonalCodingSpace;
    sessionId?: string | undefined;
    forceSync?: boolean;
  },
): Promise<PersonalCodingView> {
  await notifyPersonalCoding(ctx.database, params.projectID, params.workspaceID, params.userID);
  return readPersonalCodingView(
    ctx,
    params.userID,
    params.workspaceID,
    { space: params.space, ...(params.sessionId ? { sessionId: params.sessionId } : {}) },
    params.forceSync ?? false,
  );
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
  if (!isWorkspaceReady(ctx.hub, target, true)) {
    throw new CommandError("unavailable", "Workspace is waking up — please retry in a moment.");
  }

  const resolvedModel = await ctx.resolveModel(
    ctx.database,
    ctx.modelSettings,
    target.projectID,
    userID,
  );
  const existing = pickSession(
    await ctx.loadSessions(ctx.database, workspaceID, space),
    input.sessionId,
  );
  const rowID = existing?.id ?? crypto.randomUUID();
  const sessionID = existing?.opencodeSessionId ?? newSessionID();
  const promptID = newPromptID();
  const client = ctx.clientFor(target.attemptID);
  const promptText = `${buildFocusPrefix(input.studioFocus)}${input.text}`;

  // Mid-turn steer into an already-working session: inject without clobbering in-flight cached messages
  // or flipping the running session to "failed" on transient transport errors.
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
    codingReasoning: resolvedModel.codingReasoning ?? "medium",
    modelConnection: resolvedModel.modelConnection,
    nextCached,
  });

  try {
    await client.session.prompt(
      {
        sessionID,
        id: promptID,
        text: promptText,
        delivery: input.delivery ?? "queue",
        resume: true,
      },
      { signal: AbortSignal.timeout(10_000) },
    );
  } catch (cause) {
    const message = cause instanceof Error ? cause.message : "Could not send coding prompt";
    await ctx.database.db
      .update(workspaceCodingSession)
      .set({ state: "failed", activePromptId: null, lastError: message, updatedAt: query`now()` })
      .where(eq(workspaceCodingSession.id, rowID));
    await notifyPersonalCoding(ctx.database, target.projectID, workspaceID, userID);
    throw new CommandError("unavailable", message);
  }

  ctx.stream.startWatcher(rowID, target.attemptID, sessionID, nextCached, {
    workspaceID,
    projectID: target.projectID,
    userID,
  });
  return readPersonalCodingView(ctx, userID, workspaceID, { space, sessionId: rowID });
}

async function submitPersonalCodingForm(
  ctx: PersonalCodingContext,
  userID: string,
  workspaceID: string,
  action:
    | { kind: "reply"; input: z.infer<typeof personalCodingFormReplyInput> }
    | { kind: "cancel"; input: z.infer<typeof personalCodingFormCancelInput> },
): Promise<PersonalCodingView> {
  const space: PersonalCodingSpace = action.input.space ?? "ide";
  const target = await ctx.resolveWorkspace(ctx.database, workspaceID, userID, true);
  if (!isWorkspaceReady(ctx.hub, target, true)) {
    throw new CommandError(
      "unavailable",
      action.kind === "reply"
        ? "Workspace must be awake to answer this question."
        : "Workspace must be awake to dismiss this question.",
    );
  }
  const session = pickSession(
    await ctx.loadSessions(ctx.database, workspaceID, space),
    action.input.sessionId,
    true,
  );
  if (!session) throw new CommandError("not-found", "Coding session not found.");

  const formClient = ctx.clientFor(target.attemptID).session.form;
  const signal = AbortSignal.timeout(10_000);
  if (action.kind === "reply") {
    await formClient.reply(
      {
        sessionID: session.opencodeSessionId,
        formID: action.input.formID,
        answer: action.input.answer,
      },
      { signal },
    );
  } else {
    await formClient.cancel(
      {
        sessionID: session.opencodeSessionId,
        formID: action.input.formID,
        ...(action.input.message !== undefined ? { message: action.input.message } : {}),
      },
      { signal },
    );
  }

  const prevCached = await loadSessionCachedMessages(ctx.database, session);
  await ctx.database.db
    .update(workspaceCodingSession)
    .set({ state: "working", lastError: null, updatedAt: query`now()` })
    .where(eq(workspaceCodingSession.id, session.id));
  ctx.stream.startWatcher(session.id, target.attemptID, session.opencodeSessionId, prevCached, {
    workspaceID,
    projectID: target.projectID,
    userID,
  });
  return notifyAndReadView(ctx, {
    userID,
    workspaceID,
    projectID: target.projectID,
    space,
    sessionId: session.id,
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
  const session = pickSession(
    await ctx.loadSessions(ctx.database, workspaceID, space),
    options.sessionId,
  );
  if (session) {
    ctx.stream.stopWatcher(session.id);
    if (isWorkspaceReady(ctx.hub, target, false)) {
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
      return notifyAndReadView(ctx, {
        userID,
        workspaceID,
        projectID: target.projectID,
        space,
        sessionId: session.id,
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
  return notifyAndReadView(ctx, {
    userID,
    workspaceID,
    projectID: target.projectID,
    space,
    sessionId: newRowID,
  });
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
  if (!isWorkspaceReady(ctx.hub, target, false)) {
    throw new CommandError("unavailable", "Workspace must be awake to undo the last turn.");
  }
  const session = pickSession(
    await ctx.loadSessions(ctx.database, workspaceID, space),
    options.sessionId,
  );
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
  return notifyAndReadView(ctx, {
    userID,
    workspaceID,
    projectID: target.projectID,
    space,
    sessionId: session.id,
    forceSync: true,
  });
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
  const target = await ctx.resolveWorkspace(ctx.database, workspaceID, userID, true);
  const status = await ctx.readGitStatus(ctx.git, workspaceID, userID);
  const matched = path ? (status?.files.filter((item) => item.path === path) ?? []) : [];
  const items = path
    ? matched.length > 0
      ? matched
      : [{ path, status: " M" }]
    : (status?.files ?? []);
  for (const item of items) {
    const staged = item.status[0] && item.status[0] !== " " && item.status[0] !== "?";
    if (staged) {
      await ctx.git.mutate(workspaceID, userID, "unstage", {
        commandID: crypto.randomUUID(),
        path: item.path,
      });
    }
    await ctx.git.mutate(workspaceID, userID, "discard", {
      commandID: crypto.randomUUID(),
      path: item.path,
      ...(status?.head ? { expectedHead: status.head } : {}),
    });
  }
  await notifyPersonalCoding(ctx.database, target.projectID, workspaceID, userID);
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
      return mapSessionSummaries(await ctx.loadAllSessions(database, workspaceID));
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
    ) =>
      submitPersonalCodingForm(ctx, userID, workspaceID, {
        kind: "reply",
        input: personalCodingFormReplyInput.parse(raw),
      }),
    cancelForm: (
      userID: string,
      workspaceID: string,
      raw: z.input<typeof personalCodingFormCancelInput>,
    ) =>
      submitPersonalCodingForm(ctx, userID, workspaceID, {
        kind: "cancel",
        input: personalCodingFormCancelInput.parse(raw),
      }),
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
      const target = await ctx.resolveWorkspace(database, workspaceID, userID, true);
      if (!isWorkspaceReady(hub, target, false)) {
        throw new CommandError("unavailable", "Workspace must be awake to ship changes.");
      }
      return shipWorkspaceToReview(database, ctx.git, {
        userID,
        workspaceID,
        projectID: target.projectID,
        space: input.space ?? "system",
        requestedTitle: input.title,
      });
    },
  };
}
