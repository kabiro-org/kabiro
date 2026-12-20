import { and, desc, eq, exists, gt, inArray, isNotNull, type SQLWrapper, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { DbExecutor } from "#db/client";
import { conversationEntry, project, ticket, ticketConversation, ticketRevision } from "#db/schema";
import {
  type InterviewAnswer,
  interviewQuestionInput,
  type NonTicketConversationSpace,
  normalizeInterviewAnswer,
  type PlanningIntent,
  type ProjectAgentProgress,
  type ResponseLocale,
  type StudioFocus,
  type TurnObservation,
} from "#domain/conversation";
import type { ModelConnectionReference } from "#domain/models";
import { technicalPlanningBaseInput } from "#domain/requirement";
import type { createForgejoClient } from "#forge/forge";
import { forgeRepositoryFromURL } from "#forge/repository";
import type { createMCPConnections } from "../../integrations/mcp/api";
import {
  canDevelopIn,
  projectAuthorityIn,
  projectDevelopmentAuthorityIn,
} from "../../platform/access/api";
import { CommandError } from "../../shared/command-error";
import { type ActiveRun, activeRuns } from "../active-runs";
import {
  appendConversationEntry,
  type ConversationRow,
  ensureConversationIn,
  findConversation,
  lockConversation,
  readConversation,
  readConversationEntries,
} from "../conversations/api";
import {
  createDefaultModelConnections,
  type createModelConnections,
  createModelSettingsController,
} from "../models/api";
import { createSkillController } from "../skills/api";
import type { ConversationView } from "./contracts";
import { createEpicConfirmation } from "./epic-confirmation";
import { createProjectStreamRuntime } from "./response-stream";
import { admittedProjectContext, admittedTicketContext } from "./ticket-context";
import { executeProjectTurn } from "./turn-execution";
import {
  filterVisibleEntries,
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
  intent?: PlanningIntent | undefined;
  observer?: ProjectResponseObserver | undefined;
  contextId?: string | undefined;
  space?: NonTicketConversationSpace | undefined;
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
  contextId?: string | undefined;
  space?: NonTicketConversationSpace | undefined;
  locale?: ResponseLocale | undefined;
};
export type ProjectTurnScopeInput = {
  projectId: string;
  userId: string;
  turnId: string;
  ticketId?: string | undefined;
  contextId?: string | undefined;
  space?: NonTicketConversationSpace | undefined;
};
export type ProjectObserveInput = ProjectTurnScopeInput & {
  observer: ProjectResponseObserver;
  signal: AbortSignal;
};

type LivePlanMeta = {
  isDeveloperRestricted: () => boolean;
  skills: TurnObservation["skills"];
  outcome?: { state: "completed" | "failed" | "stopped"; summary: string };
};
type ModelResolverDeps = {
  modelSettings: ReturnType<typeof createModelSettingsController>;
  modelConnections: ReturnType<typeof createModelConnections>;
};

const sameContext = (col: SQLWrapper, contextId?: string) =>
  sql<boolean>`${col}->>'contextId' IS NOT DISTINCT FROM ${contextId ?? null}`;

export async function resolveTechnicalDesignModel(
  deps: ModelResolverDeps,
  tx: DbExecutor,
  scope: { projectID: string; userID: string },
): Promise<{ modelId: string; modelConnection?: ModelConnectionReference }> {
  const [buildConnection, planningConnection] = await Promise.all([
    deps.modelConnections.reference("build", tx),
    deps.modelConnections.reference("planning", tx),
  ]);
  const envBuild =
    !planningConnection &&
    Boolean(process.env["KABIRO_AGENT_MODEL_ID"]?.trim()) &&
    Boolean(process.env["KABIRO_MODEL_API_KEY"]?.trim());
  if (buildConnection || envBuild) {
    try {
      const modelId = await deps.modelSettings.resolve("build", tx, scope);
      return { modelId, ...(buildConnection ? { modelConnection: buildConnection } : {}) };
    } catch (cause) {
      if (!(cause instanceof CommandError && cause.code === "unavailable")) throw cause;
    }
  }
  const modelId = await deps.modelSettings.resolve("planning", tx, scope);
  return { modelId, ...(planningConnection ? { modelConnection: planningConnection } : {}) };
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
      .select({ id: ticket.approvedRequirementRevisionId })
      .from(ticket)
      .where(and(eq(ticket.id, ticketID), isNotNull(ticket.approvedRequirementRevisionId))),
  ]);
  if (!ticketContext?.revisionId || ticketContext.implementationAdmitted || scope) {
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
    documentId: ticketContext.documentId,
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
              sql<boolean>`${newer.payload}->>'contextId' IS NOT DISTINCT FROM ${q.payload}->>'contextId'`,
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
        sameContext(q.payload, command.contextId),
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

async function findReplayedCommandIn(tx: DbExecutor, request: ProjectTurnRequest) {
  const [existing] = await tx
    .select({
      conversationId: conversationEntry.conversationId,
      projectId: ticketConversation.projectId,
      createdBy: conversationEntry.createdBy,
      turnId: sql<string | null>`${conversationEntry.payload}->>'turnId'`,
    })
    .from(conversationEntry)
    .innerJoin(ticketConversation, eq(ticketConversation.id, conversationEntry.conversationId))
    .where(eq(sql<string>`${conversationEntry.payload}->>'commandId'`, request.commandId))
    .limit(1);
  if (!existing) return undefined;
  await projectAuthorityIn(tx, request.createdBy, request.projectId);
  if (existing.projectId !== request.projectId || existing.createdBy !== request.createdBy)
    throw new CommandError("conflict", "This command belongs to another conversation");
  return {
    replayed: true as const,
    conversationId: existing.conversationId,
    turnId: existing.turnId ?? crypto.randomUUID(),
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
    ...(command.contextId ? { contextId: command.contextId } : {}),
  };
  const commonPayload = {
    commandId: command.commandId,
    turnId,
    projectContext,
    ...(command.locale ? { locale: command.locale } : {}),
    ...(ticketContext ? { ticketContext } : {}),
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
        ...(command.intent ? { intent: command.intent } : {}),
        ...(command.studioFocus ? { studioFocus: command.studioFocus } : {}),
        ...(command.sourceCommit
          ? { sourceCommit: command.sourceCommit, visibility: "developer" }
          : {}),
        ...(technicalBase ? { technicalBase } : {}),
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
      ...(answer.devOnly ? { visibility: "developer" } : {}),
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

async function findReplayedSourceCommit(database: ProjectAgentDatabase, commandId: string) {
  const [row] = await database.db
    .select({ sourceCommit: sql<string | null>`${conversationEntry.payload}->>'sourceCommit'` })
    .from(conversationEntry)
    .where(eq(sql<string>`${conversationEntry.payload}->>'commandId'`, commandId))
    .limit(1);
  return row?.sourceCommit ?? undefined;
}

export function createProjectAgentController(
  database: ProjectAgentDatabase,
  knowledge?: ProjectKnowledgeTools,
  mcp?: ReturnType<typeof createMCPConnections>,
  _unusedRetainedMessages?: unknown,
  deps?: {
    modelSettings?: ReturnType<typeof createModelSettingsController>;
    modelConnections?: ReturnType<typeof createModelConnections>;
    modelAllowedOrigins?: readonly string[];
    coordinator?: WorkerCoordinator;
    forge?: Pick<ReturnType<typeof createForgejoClient>, "getDefaultBranchCached">;
    forgeOrigin?: { apiURL: string; owner: string; publicURL?: string };
  },
) {
  const modelSettings = deps?.modelSettings ?? createModelSettingsController(database);
  const modelConnections =
    deps?.modelConnections ??
    createDefaultModelConnections(database, {
      ...(deps?.modelAllowedOrigins ? { allowedOrigins: deps.modelAllowedOrigins } : {}),
    });
  const skills = createSkillController(database);
  const progress = new Map<string, ProjectAgentProgress>();
  const liveMeta = new Map<string, LivePlanMeta>();
  const stagedTechnical = new Map<string, ProjectTurn>();
  const pending = new Set<Promise<void>>();
  const responses = new Set<AbortController>();
  const streamRuntime = createProjectStreamRuntime();
  let closed = false;
  let closing: Promise<void> | undefined;

  const track = (work: Promise<void>) => {
    pending.add(work);
    const clear = () => void pending.delete(work);
    work.then(clear, clear);
    return work;
  };

  const executionDeps = {
    database,
    modelConnections,
    skills,
    progress,
    responses,
    streamRuntime,
    setDeveloperRestricted: (turnID: string, check: () => boolean) => {
      const meta = liveMeta.get(turnID);
      if (meta) meta.isDeveloperRestricted = check;
    },
    onSkillsLoaded: (turnID: string, loaded: TurnObservation["skills"]) => {
      const meta = liveMeta.get(turnID);
      if (meta) meta.skills = loaded;
    },
    onOutcome: (turnID: string, state: "completed" | "failed" | "stopped", summary: string) => {
      const meta = liveMeta.get(turnID);
      if (meta) meta.outcome = { state, summary };
    },
    isClosed: () => closed,
    ...(knowledge ? { knowledge } : {}),
    ...(mcp ? { mcp } : {}),
    ...(deps?.coordinator ? { coordinator: deps.coordinator } : {}),
  };

  async function recordTurnIn(
    tx: DbExecutor,
    request: ProjectTurnRequest,
  ): Promise<
    | { replayed: true; turnId: string; conversationId: string }
    | { replayed: false; turn: ProjectTurn }
  > {
    const replayed = await findReplayedCommandIn(tx, request);
    if (replayed) return replayed;

    const root = await ensureConversationIn(
      tx,
      request.projectId,
      request.ticketId ?? undefined,
      request.createdBy,
      request.space,
    );
    const current = await lockConversation(tx, root.id);
    if (!current) throw new CommandError("conflict", "This conversation is read-only.");
    if (current.mode === "build")
      throw new CommandError("conflict", "Build messages belong to the Change Agent");

    const command: ProjectTurnCommand = { ...request, conversationId: current.id };
    if (
      command.kind === "project-message" &&
      (command.intent === "full-planning" ||
        command.intent === "technical-planning" ||
        Boolean(command.sourceCommit))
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
    const resolveModel = () =>
      isTechnical
        ? resolveTechnicalDesignModel({ modelSettings, modelConnections }, tx, scope)
        : Promise.all([
            modelSettings.resolve("planning", tx, scope),
            modelConnections.reference("planning", tx),
          ]).then(([modelId, modelConnection]) => ({
            modelId,
            ...(modelConnection ? { modelConnection } : {}),
          }));
    const [{ modelId, modelConnection }, assignedSkills, ticketContext, projectContext] =
      await Promise.all([
        resolveModel(),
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
          ...(modelConnection ? { modelConnection } : {}),
          modelId,
          skillRevisionIds: assignedSkills.revisionIds,
          requiredSkillRevisionIds: assignedSkills.requiredRevisionIds,
        },
      },
    };
  }

  function readLiveOrRecentTurn(conversationID: string): TurnObservation | undefined {
    const live = activeRuns.byConversation(conversationID);
    if (live) {
      const curProgress = progress.get(live.id);
      return {
        id: live.id,
        commandId: live.commandId,
        state: "running",
        engine: "native",
        mode: "plan",
        modelId: live.modelId,
        ...(curProgress ? { progress: curProgress } : {}),
        skills: liveMeta.get(live.id)?.skills ?? [],
      };
    }
    return activeRuns.lastOutcome(conversationID);
  }

  async function view(
    current: ConversationRow | undefined,
    userID: string,
  ): Promise<ConversationView | null> {
    if (!current) return null;
    const [developer, history] = await Promise.all([
      canDevelopIn(database.db, userID, current.projectId),
      readConversationEntries(database, current.id, undefined, { stripContext: true }),
    ]);
    return {
      ...current,
      version: Number(current.version),
      ticketId: current.ticketId ?? undefined,
      contextId: null,
      entries: filterVisibleEntries(history, developer).map((entry) => ({
        ...entry,
        ordinal: Number(entry.ordinal),
        inReplyToEntryId: entry.inReplyToEntryId ?? undefined,
        requirementRevisionId: entry.requirementRevisionId ?? undefined,
      })),
      turn: readLiveOrRecentTurn(current.id),
    };
  }

  function startTurnRun(turn: ProjectTurn, observer?: ProjectResponseObserver) {
    if (closed) return Promise.resolve();
    const abort = new AbortController();
    const meta: LivePlanMeta = {
      isDeveloperRestricted: () =>
        turn.command.kind === "project-message" && turn.command.intent === "technical-planning",
      skills: [],
    };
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
      ...(turn.authority.modelConnection
        ? { modelConnection: turn.authority.modelConnection }
        : {}),
      skillRevisionIds: turn.authority.skillRevisionIds,
      admittedMcp: {},
      abort,
      startedAt: Date.now(),
    };
    if (!activeRuns.start(run))
      throw new CommandError("conflict", "Another turn is already active for this conversation");
    liveMeta.set(turn.id, meta);
    observer?.admitted(turn.id);
    const done = track(
      executeProjectTurn(executionDeps, turn, observer, abort).finally(() => {
        const outcome = meta.outcome ?? {
          state: "failed" as const,
          summary: "The turn did not complete. Your input is saved.",
        };
        const observation: TurnObservation = {
          id: turn.id,
          commandId: turn.command.commandId,
          state: outcome.state,
          summary: outcome.summary,
          engine: "native",
          mode: "plan",
          modelId: turn.authority.modelId,
          skills: meta.skills,
        };
        liveMeta.delete(turn.id);
        activeRuns.finish(turn.id, { scope: turn.command.conversationId, observation });
      }),
    );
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
      return view(await readConversation(database, running.conversationId), userID);
    }

    const scopeBusy = activeRuns
      .all()
      .some(
        (r) =>
          r.projectId === request.projectId &&
          (request.ticketId !== null
            ? r.ticketId === request.ticketId
            : r.ticketId === null && r.userId === request.createdBy),
      );
    if (scopeBusy)
      throw new CommandError("conflict", "Another turn is already active for this conversation");

    const admitted = await database.db.transaction((tx) => recordTurnIn(tx, request));
    if (admitted.replayed) {
      observer?.admitted(admitted.turnId);
      return view(await readConversation(database, admitted.conversationId), userID);
    }
    await startTurnRun(admitted.turn, observer);
    return view(await readConversation(database, admitted.turn.command.conversationId), userID);
  }

  async function resolveTurnScope(input: ProjectTurnScopeInput) {
    await projectAuthorityIn(database.db, input.userId, input.projectId);
    const root = await findConversation(
      database,
      input.projectId,
      input.ticketId,
      input.userId,
      input.space,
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
        const branch = await deps.forge.getDefaultBranchCached(repository);
        if (branch.name !== row.defaultBranch)
          throw new Error("Project default branch does not match Forge");
        return branch.headSha;
      }
    }
    if (!knowledge) throw new CommandError("unavailable", "Project code research is unavailable.");
    return (await knowledge.codePaths(projectID, "", userID)).commitSha;
  }

  async function resolveMessageSourceCommit(input: ProjectMessageInput) {
    const { projectId, ticketId, userId, commandId, intent, contextId } = input;
    if (intent === "full-planning" || intent === "technical-planning") {
      await projectDevelopmentAuthorityIn(database.db, userId, projectId);
      const prev = await findReplayedSourceCommit(database, commandId);
      if (prev) return prev;
      if (!knowledge)
        throw new CommandError("unavailable", "Project code research is unavailable.");
      return resolveProjectHeadCommit(projectId, userId);
    }
    if (
      intent !== undefined ||
      !ticketId ||
      contextId ||
      !knowledge ||
      !(await canDevelopIn(database.db, userId, projectId))
    )
      return undefined;
    const prev = await findReplayedSourceCommit(database, commandId);
    if (prev) return prev;
    return (await hasCurrentTechnicalDesign(database, ticketId))
      ? resolveProjectHeadCommit(projectId, userId)
      : undefined;
  }

  return {
    shutdown() {
      closed = true;
      for (const response of responses) response.abort();
      closing ??= (async () => {
        while (pending.size) await Promise.allSettled([...pending]);
        streamRuntime.shutdown();
      })();
      return closing;
    },
    admitTechnicalIn: async (
      tx: DbExecutor,
      input: {
        commandID: string;
        projectID: string;
        ticketID: string;
        userID: string;
        sourceCommit: string;
        contextID?: string;
      },
    ) => {
      const admitted = await recordTurnIn(tx, {
        kind: "project-message",
        commandId: input.commandID,
        projectId: input.projectID,
        ticketId: input.ticketID,
        createdBy: input.userID,
        intent: "technical-planning",
        sourceCommit: input.sourceCommit,
        text: "Prepare the technical design for the confirmed product specification.",
        ...(input.contextID ? { contextId: input.contextID } : {}),
      });
      if (!admitted.replayed) stagedTechnical.set(admitted.turn.id, admitted.turn);
      return admitted;
    },
    confirmEpic: createEpicConfirmation(database),
    async recover() {
      if (closed || !stagedTechnical.size) return;
      const pending = [...stagedTechnical.values()];
      stagedTechnical.clear();
      for (const turn of pending) {
        if (!activeRuns.byCommand(turn.command.commandId)) {
          try {
            void startTurnRun(turn);
          } catch {
            /* another turn owns this conversation */
          }
        }
      }
    },
    async get(
      projectID: string,
      ticketID: string | undefined,
      userID: string,
      _contextID?: string,
      space?: NonTicketConversationSpace,
    ) {
      await projectAuthorityIn(database.db, userID, projectID);
      const root = await findConversation(database, projectID, ticketID, userID, space);
      if (!root) return null;
      return view(await readConversation(database, root.id), userID);
    },
    async message(input: ProjectMessageInput) {
      const sourceCommit = await resolveMessageSourceCommit(input);
      return admitRespondAndView(
        {
          kind: "project-message",
          commandId: input.commandId,
          projectId: input.projectId,
          ticketId: input.ticketId ?? null,
          createdBy: input.userId,
          text: input.text,
          ...(input.space ? { space: input.space } : {}),
          ...(input.studioFocus ? { studioFocus: input.studioFocus } : {}),
          ...(input.intent ? { intent: input.intent } : {}),
          ...(sourceCommit ? { sourceCommit } : {}),
          ...(input.contextId ? { contextId: input.contextId } : {}),
          ...(input.locale ? { locale: input.locale } : {}),
        },
        input.userId,
        input.observer,
      );
    },
    answer: (input: ProjectAnswerInput) =>
      admitRespondAndView(
        {
          kind: "project-answer",
          commandId: input.commandId,
          projectId: input.projectId,
          ticketId: input.ticketId ?? null,
          createdBy: input.userId,
          questionEntryId: input.questionEntryId,
          answer: input.answer,
          ...(input.space ? { space: input.space } : {}),
          ...(input.contextId ? { contextId: input.contextId } : {}),
          ...(input.locale ? { locale: input.locale } : {}),
        },
        input.userId,
      ),
    async observe(input: ProjectObserveInput) {
      const { root, run } = await resolveTurnScope(input);
      if (run) {
        if (liveMeta.get(run.id)?.isDeveloperRestricted())
          await projectDevelopmentAuthorityIn(database.db, input.userId, input.projectId);
        const cur = progress.get(run.id);
        if (cur) input.observer.progress?.(run.id, cur);
        const unsub = streamRuntime.subscribeProgress(run.id, (v) => {
          if (!input.signal.aborted) input.observer.progress?.(run.id, v);
        });
        try {
          if (run.done) await waitForTurn(run.done, input.signal);
        } finally {
          unsub();
        }
        if (input.signal.aborted) return null;
      }
      return view(await readConversation(database, root.id), input.userId);
    },
    async stop(input: ProjectTurnScopeInput) {
      const { root, run } = await resolveTurnScope(input);
      if (run) {
        if (run.ticketId === null && run.userId !== input.userId)
          throw new CommandError("forbidden", "You can only stop your own Project chat turn.");
        run.abort.abort(new ProjectTurnStoppedError());
        if (run.done) await waitForTurn(run.done, AbortSignal.timeout(5_000));
      }
      return view(await readConversation(database, root.id), input.userId);
    },
  };
}
