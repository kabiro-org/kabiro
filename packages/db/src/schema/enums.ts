export type AgentTurnState =
  | "pending"
  | "dispatching"
  | "running"
  | "completed"
  | "failed"
  | "stopped"
  | "uncertain";

export type ChangeAgentState =
  | "starting"
  | "working"
  | "waiting"
  | "stopped"
  | "failed"
  | "committed";

export type ChangeState =
  | "starting"
  | "active"
  | "cancelling"
  | "cancelled"
  | "failed"
  | "delivering"
  | "delivered";

export type ConversationActor = "user" | "project-agent" | "change-agent" | "system";

export type ConversationEntryKind =
  | "user-message"
  | "agent-message"
  | "question"
  | "answer"
  | "requirement";

export type ConversationMode = "plan" | "build";

export type ConversationSpace = "project" | "system" | "agents";

export type WorkspaceKind = "personal" | "ticket";

export type IsolatedRuntimeKind = "staging" | "verification" | "publication";

export type KnowledgePageState = "active" | "archived";

export type KnowledgeRevisionKind = "generated" | "human";

export type RuntimeAttemptState =
  | "provisioning"
  | "create-intended"
  | "starting"
  | "ready"
  | "stopping"
  | "stopped"
  | "failed"
  | "pausing"
  | "paused"
  | "resuming";

export type TicketState = "inbox" | "backlog" | "ready" | "in-progress" | "cancelled" | "done";

export type VerificationState =
  | "pending"
  | "runner-starting"
  | "running"
  | "succeeded"
  | "failed"
  | "cancelled";
