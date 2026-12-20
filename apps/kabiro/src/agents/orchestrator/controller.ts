import { eq, sql } from "drizzle-orm";
import type { DbExecutor } from "#db/client";
import { conversationEntry, project } from "#db/schema";
import type {
  InterviewAnswer,
  NonTicketConversationSpace,
  PlanningIntent,
  ProjectAgentProgress,
  ResponseLocale,
  StudioFocus,
  TurnObservation,
} from "#domain/conversation";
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
  type ConversationRow,
  findConversation,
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
import {
  admitProjectTurn,
  filterVisibleEntries,
  hasCurrentTechnicalDesign,
  type ProjectAgentDatabase,
  type ProjectKnowledgeTools,
  type ProjectResponseObserver,
  type ProjectTurn,
  type ProjectTurnRequest,
  type WorkerCoordinator,
} from "./turn-admission";
import { executeProjectTurn } from "./turn-execution";
import { ProjectTurnStoppedError } from "./turn-publication";

export type { ProjectResponseObserver } from "./turn-admission";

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

  const admissionDeps = { database, modelSettings, modelConnections, skills };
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

    const admitted = await admitProjectTurn(admissionDeps, request);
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
    admitTechnicalIn: (
      tx: DbExecutor,
      input: {
        commandID: string;
        projectID: string;
        ticketID: string;
        userID: string;
        sourceCommit: string;
        contextID?: string;
      },
    ) =>
      admitProjectTurn(
        admissionDeps,
        {
          kind: "project-message",
          commandId: input.commandID,
          projectId: input.projectID,
          ticketId: input.ticketID,
          createdBy: input.userID,
          intent: "technical-planning",
          sourceCommit: input.sourceCommit,
          text: "Prepare the technical design for the confirmed product specification.",
          ...(input.contextID ? { contextId: input.contextID } : {}),
        },
        tx,
      ),
    confirmEpic: createEpicConfirmation(database),
    async recover() {},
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
