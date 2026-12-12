export const agentTurnStates = [
  "pending",
  "dispatching",
  "running",
  "completed",
  "failed",
  "stopped",
  "uncertain",
] as const;
export type AgentTurnState = (typeof agentTurnStates)[number];

export const changeAgentStates = [
  "starting",
  "working",
  "waiting",
  "stopped",
  "failed",
  "committed",
] as const;
export type ChangeAgentState = (typeof changeAgentStates)[number];

export const changeStates = [
  "branch-pending",
  "starting",
  "active",
  "cancelling",
  "cancelled",
  "failed",
  "delivering",
  "delivered",
] as const;
export type ChangeState = (typeof changeStates)[number];

export const conversationActors = ["user", "project-agent", "change-agent", "system"] as const;
export type ConversationActor = (typeof conversationActors)[number];

export const conversationEntryKinds = [
  "user-message",
  "agent-message",
  "question",
  "answer",
  "requirement",
] as const;
export type ConversationEntryKind = (typeof conversationEntryKinds)[number];

export const conversationModes = ["plan", "build"] as const;
export type ConversationMode = (typeof conversationModes)[number];

export const conversationSpaces = ["project", "system", "agents"] as const;
export type ConversationSpace = (typeof conversationSpaces)[number];

export const workspaceKinds = ["personal", "ticket"] as const;
export type WorkspaceKind = (typeof workspaceKinds)[number];

export const isolatedRuntimeKinds = ["staging", "verification", "publication"] as const;
export type IsolatedRuntimeKind = (typeof isolatedRuntimeKinds)[number];

export const knowledgePageStates = ["active", "archived"] as const;
export type KnowledgePageState = (typeof knowledgePageStates)[number];

export const knowledgeRevisionKinds = ["generated", "human", "proposed"] as const;
export type KnowledgeRevisionKind = (typeof knowledgeRevisionKinds)[number];

export const runtimeAttemptStates = [
  "provisioning",
  "create-intended",
  "starting",
  "ready",
  "stop-intended",
  "stopping",
  "stopped",
  "cleanup-failed",
  "failed",
  "pausing",
  "paused",
  "resuming",
] as const;
export type RuntimeAttemptState = (typeof runtimeAttemptStates)[number];

export const ticketStates = [
  "inbox",
  "backlog",
  "ready",
  "in-progress",
  "cancelled",
  "done",
] as const;
export type TicketState = (typeof ticketStates)[number];

export const verificationStates = [
  "pending",
  "runner-starting",
  "running",
  "succeeded",
  "failed",
  "cancelled",
] as const;
export type VerificationState = (typeof verificationStates)[number];
