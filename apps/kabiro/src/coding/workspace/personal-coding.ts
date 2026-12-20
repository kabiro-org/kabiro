import { eq, sql as query } from "drizzle-orm";
import type { z } from "zod";
import type { createDatabase } from "#db/client";
import { notifyInvalidation, notifyPersonalWorkspaceInvalidation } from "#db/invalidation";
import { workspaceCodingSession } from "#db/schema";
import { createAttemptOpenCodeClient, readOpenCodeWorkspace } from "../../agents/agent/api";
import { createModelSettingsController } from "../../agents/models/api";
import { createRecordedOpenCodeUsage } from "../../platform/usage/api";
import { CommandError } from "../../shared/command-error";
import type { RuntimeHub } from "../runtime/api";
import { isRuntimeStartingState } from "../runtime/contracts";
import type { PersonalCodingSessionSummary, PersonalCodingView } from "./contracts";
import {
  deriveSessionTitle,
  ensureOpenCodeSession,
  loadPersonalSessions,
  newPromptID,
  newSessionID,
  notifyPersonalCoding,
  parseDirtyFiles,
  personalCodingFormCancelInput,
  personalCodingFormReplyInput,
  personalCodingPromptInput,
  personalCodingShipInput,
  personalCodingViewInput,
  readOpenCodeSessionLive,
  readPendingForm,
  readPersonalGitStatus,
  resolveCodingModel,
  resolveOpenCodeModelID,
  resolvePersonalWorkspace,
  sessionPermissionsForMode,
  shipWorkspaceToReview,
  upsertCodingSession,
} from "./personal-coding-sessions";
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

type PersonalCodingDeps = Partial<{
  clientFor: (attemptID: string) => OpenCodeClient;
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
  settleUsage: (operationID: string, client: OpenCodeClient, root: string) => Promise<void>;
}>;

const mapSessionSummaries = (
  rows: ReadonlyArray<Pick<SessionRow, "id" | "title" | "state" | "updatedAt">>,
): PersonalCodingSessionSummary[] =>
  rows.map((s) => ({
    id: s.id,
    title: s.title || "New session",
    state: s.state,
    updatedAt: s.updatedAt.toISOString(),
  }));

const pickSession = (sessions: readonly SessionRow[], id?: string, matchOC = false) =>
  !id
    ? sessions[0]
    : (sessions.find((s) => s.id === id || (matchOC && s.opencodeSessionId === id)) ?? sessions[0]);

const offlineWorkspaceState = (state: string | null) =>
  isRuntimeStartingState(state) || state === "ready"
    ? ("waking" as const)
    : state === "failed"
      ? ("failed" as const)
      : ("stopped" as const);

