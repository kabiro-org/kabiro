import { and, desc, eq, exists, gt, inArray } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { DbExecutor } from "#db/client";
import { conversationInvalidationEvents, notifyInvalidation } from "#db/invalidation";
import { conversationEntry } from "#db/schema";
import {
  type ContextItem,
  type InterviewAnswer,
  interviewQuestionInput,
  normalizeInterviewAnswer,
  type PlanningIntent,
  type ResponseLocale,
  type TurnObservation,
} from "#domain/conversation";
import {
  canDevelopIn,
  projectAccessIn,
  projectAuthorityIn,
  projectDevelopmentAuthorityIn,
} from "../../platform/access/authority";
import { reportFailure } from "../../platform/server/failure-log";
import { admitTokenUsageIn } from "../../platform/usage/api";
import { CommandError } from "../../shared/command-error";
import { type ActiveRun, activeRuns } from "../active-runs";
import {
  appendConversationEntry,
  type ConversationRow,
  ensureConversationIn,
  findConversation,
  listProjectConversations,
  readConversation,
  readConversationEntries,
  readTicketParticipants,
  settleConversation,
} from "../conversations/api";
import { createModelsController } from "../models/api";
import { createSkillController } from "../skills/api";
import type { ConversationView } from "./contracts";
import { projectResponseStream } from "./response-stream";
import { admittedProjectContext, admittedTicketContext } from "./ticket-context";
import { executeProjectTurn } from "./turn-execution";
import {
  filterVisibleEntries,
  type LiveTurnState,
  type ProjectAgentDatabase,
  type ProjectAnswerCommand,
  type ProjectKnowledgeTools,
  type ProjectResponseObserver,
  type ProjectTurn,
  type ProjectTurnCommand,
  type ProjectTurnRequest,
  ProjectTurnStoppedError,
  type WorkerCoordinator,
} from "./turn-publication";

export type { ProjectResponseObserver } from "./turn-publication";

type ScopeBase = {
  projectId: string;
  userId: string;
  ticketId?: string | undefined;
  conversationId?: string | undefined;
};
export type ProjectMessageInput = ScopeBase & {
  commandId: string;
  text: string;
  createNew?: boolean | undefined;
  intent?: PlanningIntent | undefined;
  observer?: ProjectResponseObserver | undefined;
  contextItems?: readonly ContextItem[] | undefined;
  locale?: ResponseLocale | undefined;
};
export type ProjectAnswerInput = ScopeBase & {
  commandId: string;
  questionEntryId: string;
  answer: InterviewAnswer;
  observer?: ProjectResponseObserver | undefined;
  locale?: ResponseLocale | undefined;
};
export type ProjectTurnScopeInput = ScopeBase & { turnId: string };

async function validateAnswerIn(
  db: DbExecutor,
  conversationID: string,
  command: ProjectAnswerCommand,
) {
  const [q, a, newer] = [
    alias(conversationEntry, "question"),
    alias(conversationEntry, "answer"),
    alias(conversationEntry, "newer"),
  ];
  const [found] = await db
    .select({
      payload: q.payload,
      answered: exists(
        db
          .select({ id: a.id })
          .from(a)
          .where(and(eq(a.inReplyToEntryId, q.id), eq(a.kind, "answer"))),
      ),
      superseded: exists(
        db
          .select({ id: newer.id })
          .from(newer)
          .where(
            and(
              eq(newer.conversationId, q.conversationId),
              gt(newer.ordinal, q.ordinal),
              inArray(newer.kind, ["question", "requirement", "user-message"]),
            ),
          ),
      ),
    })
    .from(q)
    .where(
      and(
        eq(q.id, command.questionEntryId),
        eq(q.conversationId, conversationID),
        eq(q.kind, "question"),
      ),
    );
  if (!found) throw new CommandError("conflict", "Interview question not found");
  const devOnly = found.payload["visibility"] === "developer";
  if (devOnly) await projectDevelopmentAuthorityIn(db, command.createdBy, command.projectId);
  if (found.answered) throw new CommandError("conflict", "Interview question was already answered");
  if (found.superseded)
    throw new CommandError(
      "conflict",
      "The Interview direction changed. Answer the current question instead.",
    );
  return {
    devOnly,
    normalized: normalizeInterviewAnswer(
      interviewQuestionInput.parse(found.payload["question"]),
      command.answer,
    ),
  };
}

