import { eq, sql as query } from "drizzle-orm";
import type { z } from "zod";
import type { createDatabase } from "#db/client";
import { workspaceCodingSession } from "#db/schema";
import { createOpenCodeClient, readOpenCodeWorkspace } from "../agent/api";
import { CommandError } from "../command-error";
import { createModelSettingsController } from "../models/api";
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
  loadPersonalSessions,
  newPromptID,
  newSessionID,
  parseDirtyFiles,
  personalCodingPromptInput,
  personalCodingShipInput,
  personalCodingViewInput,
  readCachedMessages,
  readPersonalGitStatus,
  resolveCodingModel,
  resolveOpenCodeModelID,
  resolvePersonalWorkspace,
  shipWorkspaceToReview,
  syncSessionMessages,
  upsertCodingSession,
} from "./personal-coding-sessions";
import { createPersonalGit } from "./personal-git";

export type { PersonalCodingView } from "./contracts";

export { personalCodingPromptInput, personalCodingShipInput, personalCodingViewInput };

type Database = ReturnType<typeof createDatabase>;

type PersonalCodingContext = {
  database: Database;
  hub: Pick<RuntimeHub, "connected" | "request" | "parentOperation">;
  modelSettings: ReturnType<typeof createModelSettingsController>;
  git: ReturnType<typeof createPersonalGit>;
  clientFor: (attemptID: string) => ReturnType<typeof createOpenCodeClient>;
  stream: ReturnType<typeof createPersonalCodingStream>;
};

function selectWorkspaceState(
  connected: boolean,
  attemptState: string | null,
): "ready" | "waking" | "stopped" {
  if (connected) return "ready";
  if (attemptState === "create-intended" || attemptState === "resuming") return "waking";
  return "stopped";
}

async function readPersonalCodingView(
  ctx: PersonalCodingContext,
  userID: string,
  workspaceID: string,
  rawOptions?: z.input<typeof personalCodingViewInput>,
): Promise<PersonalCodingView> {
  const options = personalCodingViewInput.parse(rawOptions ?? {});
  const space: PersonalCodingSpace = options.space ?? "ide";
  const target = await resolvePersonalWorkspace(ctx.database, workspaceID, userID, false);
  const connected = Boolean(
    target.attemptID && target.attemptState === "ready" && ctx.hub.connected(target.attemptID),
  );
  const workspaceState = selectWorkspaceState(connected, target.attemptState);
  const sessions = await loadPersonalSessions(ctx.database, workspaceID, space);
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
      messages: activeRow ? await readCachedMessages(activeRow.cachedMessages) : [],
      dirtyFiles: [],
      branch: null,
      canUndoLast: Boolean(activeRow?.lastCheckpointTree),
    };
  }

  let state: "idle" | "working" | "failed" = activeRow?.state ?? "idle";
  let messages = activeRow ? await readCachedMessages(activeRow.cachedMessages) : [];
  let checkpoint = activeRow?.lastCheckpointTree ?? null;
  if (activeRow) {
    if (state === "working") {
      state = await ctx.stream.syncRunningState(
        activeRow.id,
        target.attemptID,
        activeRow.opencodeSessionId,
      );
    }
    const synced = await syncSessionMessages(
      ctx.database,
      ctx.clientFor(target.attemptID),
      activeRow.id,
      activeRow.opencodeSessionId,
      messages,
      { initialCheckpoint: checkpoint, skipIfUnchanged: true, persist: state !== "working" },
    );
    messages = synced.messages;
    checkpoint = synced.checkpoint;
  }

  const gitStatus = await readPersonalGitStatus(ctx.git, workspaceID, userID);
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
    dirtyFiles: gitStatus ? parseDirtyFiles(gitStatus.files) : [],
    branch: gitStatus?.branch ?? null,
    canUndoLast: Boolean(checkpoint),
  };
}

