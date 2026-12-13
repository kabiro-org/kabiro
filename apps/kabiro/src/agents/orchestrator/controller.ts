import { and, asc, inArray, isNull } from "drizzle-orm";
import { kabiroSigningSecret } from "#auth/signing-secret";
import type { DatabaseTransaction } from "#db/client";
import { agentTurn } from "#db/schema";
import type {
  InterviewAnswer,
  NonTicketConversationSpace,
  PlanningIntent,
  ProjectAgentProgress,
  ResponseLocale,
  StudioFocus,
} from "#domain/conversation";
import type { createMCPConnections } from "../../integrations/mcp/api";
import { createAccessController } from "../../platform/access/api";
import { reportFailure } from "../../platform/server/failure-log";
import { createUsageJournal } from "../../platform/usage/api";
import { CommandError } from "../../shared/command-error";
import { createAgentTurnStore, createUsageObservations, readTurnObservation } from "../agent/api";
import type { AgentTurnRecord } from "../agent/turn-record";
import {
  type BroadcastPhraser,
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
  createModelConnections,
  createModelSettingsController,
  createOpenBaoModelSecrets,
} from "../models/api";
import { createSkillController } from "../skills/api";
import { createEpicConfirmation } from "./epic-confirmation";
import { searchResearch } from "./research-service";
import type { ProjectStreamRuntime } from "./stream-runtime";
import {
  admitProjectTurn,
  filterVisibleEntries,
  hasCurrentTechnicalDesign,
  type ProjectAgentDatabase,
  type ProjectKnowledgeTools,
  type ProjectResponseObserver,
  type RetainedMessagesReader,
  type WorkerCoordinator,
} from "./turn-admission";
import { executeProjectTurn } from "./turn-execution";
import { ProjectTurnStoppedError } from "./turn-publication";

export { projectAgentStructuredOutput } from "./adapter";
export type { ProjectResponseObserver } from "./turn-admission";

export const searchProjectKnowledge = (
  database: ProjectAgentDatabase,
  projectID: string,
  query: string,
  userID: string,
  access?: Pick<ReturnType<typeof createAccessController>, "requireProject">,
) => searchResearch(database, projectID, userID, query, "knowledge", access);

