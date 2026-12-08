import type { createDatabase } from "#db/client";
import type { AgentTurnCommand } from "#domain/conversation/agent-turn";
import type { ProjectAgentProgress } from "#domain/conversation/turn-observation";
import type { createAccessController } from "../../platform/access/api";
import type { createAgentTurnStore, createUsageObservations } from "../agent/api";
import type { BroadcastPhraser, ConversationEntry } from "../conversations/api";
import type { createKnowledgeController } from "../../planning/knowledge/api";
import type { createMCPConnections } from "../../integrations/mcp/api";
import type { createModelConnections, createModelSettingsController } from "../models/api";
import type { createSkillController } from "../skills/api";
import type { ProjectStreamRuntime } from "./stream-runtime";

export type ProjectAgentDatabase = ReturnType<typeof createDatabase>;

export type ProjectResponseObserver = {
  admitted(turnId: string): void;
  progress?(turnId: string, progress: ProjectAgentProgress): void;
  answerText(turnId: string, text: string): void;
};

export type WorkerCoordinator = {
  promptWorker(changeID: string, text: string, userID: string, commandID: string): Promise<unknown>;
  stopWorker(changeID: string): Promise<unknown>;
};

export type ProjectKnowledgeTools = Pick<
  ReturnType<typeof createKnowledgeController>,
  "codePaths" | "code"
>;

export type RetainedMessagesReader = (
  conversationID: string,
  contextID?: string,
) => Promise<{ messages: unknown[]; messagesAvailable: boolean } | undefined>;

export type ProjectTurnRequest =
  | Omit<Extract<AgentTurnCommand, { kind: "project-message" }>, "conversationId">
  | Omit<Extract<AgentTurnCommand, { kind: "project-answer" }>, "conversationId">;

export type ProjectTurnAdmissionDeps = {
  database: ProjectAgentDatabase;
  turns: ReturnType<typeof createAgentTurnStore>;
  modelSettings: ReturnType<typeof createModelSettingsController>;
  modelConnections: ReturnType<typeof createModelConnections>;
  skills: ReturnType<typeof createSkillController>;
};

export type ProjectTurnExecutionDeps = {
  database: ProjectAgentDatabase;
  access: ReturnType<typeof createAccessController>;
  turns: ReturnType<typeof createAgentTurnStore>;
  modelConnections: ReturnType<typeof createModelConnections>;
  skills: ReturnType<typeof createSkillController>;
  usage: ReturnType<typeof createUsageObservations>;
  progress: Map<string, ProjectAgentProgress>;
  responses: Set<AbortController>;
  getStreamRuntime: () => Promise<ProjectStreamRuntime>;
  setDeveloperRestricted?: (turnID: string, check: () => boolean) => void;
  isClosed: () => boolean;
  onDispatchStarted: (turnID: string) => void;
  knowledge?: ProjectKnowledgeTools;
  mcp?: ReturnType<typeof createMCPConnections>;
  coordinator?: WorkerCoordinator;
  broadcastPhraser?: BroadcastPhraser;
};

export function filterVisibleEntries(history: ConversationEntry[], developer: boolean) {
  if (developer) return history;
  return history.filter(
    (entry) =>
      entry.payload["visibility"] !== "developer" &&
      !entry.citations.some((citation) => citation.source === "code"),
  );
}