async function appendTurnEntryIn(
  tx: DbExecutor,
  current: { id: string; mode: "plan" | "build" },
  turnId: string,
  command: ProjectTurnCommand,
  answer: Awaited<ReturnType<typeof validateAnswerIn>> | undefined,
) {
  const base = { actor: "user" as const, citations: [], createdBy: command.createdBy };
  const commonPayload = {
    commandId: command.commandId,
    turnId,
    ...(command.locale && { locale: command.locale }),
  };
  if (command.kind === "project-message") {
    await appendConversationEntry(tx, current.id, {
      ...base,
      kind: "user-message",
      mode: current.mode,
      body: command.text,
      inReplyToEntryId: null,
      payload: {
        ...commonPayload,
        ...(command.intent === "requirements-interview" && { intent: command.intent }),
        ...(command.contextItems?.length && {
          contextItems: command.contextItems.map((item) => ({ ...item })),
        }),
      },
    });
    return;
  }
  if (!answer) return;
  await appendConversationEntry(tx, current.id, {
    ...base,
    kind: "answer",
    mode: "plan",
    body: answer.normalized.labels.join(", "),
    inReplyToEntryId: command.questionEntryId,
    payload: {
      ...answer.normalized,
      ...commonPayload,
      ...(answer.devOnly && { visibility: "developer" }),
    },
  });
}

function waitForTurn(done: Promise<void>, signal: AbortSignal) {
  if (signal.aborted) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const finish = () => {
      signal.removeEventListener("abort", finish);
      resolve();
    };
    signal.addEventListener("abort", finish, { once: true });
    void done.then(finish, finish);
  });
}

