import { kabiroSchema } from "./namespaces";

export const agentTurnState = kabiroSchema.enum("agent_turn_state", [
  "pending",
  "dispatching",
  "running",
  "completed",
  "failed",
  "stopped",
  "uncertain",
]);

export const changeAgentState = kabiroSchema.enum("change_agent_state", [
  "starting",
  "working",
  "waiting",
  "stopped",
  "failed",
  "committed",
]);

export const changeCommitSource = kabiroSchema.enum("change_commit_source", [
  "agent",
  "integration",
  "workspace",
]);

export const changeCommitState = kabiroSchema.enum("change_commit_state", [
  "commit-intended",
  "committed",
  "push-intended",
  "succeeded",
  "failed",
]);

export const changeState = kabiroSchema.enum("change_state", [
  "branch-pending",
  "starting",
  "active",
  "cancelling",
  "cancelled",
  "failed",
  "delivering",
  "delivered",
]);

export const conversationActor = kabiroSchema.enum("conversation_actor", [
  "user",
  "project-agent",
  "change-agent",
  "system",
]);

export const conversationEntryKind = kabiroSchema.enum("conversation_entry_kind", [
  "user-message",
  "agent-message",
  "question",
  "answer",
  "requirement",
]);

export const conversationMode = kabiroSchema.enum("conversation_mode", ["plan", "build"]);

export const conversationSpace = kabiroSchema.enum("conversation_space", [
  "project",
  "system",
  "agents",
]);

export const workspaceKind = kabiroSchema.enum("development_workspace_kind", [
  "personal",
  "ticket",
]);

export const isolatedRuntimeKind = kabiroSchema.enum("isolated_runtime_kind", [
  "staging",
  "verification",
  "publication",
]);

export const knowledgePageState = kabiroSchema.enum("knowledge_page_state", ["active", "archived"]);

export const knowledgeRevisionKind = kabiroSchema.enum("knowledge_revision_kind", [
  "generated",
  "human",
  "proposed",
]);

export const runtimeAttemptState = kabiroSchema.enum("runtime_attempt_state", [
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
]);

export const ticketState = kabiroSchema.enum("ticket_state", [
  "inbox",
  "backlog",
  "ready",
  "in-progress",
  "cancelled",
  "done",
]);

export const verificationState = kabiroSchema.enum("verification_state", [
  "pending",
  "runner-starting",
  "running",
  "succeeded",
  "failed",
  "cancelled",
]);
