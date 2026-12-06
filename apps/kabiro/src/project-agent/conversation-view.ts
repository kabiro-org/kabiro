import type { NonTicketConversationSpace } from "#domain/conversation/conversation";
import type { ProjectAgentProgress } from "#domain/conversation/turn-observation";
import type { createAccessController } from "../access/api";
import { type createUsageObservations, readTurnObservation } from "../agent/turns-api";
import {
  type ConversationRow,
  contextCommandIn,
  contextsIn,
  contextTranscriptIn,
  ensureConversationIn,
  insertContextIn,
  lockConversation,
  readConversationEntries,
} from "../conversations/api";
import {
  filterVisibleEntries,
  type ProjectAgentDatabase,
  type RetainedMessagesReader,
} from "./turn-types";

export async function buildConversationView(
  deps: {
    database: ProjectAgentDatabase;
    access: ReturnType<typeof createAccessController>;
    usage: ReturnType<typeof createUsageObservations>;
    progress: Map<string, ProjectAgentProgress>;
    retainedMessages?: RetainedMessagesReader;
  },
  current: ConversationRow | undefined,
  userID: string,
) {
  if (!current) return null;
  const { database, access, usage, progress, retainedMessages } = deps;
  let developer = await access.canDevelop(userID, current.projectId);
  const [history, turn] = await Promise.all([
    readConversationEntries(database, current.id, current.contextId),
    readTurnObservation(database, {
      conversationID: current.id,
      ...(current.contextId ? { contextID: current.contextId } : {}),
    }),
  ]);
  let codingHistory: unknown = null;
  if (
    developer &&
    current.mode === "build" &&
    (current.contextId ?? null) !== (current.activeCodingContextId ?? null)
  ) {
    const archive = await contextTranscriptIn(database.client, current.id, current.contextId);
    codingHistory = archive?.transcript ?? null;
    if (archive && archive.transcript["messagesAvailable"] !== true && retainedMessages) {
      const observed = await retainedMessages(current.id, current.contextId);
      if (observed) codingHistory = { ...archive.transcript, ...observed };
    }
  }
  await access.requireProject(userID, current.projectId);
  developer = await access.canDevelop(userID, current.projectId);
  if (!developer) codingHistory = null;
  return {
    ...current,
    contextId: current.contextId ?? null,
    activeCodingContextId: current.activeCodingContextId ?? null,
    contexts: await database.client.begin((tx) => contextsIn(tx, current.id)),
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

export async function createResearchContext(
  database: ProjectAgentDatabase,
  projectID: string,
  ticketID: string | undefined,
  userID: string,
  commandID: string,
  space?: NonTicketConversationSpace,
) {
  return database.client.begin(async (tx) => {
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
}
