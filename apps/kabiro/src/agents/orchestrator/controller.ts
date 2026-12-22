import { and, desc, eq, exists, gt, inArray } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { DbExecutor } from "#db/client";
import { conversationEntry, project, ticket, ticketConversation, ticketRevision } from "#db/schema";
import {
  type InterviewAnswer,
  interviewQuestionInput,
  normalizeInterviewAnswer,
  type PlanningIntent,
  type ProjectAgentProgress,
  type ResponseLocale,
  type StudioFocus,
  type TurnObservation,
} from "#domain/conversation";
import type { ModelConnectionReference } from "#domain/models";
import { isCompleteRequirement, technicalPlanningBaseInput } from "#domain/requirement";
import type { createForgejoClient } from "#forge/forge";
import { forgeRepositoryFromURL } from "#forge/repository";
import type { createMCPConnections } from "../../integrations/mcp/api";
import {
  canDevelopIn,
  projectAuthorityIn,
  projectDevelopmentAuthorityIn,
} from "../../platform/access/authority";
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
  settleConversation,
} from "../conversations/api";
import {
  createDefaultModelConnections,
  type createModelConnections,
  createModelSettingsController,
} from "../models/api";
import { createSkillController } from "../skills/api";
import type { ConversationView } from "./contracts";
import { createEpicConfirmation } from "./epic-confirmation";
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

export type ProjectMessageInput = {
  projectId: string;
  userId: string;
  commandId: string;
  text: string;
  ticketId?: string | undefined;
  conversationId?: string | undefined;
  createNew?: boolean | undefined;
  intent?: PlanningIntent | undefined;
  observer?: ProjectResponseObserver | undefined;
  studioFocus?: StudioFocus | undefined;
  locale?: ResponseLocale | undefined;
};
export type ProjectAnswerInput = {
  projectId: string;
  userId: string;
  commandId: string;
  questionEntryId: string;
  answer: InterviewAnswer;
  ticketId?: string | undefined;
  conversationId?: string | undefined;
  observer?: ProjectResponseObserver | undefined;
  locale?: ResponseLocale | undefined;
};
export type ProjectTurnScopeInput = {
  projectId: string;
  userId: string;
  turnId: string;
  ticketId?: string | undefined;
  conversationId?: string | undefined;
};
export type ProjectObserveInput = ProjectTurnScopeInput & {
  observer: ProjectResponseObserver;
  signal: AbortSignal;
};

async function resolveTechnicalDesignModel(
  modelSettings: ReturnType<typeof createModelSettingsController>,
  modelConnections: ReturnType<typeof createModelConnections>,
  tx: DbExecutor,
  scope: { projectID: string; userID: string },
): Promise<{ modelId: string; modelConnection?: ModelConnectionReference }> {
  const [buildConnection, planningConnection] = await Promise.all([
    modelConnections.reference("build", tx),
    modelConnections.reference("planning", tx),
  ]);
  const envBuild =
    !planningConnection &&
    Boolean(process.env["KABIRO_AGENT_MODEL_ID"]?.trim()) &&
    Boolean(process.env["KABIRO_MODEL_API_KEY"]?.trim());
  if (buildConnection || envBuild) {
    try {
      const modelId = await modelSettings.resolve("build", tx, scope);
      return { modelId, ...(buildConnection && { modelConnection: buildConnection }) };
    } catch (cause) {
      if (!(cause instanceof CommandError && cause.code === "unavailable")) throw cause;
    }
  }
  const modelId = await modelSettings.resolve("planning", tx, scope);
  return { modelId, ...(planningConnection && { modelConnection: planningConnection }) };
}