async function promptPersonalCoding(
  ctx: PersonalCodingContext,
  userID: string,
  workspaceID: string,
  raw: z.input<typeof personalCodingPromptInput>,
): Promise<PersonalCodingView> {
  const input = personalCodingPromptInput.parse(raw);
  const space: PersonalCodingSpace = input.space ?? "ide";
  const target = await resolvePersonalWorkspace(ctx.database, workspaceID, userID, true);
  if (
    !target.attemptID ||
    target.attemptState !== "ready" ||
    !ctx.hub.connected(target.attemptID)
  ) {
    throw new CommandError("unavailable", "Workspace is waking up — please retry in a moment.");
  }

  const resolvedModel = await resolveCodingModel(
    ctx.database,
    ctx.modelSettings,
    target.projectID,
    userID,
  );
  const existingList = await loadPersonalSessions(ctx.database, workspaceID, space);
  const existing =
    (input.sessionId ? existingList.find((s) => s.id === input.sessionId) : undefined) ??
    existingList[0];

  const rowID = existing?.id ?? crypto.randomUUID();
  const sessionID = existing?.opencodeSessionId ?? newSessionID();
  const promptID = newPromptID();
  const client = ctx.clientFor(target.attemptID);

  let location: { directory: string };
  try {
    location = (await readOpenCodeWorkspace(client)).location;
  } catch {
    throw new CommandError(
      "unavailable",
      "Coding Agent is starting in your Personal Workspace. Retry in a moment.",
    );
  }

  const openCodeModelID = await resolveOpenCodeModelID(client, resolvedModel.modelId);
  await ensureOpenCodeSession(client, {
    sessionID,
    title: existing?.title || `Kabiro ${space}`,
    location,
    modelID: openCodeModelID,
    mode: input.mode,
  });

  const prevCached = existing ? await readCachedMessages(existing.cachedMessages) : [];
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
        delivery: "queue",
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
    throw new CommandError("unavailable", message);
  }

  ctx.stream.startWatcher(rowID, target.attemptID, sessionID, nextCached);
  return readPersonalCodingView(ctx, userID, workspaceID, { space, sessionId: rowID });
}

async function stopPersonalCodingSession(
  ctx: PersonalCodingContext,
  userID: string,
  workspaceID: string,
  rawOptions?: z.input<typeof personalCodingViewInput>,
): Promise<PersonalCodingView> {
  const options = personalCodingViewInput.parse(rawOptions ?? {});
  const space: PersonalCodingSpace = options.space ?? "ide";
  const target = await resolvePersonalWorkspace(ctx.database, workspaceID, userID, true);
  const sessions = await loadPersonalSessions(ctx.database, workspaceID, space);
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
      const prevCached = await readCachedMessages(session.cachedMessages);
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
  const target = await resolvePersonalWorkspace(ctx.database, workspaceID, userID, true);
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
  const target = await resolvePersonalWorkspace(ctx.database, workspaceID, userID, true);
  if (!target.attemptID || !ctx.hub.connected(target.attemptID)) {
    throw new CommandError("unavailable", "Workspace must be awake to undo the last turn.");
  }
  const sessions = await loadPersonalSessions(ctx.database, workspaceID, space);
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
  await ctx.database
    .client`SELECT kabiro.touch_read_version(${target.projectID}::uuid, 'system', ${target.projectID}::uuid), kabiro.touch_read_version(${target.projectID}::uuid, 'agents', ${target.projectID}::uuid)`;
  return readPersonalCodingView(ctx, userID, workspaceID, { space, sessionId: session.id });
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
  const target = await resolvePersonalWorkspace(ctx.database, workspaceID, userID, true);
  if (path) {
    await ctx.git.mutate(workspaceID, userID, "discard", {
      commandID: crypto.randomUUID(),
      path,
    });
  } else {
    const status = await readPersonalGitStatus(ctx.git, workspaceID, userID);
    for (const item of status?.files ?? []) {
      await ctx.git.mutate(workspaceID, userID, "discard", {
        commandID: crypto.randomUUID(),
        path: item.path,
      });
    }
  }
  await ctx.database
    .client`SELECT kabiro.touch_read_version(${target.projectID}::uuid, 'system', ${target.projectID}::uuid), kabiro.touch_read_version(${target.projectID}::uuid, 'agents', ${target.projectID}::uuid)`;
  return readPersonalCodingView(ctx, userID, workspaceID, {
    space,
    ...(options.sessionId ? { sessionId: options.sessionId } : {}),
  });
}

export function createPersonalCoding(
  database: Database,
  hub: Pick<RuntimeHub, "connected" | "request" | "parentOperation">,
) {
  const clientFor = (attemptID: string) =>
    createOpenCodeClient((request, path) => hub.request(attemptID, "agent", request, path));
  const ctx: PersonalCodingContext = {
    database,
    hub,
    modelSettings: createModelSettingsController(database),
    git: createPersonalGit(database, hub),
    clientFor,
    stream: createPersonalCodingStream(database, clientFor),
  };

  return {
    view: (
      userID: string,
      workspaceID: string,
      rawOptions?: z.input<typeof personalCodingViewInput>,
    ) => readPersonalCodingView(ctx, userID, workspaceID, rawOptions),
    prompt: (userID: string, workspaceID: string, raw: z.input<typeof personalCodingPromptInput>) =>
      promptPersonalCoding(ctx, userID, workspaceID, raw),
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
      await resolvePersonalWorkspace(database, workspaceID, userID, false);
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
      const target = await resolvePersonalWorkspace(database, workspaceID, userID, true);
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
