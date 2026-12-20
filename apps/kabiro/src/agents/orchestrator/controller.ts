import { and, asc, eq, inArray, isNull } from "drizzle-orm";
import type { DbExecutor } from "#db/client";
import { agentTurn, project } from "#db/schema";
import type { AgentTurnRecord } from "#domain/agent-execution";
import type {
  InterviewAnswer,
  NonTicketConversationSpace,
  PlanningIntent,
  ProjectAgentProgress,
  ResponseLocale,
  StudioFocus,
} from "#domain/conversation";
import type { createForgejoClient } from "#forge/forge";
import { forgeRepositoryFromURL } from "#forge/repository";
import type { createMCPConnections } from "../../integrations/mcp/api";
import {
  canDevelopIn,
  projectAuthorityIn,
  projectDevelopmentAuthorityIn,
} from "../../platform/access/api";
import { reportFailure } from "../../platform/server/failure-log";
import { createUsageJournal } from "../../platform/usage/api";
import { CommandError } from "../../shared/command-error";
import { createAgentTurnStore, readTurnObservation } from "../agent/api";
import {
  type ConversationRow,
  contextCommandIn,
  contextsIn,
  contextTranscriptIn,
  ensureConversationIn,
  findConversation,
  insertContextIn,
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
import {
  admitProjectTurn,
  filterVisibleEntries,
  hasCurrentTechnicalDesign,
  type ProjectAgentDatabase,
  type ProjectKnowledgeTools,
  type ProjectResponseObserver,
  type ProjectTurnRequest,
  type RetainedMessagesReader,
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
  retainedMessages?: RetainedMessagesReader,
  deps?: {
    modelSettings?: ReturnType<typeof createModelSettingsController>;
    modelConnections?: ReturnType<typeof createModelConnections>;
    modelAllowedOrigins?: readonly string[];
    coordinator?: WorkerCoordinator;
    forge?: Pick<ReturnType<typeof createForgejoClient>, "getDefaultBranchCached">;
    forgeOrigin?: { apiURL: string; owner: string; publicURL?: string };
  },
) {
  const turns = createAgentTurnStore(database);
  const modelSettings = deps?.modelSettings ?? createModelSettingsController(database);
  const modelConnections =
    deps?.modelConnections ??
    createDefaultModelConnections(database, {
      ...(deps?.modelAllowedOrigins ? { allowedOrigins: deps.modelAllowedOrigins } : {}),
    });
  const skills = createSkillController(database);
  const progress = new Map<string, ProjectAgentProgress>();
  const pending = new Set<Promise<void>>();
  const responses = new Set<AbortController>();
  const streamRuntime = createProjectStreamRuntime();
  const activeTurns = new Map<
    string,
    { done: Promise<void>; abort: AbortController; isDeveloperRestricted: () => boolean }
  >();
  const recoveringTurns = new Set<string>();
  let closed = false;
  let closing: Promise<void> | undefined;

  const track = (work: Promise<void>) => {
    pending.add(work);
    const clear = () => void pending.delete(work);
    work.then(clear, clear);
    return work;
  };

  async function recoverTurn(id: string) {
    if (closed || recoveringTurns.has(id) || activeTurns.has(id)) return;
    recoveringTurns.add(id);
    try {
      const record = await turns.get(id);
      if (closed || !record || record.authority.mode === "build" || "changeId" in record.command)
        return;
      if (record.state === "pending")
        return void respond(record).catch(reportFailure("Project agent dispatch"));
      if (
        (record.state === "dispatching" || record.state === "running") &&
        (await turns.quarantineExpiredProject(id))
      )
        await createUsageJournal(database).settle(`turn:${id}`);
    } finally {
      recoveringTurns.delete(id);
    }
  }

  const observeTurnRecovery = (id: string) => {
    if (!closed && !recoveringTurns.has(id) && !activeTurns.has(id))
      void track(recoverTurn(id).catch(reportFailure("Project agent turn recovery")));
  };

  const admissionDeps = { database, turns, modelSettings, modelConnections, skills };
  const executionDeps = {
    database,
    turns,
    modelConnections,
    skills,
    progress,
    responses,
    streamRuntime,
    setDeveloperRestricted: (turnID: string, check: () => boolean) => {
      const active = activeTurns.get(turnID);
      if (active) active.isDeveloperRestricted = check;
    },
    isClosed: () => closed,
    onDispatchStarted: observeTurnRecovery,
    ...(knowledge ? { knowledge } : {}),
    ...(mcp ? { mcp } : {}),
    ...(deps?.coordinator ? { coordinator: deps.coordinator } : {}),
  };

  async function view(
    current: ConversationRow | undefined,
    userID: string,
  ): Promise<ConversationView | null> {
    if (!current) return null;
    const developer = await canDevelopIn(database.db, userID, current.projectId);
    const isActiveCoding =
      current.mode === "build" &&
      (current.contextId ?? null) === (current.activeCodingContextId ?? null);
    const readArchive = async () => {
      if (!developer || current.mode !== "build" || isActiveCoding) return null;
      const archive = await contextTranscriptIn(database.db, current.id, current.contextId);
      if (!archive) return null;
      if (archive.transcript["messagesAvailable"] === true || !retainedMessages)
        return archive.transcript;
      const observed = await retainedMessages(current.id, current.contextId);
      return observed ? { ...archive.transcript, ...observed } : archive.transcript;
    };
    const [history, turn, contexts, codingHistory] = await Promise.all([
      readConversationEntries(database, current.id, current.contextId, { stripContext: true }),
      readTurnObservation(database, {
        conversationID: current.id,
        ...(current.contextId ? { contextID: current.contextId } : {}),
      }),
      database.db.transaction((tx) => contextsIn(tx, current.id)),
      readArchive(),
    ]);
    return {
      ...current,
      version: Number(current.version),
      ticketId: current.ticketId ?? undefined,
      contextId: current.contextId ?? null,
      activeCodingContextId: current.activeCodingContextId ?? null,
      contexts,
      codingHistory: codingHistory as ConversationView["codingHistory"],
      isActiveCoding,
      entries: filterVisibleEntries(history, developer).map((entry) => ({
        ...entry,
        ordinal: Number(entry.ordinal),
        inReplyToEntryId: entry.inReplyToEntryId ?? undefined,
        requirementRevisionId: entry.requirementRevisionId ?? undefined,
      })),
      turn: turn
        ? { ...turn, ...(progress.has(turn.id) ? { progress: progress.get(turn.id) } : {}) }
        : undefined,
    };
  }

  function respond(record: AgentTurnRecord, observer?: ProjectResponseObserver) {
    if (closed) return Promise.resolve();
    const abort = new AbortController();
    const entry = {
      done: Promise.resolve(),
      abort,
      isDeveloperRestricted: () =>
        record.command.kind === "project-message" && record.command.intent === "technical-planning",
    };
    entry.done = track(
      executeProjectTurn(executionDeps, record, observer, abort).finally(() => {
        if (activeTurns.get(record.id) === entry) activeTurns.delete(record.id);
      }),
    );
    activeTurns.set(record.id, entry);
    return entry.done;
  }

  async function admitRespondAndView(
    request: ProjectTurnRequest,
    userID: string,
    observer?: ProjectResponseObserver,
  ) {
    const { turn } = await admitProjectTurn(admissionDeps, request);
    observer?.admitted(turn.id);
    await respond(turn, observer);
    if (!turn.command.conversationId) throw new Error("Project conversation required");
    return view(
      await readConversation(database, turn.command.conversationId, turn.command.contextId),
      userID,
    );
  }

  const resolveContextID = async (rootID: string, contextID: string | undefined) =>
    contextID === "original"
      ? undefined
      : (contextID ??
        (await readConversation(database, rootID))?.activeCodingContextId ??
        undefined);

  async function resolveConversationTurn(input: ProjectTurnScopeInput) {
    await projectAuthorityIn(database.db, input.userId, input.projectId);
    const root = await findConversation(
      database,
      input.projectId,
      input.ticketId,
      input.userId,
      input.space,
    );
    if (!root) throw new CommandError("not-found", "Conversation not found");
    const resolvedContextID = await resolveContextID(root.id, input.contextId);
    const record = await turns.get(input.turnId);
    if (
      !record ||
      record.authority.mode === "build" ||
      record.command.projectId !== input.projectId ||
      record.command.conversationId !== root.id ||
      (record.command.contextId ?? undefined) !== resolvedContextID
    )
      throw new CommandError("not-found", "Conversation turn not found");
    return { root, resolvedContextID, record };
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
      const prev = await turns.getByCommand(commandId);
      if (prev?.command.kind === "project-message" && prev.command.sourceCommit)
        return prev.command.sourceCommit;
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
    const prev = await turns.getByCommand(commandId);
    if (prev?.command.kind === "project-message") return prev.command.sourceCommit;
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
    async recover() {
      if (closed) return;
      const openTurns = await database.db
        .select({ id: agentTurn.id })
        .from(agentTurn)
        .where(
          and(
            isNull(agentTurn.changeId),
            inArray(agentTurn.state, ["pending", "dispatching", "running"]),
          ),
        )
        .orderBy(asc(agentTurn.createdAt));
      for (const record of openTurns) observeTurnRecovery(record.id);
    },
    async get(
      projectID: string,
      ticketID: string | undefined,
      userID: string,
      contextID?: string,
      space?: NonTicketConversationSpace,
    ) {
      await projectAuthorityIn(database.db, userID, projectID);
      const root = await findConversation(database, projectID, ticketID, userID, space);
      if (!root) return null;
      return view(
        await readConversation(database, root.id, await resolveContextID(root.id, contextID)),
        userID,
      );
    },
    async newConversation(
      projectID: string,
      ticketID: string | undefined,
      userID: string,
      commandID: string,
      space?: NonTicketConversationSpace,
    ) {
      const id = await database.db.transaction(async (tx) => {
        const root = await ensureConversationIn(tx, projectID, ticketID, userID, space);
        await lockConversation(tx, root.id);
        const previous = await contextCommandIn(tx, {
          conversationID: root.id,
          commandID,
          createdBy: userID,
          kind: "research",
        });
        if (previous) return previous;
        const contextID = crypto.randomUUID();
        await insertContextIn(tx, {
          id: contextID,
          conversationID: root.id,
          commandID,
          kind: "research",
          title: "New conversation",
          createdBy: userID,
          mode: "plan",
        });
        return contextID;
      });
      return this.get(projectID, ticketID, userID, id, space);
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
      const { root, resolvedContextID } = await resolveConversationTurn(input);
      const active = activeTurns.get(input.turnId);
      if (active) {
        await projectAuthorityIn(database.db, input.userId, input.projectId);
        if (active.isDeveloperRestricted())
          await projectDevelopmentAuthorityIn(database.db, input.userId, input.projectId);
        const cur = progress.get(input.turnId);
        if (cur) input.observer.progress?.(input.turnId, cur);
        const unsub = streamRuntime.subscribeProgress(input.turnId, (v) => {
          if (!input.signal.aborted) input.observer.progress?.(input.turnId, v);
        });
        try {
          await waitForTurn(active.done, input.signal);
        } finally {
          unsub();
        }
        if (input.signal.aborted) return null;
      }
      return view(await readConversation(database, root.id, resolvedContextID), input.userId);
    },
    async stop(input: ProjectTurnScopeInput) {
      const { root, resolvedContextID, record } = await resolveConversationTurn(input);
      if (record.command.ticketId === null && record.command.createdBy !== input.userId)
        throw new CommandError("forbidden", "You can only stop your own Project chat turn.");
      const active = activeTurns.get(input.turnId);
      if (active) {
        active.abort.abort(new ProjectTurnStoppedError());
        await waitForTurn(active.done, AbortSignal.timeout(5_000));
      } else if (record.state === "pending") {
        const dispatched = await turns.beginDispatch(input.turnId);
        if (dispatched)
          await turns.settle(dispatched.id, "stopped", "Stopped by user. Your input is saved.");
      }
      return view(await readConversation(database, root.id, resolvedContextID), input.userId);
    },
  };
}