export const searchProjectTickets = (
  database: ProjectAgentDatabase,
  projectID: string,
  query: string,
  userID: string,
  access?: Pick<ReturnType<typeof createAccessController>, "requireProject">,
) => searchResearch(database, projectID, userID, query, "ticket", access);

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
  const recoveryDeadlines = new Map<string, number>();
  let recoveryTimer: ReturnType<typeof setTimeout> | undefined;
  let recoverySweep: Promise<void> | undefined;

  async function pollRecoverableTurnOnce(id: string): Promise<number | null> {
    const record = await turns.get(id);
    if (!record || record.authority.mode === "build" || "changeId" in record.command) return null;
    if (record.state === "pending") {
      // Dispatch is tracked independently. Awaiting a provider here would
      // stop this very watcher from observing its lost lease.
      void respond(record).catch(reportFailure("Project agent dispatch"));
    } else if (record.state === "dispatching" || record.state === "running") {
      if (await turns.quarantineExpiredProject(id)) {
        await createUsageJournal(database).abandon(`turn:${id}`);
        return null;
      }
    } else {
      return null;
    }
    const expiry = record.ownerExpiresAt ? new Date(record.ownerExpiresAt).getTime() : Date.now();
    return Math.max(25, Math.min(30_000, expiry - Date.now() + 25));
  }

  const clearRecoveryTimer = () => {
    clearTimeout(recoveryTimer);
    recoveryTimer = undefined;
  };

  function scheduleRecovery() {
    clearRecoveryTimer();
    if (closed || recoverySweep || !recoveryDeadlines.size) return;
    const delay = Math.max(0, Math.min(...recoveryDeadlines.values()) - Date.now());
    if (delay === 0) {
      recoverySweep = track(runRecoverySweep().catch(reportFailure("Project agent turn recovery")));
      return;
    }
    recoveryTimer = setTimeout(() => {
      recoveryTimer = undefined;
      scheduleRecovery();
    }, delay);
    recoveryTimer.unref();
  }

  // Single shared scheduler across all open turns: rechecks each turn at its
  // lease boundary until terminal without per-turn watcher loops.
  async function runRecoverySweep() {
    try {
      while (!closed) {
        const now = Date.now();
        const due = [...recoveryDeadlines].filter(([, at]) => at <= now).map(([id]) => id);
        if (!due.length) break;
        await Promise.all(
          due.map(async (id) => {
            const delayMs = await pollRecoverableTurnOnce(id).catch(() => 30_000);
            if (delayMs === null) recoveryDeadlines.delete(id);
            else recoveryDeadlines.set(id, Date.now() + delayMs);
          }),
        );
      }
    } finally {
      recoverySweep = undefined;
      scheduleRecovery();
    }
  }

  const observeTurnRecovery = (id: string) => {
    if (closed || recoveryDeadlines.has(id)) return;
    recoveryDeadlines.set(id, Date.now());
    scheduleRecovery();
  };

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
    onDispatchStarted: observeTurnRecovery,
    ...(knowledge ? { knowledge } : {}),
    ...(mcp ? { mcp } : {}),
    ...(coordinator ? { coordinator } : {}),
    ...(deps?.broadcastPhraser ? { broadcastPhraser: deps.broadcastPhraser } : {}),
  };

  async function readArchivedCodingHistory(current: ConversationRow, developer: boolean) {
    if (
      !developer ||
      current.mode !== "build" ||
      (current.contextId ?? null) === (current.activeCodingContextId ?? null)
    )
      return null;
    const archive = await contextTranscriptIn(database.client, current.id, current.contextId);
    if (!archive) return null;
    if (archive.transcript["messagesAvailable"] === true || !retainedMessages)
      return archive.transcript;
    const observed = await retainedMessages(current.id, current.contextId);
    return observed ? { ...archive.transcript, ...observed } : archive.transcript;
  }

  async function view(current: ConversationRow | undefined, userID: string) {
    if (!current) return null;
    const developer = await access.canDevelop(userID, current.projectId);
    const [history, turn, contexts, codingHistory] = await Promise.all([
      readConversationEntries(database, current.id, current.contextId),
      readTurnObservation(database, {
        conversationID: current.id,
        ...(current.contextId ? { contextID: current.contextId } : {}),
      }),
      database.client.begin((tx) => contextsIn(tx, current.id)),
      readArchivedCodingHistory(current, developer),
    ]);
    return {
      ...current,
      contextId: current.contextId ?? null,
      activeCodingContextId: current.activeCodingContextId ?? null,
      contexts,
      codingHistory,
      isActiveCoding:
        current.mode === "build" &&
        (current.contextId ?? null) === (current.activeCodingContextId ?? null),
      entries: filterVisibleEntries(history, developer),
      turn: turn
        ? {
            ...turn,
            usage: usage.get(turn.id),
            ...(progress.has(turn.id) ? { progress: progress.get(turn.id) } : {}),
          }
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
    const work = track(
      executeProjectTurn(executionDeps, record, observer, abort).finally(() => {
        if (activeTurns.get(record.id) === entry) activeTurns.delete(record.id);
      }),
    );
    entry.done = work;
    activeTurns.set(record.id, entry);
    return work;
  }

  async function resolveContextID(rootID: string, contextID: string | undefined) {
    if (contextID === "original") return undefined;
    if (contextID !== undefined) return contextID;
    return (await readConversation(database, rootID))?.activeCodingContextId ?? undefined;
  }

  async function resolveConversationTurn(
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
    const resolvedContextID = await resolveContextID(root.id, contextID);
    const record = await turns.get(turnID);
    if (
      !record ||
      record.authority.mode === "build" ||
      record.command.projectId !== projectID ||
      record.command.conversationId !== root.id ||
      (record.command.contextId ?? undefined) !== resolvedContextID
    )
      throw new CommandError("not-found", "Conversation turn not found");
    return { root, resolvedContextID, record };
  }

  async function resolveMessageSourceCommit(
    projectID: string,
    ticketID: string | undefined,
    userID: string,
    commandID: string,
    intent: PlanningIntent | undefined,
    contextID: string | undefined,
  ): Promise<string | undefined> {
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
    return (await hasCurrentTechnicalDesign(database, ticketID))
      ? (await knowledge.codePaths(projectID, "", userID)).commitSha
      : undefined;
  }

  async function observeActiveTurn(
    active: { done: Promise<void>; isDeveloperRestricted: () => boolean },
    turnID: string,
    projectID: string,
    userID: string,
    observer: ProjectResponseObserver,
    signal: AbortSignal,
  ): Promise<boolean> {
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
      clearRecoveryTimer();
      recoveryDeadlines.clear();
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
    admitTechnicalIn: (
      tx: DatabaseTransaction,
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
      await access.requireProject(userID, projectID);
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
      const id = await database.client.begin(async (tx) => {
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
      locale?: ResponseLocale,
    ) {
      const sourceCommit = await resolveMessageSourceCommit(
        projectID,
        ticketID,
        userID,
        commandID,
        intent,
        contextID,
      );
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
        ...(locale ? { locale } : {}),
      });
      observer?.admitted(turn.id);
      await respond(turn, observer);
      if (!turn.command.conversationId) throw new Error("Project conversation required");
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
      locale?: ResponseLocale,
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
        ...(locale ? { locale } : {}),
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
      const { root, resolvedContextID } = await resolveConversationTurn(
        projectID,
        turnID,
        ticketID,
        contextID,
        userID,
        space,
      );
      const active = activeTurns.get(turnID);
      if (
        active &&
        !(await observeActiveTurn(active, turnID, projectID, userID, observer, signal))
      ) {
        return null;
      }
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
      const { root, resolvedContextID, record } = await resolveConversationTurn(
        projectID,
        turnID,
        ticketID,
        contextID,
        userID,
        space,
      );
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
