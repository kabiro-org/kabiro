import type { AgentMessage, AgentTodoItem } from "../../agents/agent/contracts";

export type PersonalCodingSessionSummary = {
  id: string;
  title: string;
  state: "idle" | "working" | "failed" | "unavailable";
  updatedAt: string;
};

export type PersonalCodingDirtyFile = {
  path: string;
  status: string;
  additions?: number;
  deletions?: number;
};

type PersonalCodingFormOption = {
  value: string;
  label: string;
  description?: string;
};

export type PersonalCodingFormField = {
  key: string;
  type: "string" | "multiselect" | "boolean" | "number" | "integer";
  title?: string;
  description?: string;
  required?: boolean;
  options?: PersonalCodingFormOption[];
  default?: string | string[] | boolean | number;
  placeholder?: string;
  custom?: boolean;
};

export type PersonalCodingPendingForm = {
  id: string;
  sessionId: string;
  title: string;
  fields: PersonalCodingFormField[];
};

export type PersonalCodingView = {
  workspaceID: string;
  sessionId: string | null;
  sessionTitle: string;
  modelId: string | null;
  availableModels: readonly string[];
  sessions: PersonalCodingSessionSummary[];
  hasMoreSessions?: boolean | undefined;
  olderSessionsCursor?: { updatedAt: string; id: string } | undefined;
  available: boolean;
  workspaceState: "ready" | "waking" | "stopped" | "failed";
  state: "idle" | "working" | "failed" | "unavailable";
  lastError: string | null;
  messages: AgentMessage[];
  todos?: AgentTodoItem[] | undefined;
  incremental?: boolean | undefined;
  hasMoreMessages?: boolean | undefined;
  olderCursor?: string | undefined;
  afterMessageId?: string | undefined;
  pendingForm: PersonalCodingPendingForm | null;
  dirtyFiles: PersonalCodingDirtyFile[];
  branch: string | null;
  canUndoLast: boolean;
  codingReasoning?: "low" | "medium" | "high" | null;
  contextTokens?: number | null;
};
