import { kabiroSigningSecret } from "#auth/signing-secret";
import type { DatabaseTransaction } from "#db/client";
import type {
  InterviewAnswer,
  NonTicketConversationSpace,
  PlanningIntent,
  StudioFocus,
} from "#domain/conversation/conversation";
import type { ProjectAgentProgress } from "#domain/conversation/turn-observation";
import { createAccessController } from "../access/api";
import { createAgentTurnStore, createUsageObservations } from "../agent/api";
import type { AgentTurnRecord } from "../agent/turn-record";
import { CommandError } from "../command-error";
import {
  type BroadcastPhraser,
  type ConversationRow,
  findConversation,
  readConversation,
} from "../conversations/api";
import type { createMCPConnections } from "../mcp/api";
import {
  createModelConnections,
  createModelSettingsController,
  createOpenBaoModelSecrets,
} from "../models/api";
import { createSkillController } from "../skills/api";
import { buildConversationView, createResearchContext } from "./conversation-view";
import { createEpicConfirmation } from "./epic-confirmation";
import { searchResearch } from "./research";
import type { ProjectStreamRuntime } from "./stream-runtime";
import { admitProjectTurn, hasCurrentTechnicalDesign } from "./turn-admission";
import { executeProjectTurn } from "./turn-execution";
import { ProjectTurnStoppedError } from "./turn-publication";
import { createTurnRecovery } from "./turn-recovery";
import type {
  ProjectAgentDatabase,
  ProjectKnowledgeTools,
  ProjectResponseObserver,
  RetainedMessagesReader,
  WorkerCoordinator,
} from "./turn-types";

export { projectAgentStructuredOutput } from "./adapter";
export type { ProjectResponseObserver } from "./turn-types";

export async function searchProjectKnowledge(
  database: ProjectAgentDatabase,
  projectID: string,
  query: string,
  userID: string,
  access?: Pick<ReturnType<typeof createAccessController>, "requireProject">,
) {
  return searchResearch(database, projectID, userID, query, "knowledge", access);
}

export async function searchProjectTickets(
  database: ProjectAgentDatabase,
  projectID: string,
  query: string,
  userID: string,
  access?: Pick<ReturnType<typeof createAccessController>, "requireProject">,
) {
  return searchResearch(database, projectID, userID, query, "ticket", access);
}