async function hasCurrentTechnicalDesign(database: ProjectAgentDatabase, ticketID: string) {
  const [[row], latest] = await Promise.all([
    database.db
      .select({ approvedId: ticket.approvedRequirementRevisionId, mode: ticketConversation.mode })
      .from(ticket)
      .leftJoin(ticketConversation, eq(ticketConversation.ticketId, ticket.id))
      .where(eq(ticket.id, ticketID))
      .limit(1),
    database.db
      .selectDistinctOn([ticketRevision.kind], {
        kind: ticketRevision.kind,
        id: ticketRevision.id,
        reqId: ticketRevision.requirementRevisionId,
      })
      .from(ticketRevision)
      .where(
        and(
          eq(ticketRevision.ticketId, ticketID),
          inArray(ticketRevision.kind, ["requirement", "technical_design"]),
        ),
      )
      .orderBy(ticketRevision.kind, desc(ticketRevision.ordinal)),
  ]);
  const req = latest.find((r) => r.kind === "requirement");
  const design = latest.find((r) => r.kind === "technical_design");
  return (
    Boolean(req) &&
    !row?.approvedId &&
    (!row?.mode || row.mode === "plan") &&
    design?.reqId === req?.id
  );
}

async function resolveTechnicalPlanningBase(
  db: DbExecutor,
  ticketID: string | null,
  turnID: string,
  sourceCommit: string | undefined,
  ticketContext: Awaited<ReturnType<typeof admittedTicketContext>>,
  requireExistingDesign: boolean,
) {
  if (!ticketID) {
    if (requireExistingDesign) return undefined;
    throw new Error("Technical Planning Ticket required");
  }
  const [[latest], [scope]] = await Promise.all([
    db
      .select({ id: ticketRevision.id, reqId: ticketRevision.requirementRevisionId })
      .from(ticketRevision)
      .where(
        and(eq(ticketRevision.ticketId, ticketID), eq(ticketRevision.kind, "technical_design")),
      )
      .orderBy(desc(ticketRevision.ordinal))
      .limit(1),
    db
      .select({
        id: ticket.approvedRequirementRevisionId,
        currentContent: ticket.currentContent,
      })
      .from(ticket)
      .where(eq(ticket.id, ticketID)),
  ]);
  const incompleteDraft =
    scope?.currentContent != null && !isCompleteRequirement(scope.currentContent);
  if (
    !ticketContext?.revisionId ||
    ticketContext.implementationAdmitted ||
    scope?.id ||
    incompleteDraft
  ) {
    if (requireExistingDesign) return undefined;
    throw new CommandError(
      "conflict",
      "Save complete product requirements before Technical Planning.",
    );
  }
  if (requireExistingDesign && latest?.reqId !== ticketContext.revisionId) return undefined;
  return technicalPlanningBaseInput.parse({
    requestId: turnID,
    requirementRevisionId: ticketContext.revisionId,
    previousDesignId: latest?.id ?? null,
    sourceCommit,
  });
}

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
    isTechnical: found.payload["planningKind"] === "technical",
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
  ticketContext: Awaited<ReturnType<typeof admittedTicketContext>>,
  projectContext: Awaited<ReturnType<typeof admittedProjectContext>>,
  answer: Awaited<ReturnType<typeof validateAnswerIn>> | undefined,
) {
  const base = {
    actor: "user" as const,
    citations: [],
    requirementRevisionId: null,
    createdBy: command.createdBy,
  };
  const commonPayload = {
    commandId: command.commandId,
    turnId,
    projectContext,
    ...(command.locale && { locale: command.locale }),
    ...(ticketContext && { ticketContext }),
  };
  if (command.kind === "project-message") {
    const isTechIntent = command.intent === "technical-planning";
    const technicalBase =
      isTechIntent || (command.intent === undefined && command.sourceCommit && command.ticketId)
        ? await resolveTechnicalPlanningBase(
            tx,
            command.ticketId,
            turnId,
            command.sourceCommit,
            ticketContext,
            !isTechIntent,
          )
        : undefined;
    await appendConversationEntry(tx, current.id, {
      ...base,
      kind: "user-message",
      mode: current.mode,
      body: command.text,
      inReplyToEntryId: null,
      payload: {
        ...commonPayload,
        ...(command.intent && { intent: command.intent }),
        ...(command.studioFocus && { studioFocus: command.studioFocus }),
        ...(command.sourceCommit && {
          sourceCommit: command.sourceCommit,
          visibility: "developer",
        }),
        ...(technicalBase && { technicalBase }),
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

async function waitForTurn(done: Promise<void>, signal: AbortSignal) {
  if (signal.aborted) return;
  await new Promise<void>((resolve) => {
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
  mcp?: ReturnType<typeof createMCPConnections>,
  deps?: {
    modelSettings?: ReturnType<typeof createModelSettingsController>;
    modelConnections?: ReturnType<typeof createModelConnections>;
    modelAllowedOrigins?: readonly string[];
    coordinator?: WorkerCoordinator;
    forge?: Pick<ReturnType<typeof createForgejoClient>, "getDefaultBranch">;
    forgeOrigin?: { apiURL: string; owner: string; publicURL?: string };
  },
) {
  const modelSettings = deps?.modelSettings ?? createModelSettingsController(database);
  const modelConnections =
    deps?.modelConnections ??
    createDefaultModelConnections(database, {
      ...(deps?.modelAllowedOrigins && { allowedOrigins: deps.modelAllowedOrigins }),
    });
  const skills = createSkillController(database);
  // Planning-specific observer state (progress, listeners, loaded skills) keyed by ActiveRun.id.
  const turnMeta = new Map<string, LiveTurnState>();
  let closed = false;
  let closing: Promise<void> | undefined;

  const executionDeps = {
    database,
    modelConnections,
    skills,
    isClosed: () => closed,
    ...(knowledge && { knowledge }),
    ...(mcp && { mcp }),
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
    if (
      command.kind === "project-message" &&
      (command.intent === "technical-planning" || Boolean(command.sourceCommit))
    ) {
      await projectDevelopmentAuthorityIn(tx, command.createdBy, command.projectId);
      if (!command.ticketId || !command.sourceCommit || current.mode !== "plan")
        throw new CommandError(
          "conflict",
          "Technical Planning needs a selected Ticket and pinned source.",
        );
    }

    const answer =
      command.kind === "project-answer"
        ? await validateAnswerIn(tx, current.id, command)
        : undefined;
    const isTechnical =
      command.kind === "project-message"
        ? command.intent === "technical-planning" ||
          (!command.intent && Boolean(command.ticketId && command.sourceCommit))
        : Boolean(answer?.isTechnical);
    const scope = { projectID: request.projectId, userID: request.createdBy };
    const [{ modelId, modelConnection }, assignedSkills, ticketContext, projectContext] =
      await Promise.all([
        isTechnical
          ? resolveTechnicalDesignModel(modelSettings, modelConnections, tx, scope)
          : Promise.all([
              modelSettings.resolve("planning", tx, scope),
              modelConnections.reference("planning", tx),
            ]).then(([modelId, modelConnection]) => ({
              modelId,
              ...(modelConnection && { modelConnection }),
            })),
        skills.resolveAssignment("planning", tx, scope),
        admittedTicketContext(tx, command.projectId, command.ticketId),
        admittedProjectContext(tx, command.projectId, command.ticketId),
      ]);

    const turnId = crypto.randomUUID();
    await appendTurnEntryIn(tx, current, turnId, command, ticketContext, projectContext, answer);
    return {
      replayed: false,
      turn: {
        id: turnId,
        command,
        authority: {
          mode: "plan",
          conversationVersion: current.version,
          ...(modelConnection && { modelConnection }),
          modelId,
          skillRevisionIds: assignedSkills.revisionIds,
          requiredSkillRevisionIds: assignedSkills.requiredRevisionIds,
        },
      },
    };
  }

  async function view(
    current: ConversationRow | undefined,
    userID: string,
  ): Promise<ConversationView | null> {
    if (!current) return null;
    const [developer, history] = await Promise.all([
      canDevelopIn(database.db, userID, current.projectId),
      readConversationEntries(database, current.id, { stripContext: true }),
    ]);
    const live = activeRuns.byConversation(current.id);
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
      version: Number(current.version),
      ticketId: current.ticketId ?? undefined,
      title: current.title || undefined,
      settledAt: current.settledAt ? current.settledAt.toISOString() : null,
      entries: filterVisibleEntries(history, developer).map((entry) => ({
        ...entry,
        ordinal: Number(entry.ordinal),
        inReplyToEntryId: entry.inReplyToEntryId ?? undefined,
        requirementRevisionId: entry.requirementRevisionId ?? undefined,
      })),
      turn,
    };
  }

  function startTurnRun(turn: ProjectTurn, observer?: ProjectResponseObserver) {
    if (closed) return Promise.resolve();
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
      listeners: new Set(),
      isDeveloperRestricted: () =>
        turn.command.kind === "project-message" && turn.command.intent === "technical-planning",
      skills: [],
    };
    turnMeta.set(turn.id, live);
    observer?.admitted(turn.id);
    const done = executeProjectTurn(executionDeps, turn, run.abort, live, observer).finally(() => {
      const outcome = live.outcome ?? {
        state: "failed" as const,
        summary: "The turn did not complete. Your input is saved.",
      };
      live.listeners.clear();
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
    });
    run.done = done;
    return done;
  }

  async function admitRespondAndView(
    request: ProjectTurnRequest,
    userID: string,
    observer?: ProjectResponseObserver,
  ) {
    const running = activeRuns.byCommand(request.commandId);
    if (running) {
      await projectAuthorityIn(database.db, request.createdBy, request.projectId);
      if (running.projectId !== request.projectId || running.userId !== request.createdBy)
        throw new CommandError("conflict", "This command belongs to another conversation");
      observer?.admitted(running.id);
      if (running.done) await running.done;
      if (!running.conversationId) throw new Error("Project conversation required");
      return view(await readConversation(database.db, running.conversationId), userID);
    }

    const busy = activeRuns.all().some((r) => {
      if (r.projectId !== request.projectId) return false;
      if (request.ticketId !== null) return r.ticketId === request.ticketId;
      if (request.conversationId) return r.conversationId === request.conversationId;
      if (request.createNew) return false;
      return r.ticketId === null && r.userId === request.createdBy;
    });
    if (busy)
      throw new CommandError("conflict", "Another turn is already active for this conversation");

    const admitted = await database.db.transaction((tx) => recordTurnIn(tx, request));
    if (admitted.replayed) {
      observer?.admitted(admitted.turnId);
      return view(await readConversation(database.db, admitted.conversationId), userID);
    }
    await startTurnRun(admitted.turn, observer);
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

  async function resolveProjectHeadCommit(projectID: string, userID: string): Promise<string> {
    if (knowledge?.headCommit) return knowledge.headCommit(projectID, userID);
    if (deps?.forge) {
      const [row] = await database.db
        .select({ repositoryUrl: project.repositoryUrl, defaultBranch: project.defaultBranch })
        .from(project)
        .where(eq(project.id, projectID));
      if (!row) throw new CommandError("not-found", "Project not found");
      let repository: ReturnType<typeof forgeRepositoryFromURL> | undefined;
      try {
        repository = forgeRepositoryFromURL(
          row.repositoryUrl,
          () =>
            new CommandError(
              "forbidden",
              "Project source must belong to the configured Kabiro Forgejo.",
            ),
        );
      } catch (cause) {
        if (!knowledge || "documents" in knowledge) throw cause;
      }
      if (repository) {
        const branch = await deps.forge.getDefaultBranch(repository);
        if (branch.name !== row.defaultBranch)
          throw new Error("Project default branch does not match Forge");
        return branch.headSha;
      }
    }
    if (!knowledge) throw new CommandError("unavailable", "Project code research is unavailable.");
    return (await knowledge.codePaths(projectID, "", userID)).commitSha;
  }

  async function resolveMessageSourceCommit(input: ProjectMessageInput) {
    const { projectId, ticketId, userId, intent } = input;
    if (intent === "technical-planning") {
      await projectDevelopmentAuthorityIn(database.db, userId, projectId);
      if (!knowledge)
        throw new CommandError("unavailable", "Project code research is unavailable.");
      return resolveProjectHeadCommit(projectId, userId);
    }
    if (
      intent !== undefined ||
      !ticketId ||
      !knowledge ||
      !(await canDevelopIn(database.db, userId, projectId))
    )
      return undefined;
    return (await hasCurrentTechnicalDesign(database, ticketId))
      ? resolveProjectHeadCommit(projectId, userId)
      : undefined;
  }

  const requireConversation = (value: ConversationView | null): ConversationView => {
    if (!value)
      throw new CommandError(
        "unavailable",
        "Conversation response is unconfirmed. Refresh its saved history before retrying.",
      );
    return value;
  };
  const streamConversation = async (
    userId: string,
    projectId: string,
    signal: AbortSignal,
    run: (observer: ProjectResponseObserver) => Promise<ConversationView | null>,
  ) => {
    await projectAuthorityIn(database.db, userId, projectId);
    return projectResponseStream(
      async (observer) => requireConversation(await run(observer)),
      signal,
    );
  };

  return {
    shutdown() {
      closed = true;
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
    admitTechnicalIn: (
      tx: DbExecutor,
      input: {
        commandID?: string;
        projectID: string;
        ticketID: string;
        userID: string;
        sourceCommit: string;
      },
    ) =>
      recordTurnIn(tx, {
        kind: "project-message",
        commandId: input.commandID ?? crypto.randomUUID(),
        projectId: input.projectID,
        ticketId: input.ticketID,
        createdBy: input.userID,
        intent: "technical-planning",
        sourceCommit: input.sourceCommit,
        text: "Prepare the technical design for the confirmed product specification.",
      }),
    dispatchTurn(turn: ProjectTurn) {
      if (closed || activeRuns.byCommand(turn.command.commandId)) return;
      try {
        void startTurnRun(turn);
      } catch {}
    },
    confirmEpic: createEpicConfirmation(database),
    async get(
      projectID: string,
      ticketID: string | undefined,
      userID: string,
      conversationID?: string,
    ) {
      await projectAuthorityIn(database.db, userID, projectID);
      const root = await findConversation(database, projectID, ticketID, userID, conversationID);
      return root ? view(root, userID) : null;
    },
    listSessions(projectID: string, userID: string) {
      return listProjectConversations(database, projectID, userID, (id) =>
        Boolean(activeRuns.byConversation(id)),
      );
    },
    settleSession(projectID: string, conversationID: string, userID: string, settled: boolean) {
      return settleConversation(database, projectID, conversationID, userID, settled);
    },
    async message(input: ProjectMessageInput) {
      const sourceCommit = activeRuns.byCommand(input.commandId)
        ? undefined
        : await resolveMessageSourceCommit(input);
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
          ...(input.studioFocus && { studioFocus: input.studioFocus }),
          ...(input.intent && { intent: input.intent }),
          ...(sourceCommit && { sourceCommit }),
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
        this.message({ ...input, projectId, userId, observer }),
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
        this.answer({ ...input, projectId, userId, observer }),
      );
    },
    async observe(input: ProjectObserveInput) {
      const { root, run } = await resolveTurnScope(input);
      if (run) {
        const live = turnMeta.get(run.id);
        if (live?.isDeveloperRestricted())
          await projectDevelopmentAuthorityIn(database.db, input.userId, input.projectId);
        if (live?.progress) input.observer.progress?.(run.id, live.progress);
        const listener = (v: ProjectAgentProgress) => {
          if (!input.signal.aborted) input.observer.progress?.(run.id, v);
        };
        live?.listeners.add(listener);
        try {
          if (run.done) await waitForTurn(run.done, input.signal);
        } finally {
          live?.listeners.delete(listener);
        }
        if (input.signal.aborted) return null;
      }
      return view(await readConversation(database.db, root.id), input.userId);
    },
    streamObserve(
      userId: string,
      projectId: string,
      input: Omit<ProjectObserveInput, "projectId" | "userId" | "observer" | "signal">,
      signal: AbortSignal,
    ) {
      return streamConversation(userId, projectId, signal, (observer) =>
        this.observe({ ...input, projectId, userId, observer, signal }),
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