export function createProjectAgentController(
  database: ProjectAgentDatabase,
  knowledge?: ProjectKnowledgeTools,
  deps?: {
    listRepoPaths?: (userID: string, projectID: string) => Promise<string[]>;
    models?: ReturnType<typeof createModelsController>;
    modelAllowedOrigins?: readonly string[];
    coordinator?: WorkerCoordinator;
  },
) {
  const models =
    deps?.models ??
    createModelsController(database, {
      ...(deps?.modelAllowedOrigins && { allowedOrigins: deps.modelAllowedOrigins }),
    });
  const skills = createSkillController(database);
  const turnMeta = new Map<string, LiveTurnState>();
  let closed = false;
  let closing: Promise<void> | undefined;

  const executionDeps = {
    ...(deps?.listRepoPaths && { listRepoPaths: deps.listRepoPaths }),
    database,
    models,
    skills,
    isClosed: () => closed,
    ...(knowledge && { knowledge }),
    ...(deps?.coordinator && { coordinator: deps.coordinator }),
  };

  const findReplayIn = async (tx: DbExecutor, conversationId: string, commandId: string) => {
    const recent = await tx
      .select({ payload: conversationEntry.payload })
      .from(conversationEntry)
      .where(eq(conversationEntry.conversationId, conversationId))
      .orderBy(desc(conversationEntry.ordinal))
      .limit(20);
    const hit = recent.find((r) => r.payload["commandId"] === commandId);
    return hit
      ? {
          replayed: true as const,
          conversationId,
          turnId:
            typeof hit.payload["turnId"] === "string" ? hit.payload["turnId"] : crypto.randomUUID(),
        }
      : undefined;
  };

  async function recordTurnIn(
    tx: DbExecutor,
    request: ProjectTurnRequest,
  ): Promise<
    | { replayed: true; turnId: string; conversationId: string }
    | { replayed: false; turn: ProjectTurn }
  > {
    const current = await ensureConversationIn(
      tx,
      request.projectId,
      request.ticketId ?? undefined,
      request.createdBy,
      { conversationID: request.conversationId, createNew: request.createNew },
    );
    if (current.mode === "build")
      throw new CommandError("conflict", "Build messages belong to the Change Agent");

    const replay = await findReplayIn(tx, current.id, request.commandId);
    if (replay) return replay;

    const command: ProjectTurnCommand = { ...request, conversationId: current.id };
    const answer =
      command.kind === "project-answer"
        ? await validateAnswerIn(tx, current.id, command)
        : undefined;
    const scope = { projectID: request.projectId, userID: request.createdBy };
    const [{ modelId, modelConnection }, assignedSkills, ticketContext, projectContext] =
      await Promise.all([
        models.resolveRole("planning", tx, scope),
        skills.resolveAssignment("planning", tx, scope),
        admittedTicketContext(tx, command.projectId, command.ticketId),
        admittedProjectContext(tx, command.projectId, command.ticketId),
      ]);

    const turnId = crypto.randomUUID();
    await appendTurnEntryIn(tx, current, turnId, command, answer);
    return {
      replayed: false,
      turn: {
        id: turnId,
        command,
        authority: {
          mode: "plan",
          ...(modelConnection && { modelConnection }),
          modelId,
          skillRevisionIds: assignedSkills.revisionIds,
        },
        context: {
          project: projectContext,
          ...(ticketContext && { ticket: ticketContext }),
        },
      },
    };
  }

  const loadSharedAudience = (
    current: ConversationRow,
    options?: {
      readonly afterOrdinal?: number | undefined;
      readonly beforeOrdinal?: number | undefined;
    },
  ) =>
    current.ticketId && options?.afterOrdinal === undefined && options?.beforeOrdinal === undefined
      ? readTicketParticipants(database, current.projectId, current.ticketId).catch(() => undefined)
      : Promise.resolve(undefined);

  async function view(
    current: ConversationRow | undefined,
    userID: string,
    options?: {
      readonly developer?: boolean | undefined;
      readonly afterOrdinal?: number | undefined;
      readonly beforeOrdinal?: number | undefined;
    },
  ): Promise<ConversationView | null> {
    if (!current) return null;
    const [developer, history, audience] = await Promise.all([
      options?.developer !== undefined
        ? Promise.resolve(options.developer)
        : canDevelopIn(database.db, userID, current.projectId),
      readConversationEntries(database, current.id, {
        limit: 201,
        afterOrdinal: options?.afterOrdinal,
        beforeOrdinal: options?.beforeOrdinal,
      }),
      loadSharedAudience(current, options),
    ]);
    const live = activeRuns.byConversation(current.id);
    const incremental = options?.afterOrdinal !== undefined;
    const pageEntries = incremental ? history.slice(0, 200) : history.slice(-200);
    const meta = live ? turnMeta.get(live.id) : undefined;
    const turn: TurnObservation | undefined = live
      ? {
          id: live.id,
          commandId: live.commandId,
          state: "running",
          engine: "native",
          mode: "plan",
          modelId: live.modelId,
          ...(meta?.progress && { progress: meta.progress }),
          skills: meta?.skills ?? [],
        }
      : activeRuns.lastOutcome(current.id);
    return {
      ...current,
      ticketId: current.ticketId ?? undefined,
      title: current.title || undefined,
      settledAt: current.settledAt ? current.settledAt.toISOString() : null,
      ...(audience
        ? { participants: audience.participants, memberCount: audience.memberCount }
        : {}),
      hasMore: !incremental && history.length > 200,
      olderOrdinal: pageEntries[0]?.ordinal,
      latestOrdinal: pageEntries.at(-1)?.ordinal,
      nextAfterOrdinal:
        incremental && history.length > 200 ? pageEntries.at(-1)?.ordinal : undefined,
      entries: filterVisibleEntries(pageEntries, developer).map((entry) => ({
        ...entry,
        ordinal: Number(entry.ordinal),
        inReplyToEntryId: entry.inReplyToEntryId ?? undefined,
      })),
      ...(options?.afterOrdinal !== undefined ? { incremental: true as const } : {}),
      turn,
    };
  }

  function startTurnRun(
    turn: ProjectTurn,
    observer?: ProjectResponseObserver,
  ): { done: Promise<void>; abort: AbortController | null } {
    if (closed) return { done: Promise.resolve(), abort: null };
    const run: ActiveRun = {
      id: turn.id,
      commandId: turn.command.commandId,
      kind: "plan",
      projectId: turn.command.projectId,
      ticketId: turn.command.ticketId,
      conversationId: turn.command.conversationId,
      changeId: null,
      userId: turn.command.createdBy,
      modelId: turn.authority.modelId,
      ...(turn.authority.modelConnection && { modelConnection: turn.authority.modelConnection }),
      skillRevisionIds: turn.authority.skillRevisionIds,
      abort: new AbortController(),
      startedAt: Date.now(),
    };
    if (!activeRuns.start(run))
      throw new CommandError("conflict", "Another turn is already active for this conversation");
    const live: LiveTurnState = {
      skills: [],
    };
    turnMeta.set(turn.id, live);
    observer?.admitted(turn.id);
    const finish = async () => {
      const outcome = live.outcome ?? {
        state: "failed" as const,
        summary: "The turn did not complete. Your input is saved.",
      };
      if (outcome.state !== "completed") {
        await notifyInvalidation(
          database.db,
          conversationInvalidationEvents({
            projectId: turn.command.projectId,
            ticketId: turn.command.ticketId ?? null,
            audience: turn.command.ticketId ? "shared" : turn.command.createdBy,
          }),
        ).catch(reportFailure("Orchestrator turn invalidation"));
      }
      turnMeta.delete(turn.id);
      activeRuns.finish(turn.id, {
        scope: turn.command.conversationId,
        observation: {
          id: turn.id,
          commandId: turn.command.commandId,
          state: outcome.state,
          summary: outcome.summary,
          engine: "native",
          mode: "plan",
          modelId: turn.authority.modelId,
          skills: live.skills,
        },
      });
    };
    const done = executeProjectTurn(executionDeps, turn, run.abort, live, observer).finally(finish);
    run.done = done;
    return { done, abort: run.abort };
  }

  const throwIfAbortedWithCommandError = (abort: AbortController | null) => {
    if (abort?.signal.aborted && abort.signal.reason instanceof CommandError)
      throw abort.signal.reason;
  };

  const ensureAuthorized = (trusted: boolean, userId: string, projectId: string) =>
    trusted ? Promise.resolve() : projectAuthorityIn(database.db, userId, projectId);

  async function admitRespondAndView(
    request: ProjectTurnRequest,
    userID: string,
    observer?: ProjectResponseObserver,
    trustedAuthority = false,
  ) {
    const checkOpen = () => {
      if (closed) throw new CommandError("unavailable", "Orchestrator is shutting down");
    };
    checkOpen();
    const running = activeRuns.byCommand(request.commandId);
    if (running) {
      await ensureAuthorized(trustedAuthority, request.createdBy, request.projectId);
      if (running.projectId !== request.projectId || running.userId !== request.createdBy)
        throw new CommandError("conflict", "This command belongs to another conversation");
      observer?.admitted(running.id);
      if (running.done) await running.done;
      throwIfAbortedWithCommandError(running.abort);
      if (!running.conversationId) throw new Error("Project conversation required");
      checkOpen();
      return view(await readConversation(database.db, running.conversationId), userID);
    }
    const busy = activeRuns.all().some((r) => {
      if (r.projectId !== request.projectId) return false;
      if (request.ticketId !== null) return r.ticketId === request.ticketId;
      if (request.conversationId) return r.conversationId === request.conversationId;
      return !request.createNew && r.ticketId === null && r.userId === request.createdBy;
    });
    if (busy)
      throw new CommandError("conflict", "Another turn is already active for this conversation");

    checkOpen();
    await ensureAuthorized(trustedAuthority, request.createdBy, request.projectId);
    const existingConv = request.createNew
      ? undefined
      : await findConversation(
          database,
          request.projectId,
          request.ticketId ?? undefined,
          request.createdBy,
          request.conversationId,
        );
    const preflightReplay = existingConv
      ? await findReplayIn(database.db, existingConv.id, request.commandId)
      : undefined;
    if (preflightReplay) {
      observer?.admitted(preflightReplay.turnId);
      return view(await readConversation(database.db, preflightReplay.conversationId), userID);
    }
    await admitTokenUsageIn(database.db, request.projectId);
    checkOpen();
    const admitted = await database.db.transaction((tx) => {
      checkOpen();
      return recordTurnIn(tx, request);
    });
    checkOpen();
    if (admitted.replayed) {
      observer?.admitted(admitted.turnId);
      return view(await readConversation(database.db, admitted.conversationId), userID);
    }
    const started = startTurnRun(admitted.turn, observer);
    await started.done;
    throwIfAbortedWithCommandError(started.abort);
    checkOpen();
    return view(await readConversation(database.db, admitted.turn.command.conversationId), userID);
  }

  async function resolveTurnScope(input: ProjectTurnScopeInput) {
    await projectAuthorityIn(database.db, input.userId, input.projectId);
    const root = await findConversation(
      database,
      input.projectId,
      input.ticketId,
      input.userId,
      input.conversationId,
    );
    if (!root) throw new CommandError("not-found", "Conversation not found");
    const run = activeRuns.get(input.turnId);
    if (
      run &&
      (run.kind !== "plan" || run.projectId !== input.projectId || run.conversationId !== root.id)
    )
      throw new CommandError("not-found", "Conversation turn not found");
    return { root, run };
  }

  const requireConversation = (value: ConversationView | null): ConversationView => {
    if (!value)
      throw new CommandError(
        "unavailable",
        "Conversation response is unconfirmed. Refresh its saved history before retrying.",
      );
    return value;
  };
  const activeStreams = new Set<{
    userId: string;
    projectId: string;
    revoke: () => void;
  }>();
  const streamConversation = async (
    userId: string,
    projectId: string,
    signal: AbortSignal,
    run: (observer: ProjectResponseObserver) => Promise<ConversationView | null>,
  ) => {
    await projectAuthorityIn(database.db, userId, projectId);
    const streamRevoke = new AbortController();
    const entry = { userId, projectId, revoke: () => streamRevoke.abort() };
    activeStreams.add(entry);
    return projectResponseStream(
      async (observer) => requireConversation(await run(observer)),
      signal,
      {
        revokedSignal: streamRevoke.signal,
        onClose: () => activeStreams.delete(entry),
      },
    );
  };

  return {
    revokeUser(userID: string, allowedProjectIds: ReadonlySet<string> | null) {
      for (const stream of [...activeStreams]) {
        if (stream.userId !== userID) continue;
        if (!allowedProjectIds?.has(stream.projectId)) stream.revoke();
      }
      for (const run of activeRuns.all()) {
        if (run.userId !== userID || run.kind !== "plan") continue;
        if (!allowedProjectIds?.has(run.projectId))
          run.abort.abort(new CommandError("forbidden", "Access to this project has been revoked"));
      }
    },
    shutdown() {
      closed = true;
      for (const stream of [...activeStreams]) stream.revoke();
      for (const id of turnMeta.keys()) activeRuns.get(id)?.abort.abort();
      closing ??= (async () => {
        while (turnMeta.size)
          await Promise.allSettled(
            [...turnMeta.keys()].flatMap((id) => {
              const d = activeRuns.get(id)?.done;
              return d ? [d] : [];
            }),
          );
      })();
      return closing;
    },
    async get(
      projectID: string,
      ticketID: string | undefined,
      userID: string,
      conversationID?: string,
      afterOrdinal?: number,
      beforeOrdinal?: number,
    ) {
      const access = await projectAccessIn(database.db, userID, projectID);
      const root = await findConversation(database, projectID, ticketID, userID, conversationID);
      return root
        ? view(root, userID, { developer: access.develop, afterOrdinal, beforeOrdinal })
        : null;
    },
    listSessions: (
      projectID: string,
      userID: string,
      cursor?: { beforeUpdatedAt?: string | undefined; beforeId?: string | undefined },
    ) =>
      listProjectConversations(
        database,
        projectID,
        userID,
        (id) => Boolean(activeRuns.byConversation(id)),
        cursor,
      ),
    settleSession: (projectID: string, conversationID: string, userID: string, settled: boolean) =>
      settleConversation(database, projectID, conversationID, userID, settled),
    async message(input: ProjectMessageInput) {
      return admitRespondAndView(
        {
          kind: "project-message",
          commandId: input.commandId,
          projectId: input.projectId,
          ticketId: input.ticketId ?? null,
          ...(input.conversationId && { conversationId: input.conversationId }),
          ...(input.createNew && { createNew: true }),
          createdBy: input.userId,
          text: input.text,
          ...(input.contextItems?.length && { contextItems: input.contextItems }),
          ...(input.intent && { intent: input.intent }),
          ...(input.locale && { locale: input.locale }),
        },
        input.userId,
        input.observer,
      );
    },
    streamMessage(
      userId: string,
      projectId: string,
      input: Omit<ProjectMessageInput, "projectId" | "userId" | "observer">,
      signal: AbortSignal,
    ) {
      return streamConversation(userId, projectId, signal, (observer) =>
        admitRespondAndView(
          {
            kind: "project-message",
            commandId: input.commandId,
            projectId,
            ticketId: input.ticketId ?? null,
            ...(input.conversationId && { conversationId: input.conversationId }),
            ...(input.createNew && { createNew: true }),
            createdBy: userId,
            text: input.text,
            ...(input.contextItems?.length && { contextItems: input.contextItems }),
            ...(input.intent && { intent: input.intent }),
            ...(input.locale && { locale: input.locale }),
          },
          userId,
          observer,
          true,
        ),
      );
    },
    async answer(input: ProjectAnswerInput) {
      return requireConversation(
        await admitRespondAndView(
          {
            kind: "project-answer",
            commandId: input.commandId,
            projectId: input.projectId,
            ticketId: input.ticketId ?? null,
            ...(input.conversationId && { conversationId: input.conversationId }),
            createdBy: input.userId,
            questionEntryId: input.questionEntryId,
            answer: input.answer,
            ...(input.locale && { locale: input.locale }),
          },
          input.userId,
          input.observer,
        ),
      );
    },
    streamAnswer(
      userId: string,
      projectId: string,
      input: Omit<ProjectAnswerInput, "projectId" | "userId" | "observer">,
      signal: AbortSignal,
    ) {
      return streamConversation(userId, projectId, signal, (observer) =>
        admitRespondAndView(
          {
            kind: "project-answer",
            commandId: input.commandId,
            projectId,
            ticketId: input.ticketId ?? null,
            ...(input.conversationId && { conversationId: input.conversationId }),
            createdBy: userId,
            questionEntryId: input.questionEntryId,
            answer: input.answer,
            ...(input.locale && { locale: input.locale }),
          },
          userId,
          observer,
          true,
        ),
      );
    },
    async stop(input: ProjectTurnScopeInput) {
      const { root, run } = await resolveTurnScope(input);
      if (run) {
        if (run.ticketId === null && run.userId !== input.userId)
          throw new CommandError("forbidden", "You can only stop your own Project chat turn.");
        run.abort.abort(new ProjectTurnStoppedError());
        if (run.done) await waitForTurn(run.done, AbortSignal.timeout(5_000));
      }
      return requireConversation(
        await view(await readConversation(database.db, root.id), input.userId),
      );
    },
  };
}