export function createProjectAgentController(
  database: ProjectAgentDatabase,
  knowledge?: ProjectKnowledgeTools,
  mcp?: ReturnType<typeof createMCPConnections>,
  retainedMessages?: RetainedMessagesReader,
  deps?: {
    access?: ReturnType<typeof createAccessController>;
    modelSettings?: ReturnType<typeof createModelSettingsController>;
    modelConnections?: ReturnType<typeof createModelConnections>;
    modelAllowedOrigins?: readonly string[];
    coordinator?: WorkerCoordinator;
    broadcastPhraser?: BroadcastPhraser;
  },
) {
  const coordinator = deps?.coordinator;
  const access = deps?.access ?? createAccessController(database);
  const turns = createAgentTurnStore(database);
  const modelSettings = deps?.modelSettings ?? createModelSettingsController(database);
  const modelAllowedOrigins = deps?.modelAllowedOrigins
    ? [...deps.modelAllowedOrigins]
    : (process.env["KABIRO_MODEL_ALLOWED_ORIGINS"]
        ?.split(",")
        .map((origin) => origin.trim())
        .filter(Boolean) ?? []);
  const modelConnections =
    deps?.modelConnections ??
    createModelConnections(
      database,
      createOpenBaoModelSecrets(),
      kabiroSigningSecret(),
      modelAllowedOrigins,
    );
  const skills = createSkillController(database);
  const usage = createUsageObservations();
  const progress = new Map<string, ProjectAgentProgress>();
  const pending = new Set<Promise<void>>();
  const responses = new Set<AbortController>();
  let streamRuntimePromise: Promise<ProjectStreamRuntime> | undefined;
  const getStreamRuntime = () => {
    streamRuntimePromise ??= import("./stream-runtime").then(({ createProjectStreamRuntime }) =>
      createProjectStreamRuntime(),
    );
    return streamRuntimePromise;
  };
  const activeTurns = new Map<
    string,
    {
      done: Promise<void>;
      abort: AbortController;
      isDeveloperRestricted: () => boolean;
    }
  >();
  const lifetime = new AbortController();
  let closed = false;
  let closing: Promise<void> | undefined;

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

  function track(work: Promise<void>) {
    pending.add(work);
    const settled = () => {
      pending.delete(work);
    };
    void work.then(settled, settled);
    return work;
  }

  const admissionDeps = { database, turns, modelSettings, modelConnections, skills };

  const recovery = createTurnRecovery({
    database,
    turns,
    lifetime,
    isClosed: () => closed,
    track,
    dispatch: (record) => respond(record),
  });

  const executionDeps = {
    database,
    access,
    turns,
    modelConnections,
    skills,
    usage,
    progress,
    responses,
    getStreamRuntime,
    setDeveloperRestricted: (turnID: string, check: () => boolean) => {
      const active = activeTurns.get(turnID);
      if (active) active.isDeveloperRestricted = check;
    },
    isClosed: () => closed,
    onDispatchStarted: (turnID: string) => recovery.observe(turnID),
    ...(knowledge ? { knowledge } : {}),
    ...(mcp ? { mcp } : {}),
    ...(coordinator ? { coordinator } : {}),
    ...(deps?.broadcastPhraser ? { broadcastPhraser: deps.broadcastPhraser } : {}),
  };

  const viewDeps = {
    database,
    access,
    usage,
    progress,
    ...(retainedMessages ? { retainedMessages } : {}),
  };

  function view(current: ConversationRow | undefined, userID: string) {
    return buildConversationView(viewDeps, current, userID);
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
    const work = track(
      executeProjectTurn(executionDeps, record, observer, abort).finally(() => {
        if (activeTurns.get(record.id) === entry) activeTurns.delete(record.id);
      }),
    );
    entry.done = work;
    activeTurns.set(record.id, entry);
    return work;
  }

  async function resolveMessageSourceCommit(params: {
    projectID: string;
    ticketID: string | undefined;
    userID: string;
    commandID: string;
    intent: PlanningIntent | undefined;
    contextID: string | undefined;
  }): Promise<string | undefined> {
    const { projectID, ticketID, userID, commandID, intent, contextID } = params;
    if (intent === "full-planning" || intent === "technical-planning") {
      await access.requireDevelopment(userID, projectID);
      const previous = await turns.getByCommand(commandID);
      if (previous?.command.kind === "project-message" && previous.command.sourceCommit) {
        return previous.command.sourceCommit;
      }
      if (!knowledge)
        throw new CommandError("unavailable", "Project code research is unavailable.");
      return (await knowledge.codePaths(projectID, "", userID)).commitSha;
    }
    if (
      intent !== undefined ||
      !ticketID ||
      contextID ||
      !knowledge ||
      !(await access.canDevelop(userID, projectID))
    ) {
      return undefined;
    }
    const previous = await turns.getByCommand(commandID);
    if (previous?.command.kind === "project-message") return previous.command.sourceCommit;
    if (await hasCurrentTechnicalDesign(database, ticketID)) {
      return (await knowledge.codePaths(projectID, "", userID)).commitSha;
    }
    return undefined;
  }

  async function observeActiveTurn(params: {
    active: { done: Promise<void>; isDeveloperRestricted: () => boolean };
    turnID: string;
    projectID: string;
    userID: string;
    observer: ProjectResponseObserver;
    signal: AbortSignal;
  }): Promise<boolean> {
    const { active, turnID, projectID, userID, observer, signal } = params;
    const authorizeObserver = async () => {
      await access.requireProject(userID, projectID);
      if (active.isDeveloperRestricted()) await access.requireDevelopment(userID, projectID);
    };
    await authorizeObserver();
    const settledReason = Symbol("turn-settled");
    const observeAbort = new AbortController();
    const relaySignal = () => observeAbort.abort(signal.reason);
    if (signal.aborted) observeAbort.abort(signal.reason);
    else signal.addEventListener("abort", relaySignal, { once: true });
    const stopOnSettle = () => observeAbort.abort(settledReason);
    void active.done.then(stopOnSettle, stopOnSettle);
    const currentProgress = progress.get(turnID);
    if (currentProgress) observer.progress?.(turnID, currentProgress);
    let unsubscribeProgress: (() => Promise<void>) | undefined;
    try {
      const streamRuntime = await getStreamRuntime();
      unsubscribeProgress = await streamRuntime.subscribeProgress(turnID, (value) => {
        if (!observeAbort.signal.aborted) observer.progress?.(turnID, value);
      });
      await streamRuntime.observeAnswerText(turnID, {
        signal: observeAbort.signal,
        authorize: authorizeObserver,
        onText: (text) => observer.answerText(turnID, text),
      });
    } catch (cause) {
      const settled = observeAbort.signal.aborted && observeAbort.signal.reason === settledReason;
      if (!settled) {
        if (signal.aborted) return false;
        throw cause;
      }
    } finally {
      await unsubscribeProgress?.();
      signal.removeEventListener("abort", relaySignal);
    }
    await waitForTurn(active.done, signal);
    return !signal.aborted;
  }

  return {
    shutdown() {
      closed = true;
      lifetime.abort();
      for (const response of responses) response.abort();
      closing ??= (async () => {
        while (pending.size) await Promise.allSettled([...pending]);
        if (streamRuntimePromise) {
          const runtime = await streamRuntimePromise.catch(() => undefined);
          await runtime?.shutdown();
        }
      })();
      return closing;
    },
    async admitTechnicalIn(
      tx: DatabaseTransaction,
      input: {
        commandID: string;
        projectID: string;
        ticketID: string;
        userID: string;
        sourceCommit: string;
        contextID?: string;
      },
    ) {
      return admitProjectTurn(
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
      );
    },
    confirmEpic: createEpicConfirmation(database),
    recover: () => recovery.recoverAll(),
    async get(
      projectID: string,
      ticketID: string | undefined,
      userID: string,
      contextID?: string,
      space?: NonTicketConversationSpace,
    ) {
      await access.requireProject(userID, projectID);
      const root = await findConversation(database, projectID, ticketID, userID, space);
      if (!root) return null;
      const full = await readConversation(database, root.id);
      return view(
        await readConversation(
          database,
          root.id,
          contextID === "original"
            ? undefined
            : (contextID ?? full?.activeCodingContextId ?? undefined),
        ),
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
      const id = await createResearchContext(
        database,
        projectID,
        ticketID,
        userID,
        commandID,
        space,
      );
      return this.get(projectID, ticketID, userID, id, space);
    },
    async message(
      projectID: string,
      ticketID: string | undefined,
      text: string,
      userID: string,
      commandID: string,
      intent?: PlanningIntent,
      observer?: ProjectResponseObserver,
      contextID?: string,
      space?: NonTicketConversationSpace,
      studioFocus?: StudioFocus,
    ) {
      const sourceCommit = await resolveMessageSourceCommit({
        projectID,
        ticketID,
        userID,
        commandID,
        intent,
        contextID,
      });
      const { turn } = await admitProjectTurn(admissionDeps, {
        kind: "project-message",
        commandId: commandID,
        projectId: projectID,
        ticketId: ticketID ?? null,
        createdBy: userID,
        text,
        ...(space ? { space } : {}),
        ...(studioFocus ? { studioFocus } : {}),
        ...(intent ? { intent } : {}),
        ...(sourceCommit ? { sourceCommit } : {}),
        ...(contextID ? { contextId: contextID } : {}),
      });
      observer?.admitted(turn.id);
      await respond(turn, observer);
      if (!turn.command.conversationId) throw new Error("Project conversation required");
      await access.requireProject(userID, projectID);
      return view(
        await readConversation(database, turn.command.conversationId, turn.command.contextId),
        userID,
      );
    },
    async answer(
      projectID: string,
      ticketID: string | undefined,
      questionEntryID: string,
      answer: InterviewAnswer,
      userID: string,
      commandID: string,
      contextID?: string,
      space?: NonTicketConversationSpace,
    ) {
      const { turn } = await admitProjectTurn(admissionDeps, {
        kind: "project-answer",
        commandId: commandID,
        projectId: projectID,
        ticketId: ticketID ?? null,
        createdBy: userID,
        questionEntryId: questionEntryID,
        answer,
        ...(space ? { space } : {}),
        ...(contextID ? { contextId: contextID } : {}),
      });
      await respond(turn);
      if (!turn.command.conversationId) throw new Error("Project conversation required");
      return view(
        await readConversation(database, turn.command.conversationId, turn.command.contextId),
        userID,
      );
    },
    async observe(
      projectID: string,
      turnID: string,
      ticketID: string | undefined,
      contextID: string | undefined,
      userID: string,
      observer: ProjectResponseObserver,
      signal: AbortSignal,
      space?: NonTicketConversationSpace,
    ) {
      await access.requireProject(userID, projectID);
      const root = await findConversation(database, projectID, ticketID, userID, space);
      if (!root) throw new CommandError("not-found", "Conversation not found");
      const full = await readConversation(database, root.id);
      const resolvedContextID =
        contextID === "original"
          ? undefined
          : (contextID ?? full?.activeCodingContextId ?? undefined);
      const record = await turns.get(turnID);
      if (
        !record ||
        record.authority.mode === "build" ||
        record.command.projectId !== projectID ||
        record.command.conversationId !== root.id ||
        (record.command.contextId ?? undefined) !== resolvedContextID
      )
        throw new CommandError("not-found", "Conversation turn not found");

      const active = activeTurns.get(turnID);
      if (active) {
        const completed = await observeActiveTurn({
          active,
          turnID,
          projectID,
          userID,
          observer,
          signal,
        });
        if (!completed) return null;
      }
      await access.requireProject(userID, projectID);
      return view(await readConversation(database, root.id, resolvedContextID), userID);
    },
    async stop(
      projectID: string,
      turnID: string,
      ticketID: string | undefined,
      contextID: string | undefined,
      userID: string,
      space?: NonTicketConversationSpace,
    ) {
      await access.requireProject(userID, projectID);
      const root = await findConversation(database, projectID, ticketID, userID, space);
      if (!root) throw new CommandError("not-found", "Conversation not found");
      const full = await readConversation(database, root.id);
      const resolvedContextID =
        contextID === "original"
          ? undefined
          : (contextID ?? full?.activeCodingContextId ?? undefined);
      const record = await turns.get(turnID);
      if (
        !record ||
        record.authority.mode === "build" ||
        record.command.projectId !== projectID ||
        record.command.conversationId !== root.id ||
        (record.command.contextId ?? undefined) !== resolvedContextID
      )
        throw new CommandError("not-found", "Conversation turn not found");
      if (record.command.ticketId === null && record.command.createdBy !== userID)
        throw new CommandError("forbidden", "You can only stop your own Project chat turn.");

      const active = activeTurns.get(turnID);
      if (active) {
        active.abort.abort(new ProjectTurnStoppedError());
        await waitForTurn(active.done, AbortSignal.timeout(5_000));
      } else if (record.state === "pending") {
        const claimed = await turns.claimPending(turnID);
        if (claimed?.ownerToken && (await turns.beginDispatch(claimed.id, claimed.ownerToken))) {
          await turns.settle(
            claimed.id,
            claimed.ownerToken,
            "stopped",
            "Stopped by user. Your input is saved.",
          );
        }
      }
      return view(await readConversation(database, root.id, resolvedContextID), userID);
    },
  };
}