export function createPersonalCoding(
  database: Database,
  hub: Pick<RuntimeHub, "connected" | "request" | "parentOperation">,
  deps?: PersonalCodingDeps,
) {
  const modelSettings = createModelSettingsController(database);
  const git = createPersonalGit(database, hub);
  const openCodeUsage = createRecordedOpenCodeUsage(database);
  const clientFor = deps?.clientFor ?? ((id: string) => createAttemptOpenCodeClient(hub, id));
  const settleUsage =
    deps?.settleUsage ?? ((op, client, root) => openCodeUsage.settlePersonal(op, client, root));
  const resolveWorkspace = deps?.resolveWorkspace ?? resolvePersonalWorkspace;
  const resolveModel = deps?.resolveModel ?? resolveCodingModel;
  const loadSessions = deps?.loadSessions ?? loadPersonalSessions;
  const readGitStatus = deps?.readGitStatus ?? readPersonalGitStatus;
  const prepareUsage = deps?.prepareUsage ?? ((i) => openCodeUsage.preparePersonal(i));

  const isReady = (
    t: { attemptID: string | null; attemptState: string | null },
    requireReady = true,
  ): t is { attemptID: string; attemptState: string | null } =>
    Boolean(
      t.attemptID && (!requireReady || t.attemptState === "ready") && hub.connected(t.attemptID),
    );

  async function loadScope(
    userID: string,
    workspaceID: string,
    raw?: z.input<typeof personalCodingViewInput>,
  ) {
    return {
      options: personalCodingViewInput.parse(raw ?? {}),
      target: await resolveWorkspace(database, workspaceID, userID),
    };
  }

  async function readView(
    userID: string,
    workspaceID: string,
    raw?: z.input<typeof personalCodingViewInput>,
  ): Promise<PersonalCodingView> {
    const { options, target } = await loadScope(userID, workspaceID, raw);
    const sessions = await loadSessions(database, workspaceID);
    const active = pickSession(sessions, options.sessionId);
    const base = {
      workspaceID,
      sessionId: active?.id ?? null,
      sessionTitle: active?.title || "",
      sessions: mapSessionSummaries(sessions),
      lastError: active?.lastError ?? null,
    };
    if (!isReady(target, true)) {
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
    }
    const client = clientFor(target.attemptID);
    const [live, gitStatus, pendingForm] = await Promise.all([
      active
        ? readOpenCodeSessionLive(
            client,
            active.opencodeSessionId,
            active.state,
            active.lastCheckpointTree,
          )
        : Promise.resolve({ state: "idle" as const, messages: [], checkpoint: null }),
      readGitStatus(git, workspaceID, userID),
      active ? readPendingForm(client, active.opencodeSessionId) : Promise.resolve(null),
    ]);
    if (active?.state === "working" && live.state === "idle") {
      if (active.activePromptId)
        await settleUsage(
          `personal:${active.id}:${active.activePromptId}`,
          client,
          active.opencodeSessionId,
        ).catch(() => {});
      await database.db
        .update(workspaceCodingSession)
        .set({
          state: "idle",
          activePromptId: null,
          ...(live.checkpoint ? { lastCheckpointTree: live.checkpoint } : {}),
          updatedAt: query`now()`,
        })
        .where(eq(workspaceCodingSession.id, active.id))
        .catch(() => {});
      await notifyPersonalWorkspaceInvalidation(database.db, { workspaceId: workspaceID }).catch(
        () => {},
      );
    }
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
    await notifyPersonalCoding(database, projectID, workspaceID, userID);
    return readView(userID, workspaceID, sessionId ? { sessionId } : {});
  };

  async function ensureSessionReady(
    client: OpenCodeClient,
    p: {
      hasExistingSession: boolean;
      sessionID: string;
      title: string;
      modelId: string;
      mode: "build" | "plan";
    },
  ) {
    const signal = AbortSignal.timeout(30_000);
    if (p.hasExistingSession) {
      try {
        await client.session.update(
          { sessionID: p.sessionID, permissions: sessionPermissionsForMode(p.mode) },
          { signal },
        );
        return;
      } catch {}
    }
    const [wsRes, modelID] = await Promise.all([
      readOpenCodeWorkspace(client, signal).then(
        (ws) => ws.location,
        () => null,
      ),
      resolveOpenCodeModelID(client, p.modelId, signal),
    ]);
    if (!wsRes)
      throw new CommandError(
        "unavailable",
        "Coding Agent is starting in your Personal Workspace. Retry in a moment.",
      );
    await ensureOpenCodeSession(client, {
      sessionID: p.sessionID,
      title: p.title,
      location: wsRes,
      modelID,
      mode: p.mode,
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
    await database.db
      .update(workspaceCodingSession)
      .set({ state: "working", lastError: null, updatedAt: query`now()` })
      .where(eq(workspaceCodingSession.id, session.id));
    return notifyAndRead(userID, workspaceID, target.projectID, session.id);
  }

  const sendPrompt = (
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

  return {
    async listSessions(userID: string, workspaceID: string) {
      await resolveWorkspace(database, workspaceID, userID);
      return mapSessionSummaries(await loadSessions(database, workspaceID));
    },
    view: readView,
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

      if (existing?.state === "working" && input.delivery === "steer") {
        await sendPrompt(client, sessionID, promptID, input.text, "steer").catch((cause) => {
          throw new CommandError(
            "unavailable",
            cause instanceof Error ? cause.message : "Could not steer coding session",
          );
        });
        return readView(userID, workspaceID, { sessionId: rowID });
      }

      await ensureSessionReady(client, {
        hasExistingSession: Boolean(existing?.opencodeSessionId),
        sessionID,
        title: existing?.title || "Kabiro IDE",
        modelId: resolvedModel.modelId,
        mode: input.mode,
      });

      const title = existing?.title || deriveSessionTitle(input.text);
      const nowMS = Date.now();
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
      try {
        await sendPrompt(client, sessionID, promptID, input.text, input.delivery ?? "queue");
      } catch (cause) {
        const message = cause instanceof Error ? cause.message : "Could not send coding prompt";
        await settleUsage(usageOperationID, client, sessionID).catch(() => {});
        await database.db
          .update(workspaceCodingSession)
          .set({
            state: "failed",
            activePromptId: null,
            lastError: message,
            updatedAt: query`now()`,
          })
          .where(eq(workspaceCodingSession.id, rowID));
        await notifyPersonalCoding(database, target.projectID, workspaceID, userID);
        throw new CommandError("unavailable", message);
      }

      await notifyPersonalCoding(database, target.projectID, workspaceID, userID);
      const [gitStatus, live] = await Promise.all([
        gitStatusPromise,
        readOpenCodeSessionLive(
          client,
          sessionID,
          "working",
          existing?.lastCheckpointTree ?? null,
        ).catch(() => ({ state: "working" as const, messages: [], checkpoint: null })),
      ]);
      const messages = live.messages.some((m) => m.id === promptID)
        ? live.messages
        : [
            ...live.messages,
            { id: promptID, role: "user" as const, text: input.text, tools: [], createdAt: nowMS },
          ];
      return {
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
        available: true,
        workspaceState: "ready",
        state: "working",
        messages,
        pendingForm: null,
        dirtyFiles: gitStatus ? parseDirtyFiles(gitStatus.files) : [],
        branch: gitStatus?.branch ?? null,
        canUndoLast: true,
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
    async stop(
      userID: string,
      workspaceID: string,
      raw?: z.input<typeof personalCodingViewInput>,
    ): Promise<PersonalCodingView> {
      const { options, target } = await loadScope(userID, workspaceID, raw);
      const session = pickSession(await loadSessions(database, workspaceID), options.sessionId);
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
          await settleUsage(
            `personal:${session.id}:${session.activePromptId}`,
            client,
            session.opencodeSessionId,
          ).catch(() => {});
      }
      await database.db
        .update(workspaceCodingSession)
        .set({ state: "idle", activePromptId: null, updatedAt: query`now()` })
        .where(eq(workspaceCodingSession.id, session.id));
      return notifyAndRead(userID, workspaceID, target.projectID, session.id);
    },
    async reset(
      userID: string,
      workspaceID: string,
      raw?: z.input<typeof personalCodingViewInput>,
    ): Promise<PersonalCodingView> {
      const { target } = await loadScope(userID, workspaceID, raw);
      const id = crypto.randomUUID();
      await database.db.insert(workspaceCodingSession).values({
        id,
        workspaceId: workspaceID,
        title: "",
        runtimeAttemptId: target.attemptID ?? null,
        opencodeSessionId: newSessionID(),
        state: "idle",
      });
      return notifyAndRead(userID, workspaceID, target.projectID, id);
    },
    async undoLast(
      userID: string,
      workspaceID: string,
      raw?: z.input<typeof personalCodingViewInput>,
    ): Promise<PersonalCodingView> {
      const { options, target } = await loadScope(userID, workspaceID, raw);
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
      return notifyAndRead(userID, workspaceID, target.projectID, session.id);
    },
    async diffFile(userID: string, workspaceID: string, path: string) {
      await resolveWorkspace(database, workspaceID, userID);
      return { path, diff: (await git.diff(workspaceID, userID, path)).diff };
    },
    async discard(
      userID: string,
      workspaceID: string,
      path?: string,
      raw?: z.input<typeof personalCodingViewInput>,
    ): Promise<PersonalCodingView> {
      const { options, target } = await loadScope(userID, workspaceID, raw);
      const status = await readGitStatus(git, workspaceID, userID);
      const matched = path ? (status?.files.filter((i) => i.path === path) ?? []) : [];
      const items = path
        ? matched.length
          ? matched
          : [{ path, status: " M" }]
        : (status?.files ?? []);
      const stagedPaths = items
        .filter((i) => Boolean(i.status[0] && i.status[0] !== " " && i.status[0] !== "?"))
        .map((i) => i.path);
      if (stagedPaths.length)
        await git.mutate(workspaceID, userID, "unstage", {
          commandID: crypto.randomUUID(),
          ...(path ? { paths: stagedPaths } : {}),
          skipEnrich: true,
        });
      const discardPaths = items.map((i) => i.path);
      if (discardPaths.length)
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
      raw?: z.input<typeof personalCodingShipInput>,
    ) {
      const input = personalCodingShipInput.parse(raw ?? {});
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
