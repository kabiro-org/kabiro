export type PersonalCodingTool = {
  name: string;
  status: string;
  title?: string;
  filePath?: string;
  output?: string;
  diff?: string;
  error?: string;
};

export type PersonalCodingMessage = {
  id: string;
  role: "user" | "assistant";
  text: string;
  reasoning?: string;
  tools: PersonalCodingTool[];
  createdAt?: number;
};

export type PersonalCodingSessionSummary = {
  id: string;
  title: string;
  state: "idle" | "working" | "failed";
  updatedAt: string;
};

export type PersonalCodingDirtyFile = {
  path: string;
  status: string;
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
  sessions: PersonalCodingSessionSummary[];
  available: boolean;
  workspaceState: "ready" | "waking" | "stopped" | "failed";
  state: "idle" | "working" | "failed" | "unavailable";
  lastError: string | null;
  messages: PersonalCodingMessage[];
  pendingForm: PersonalCodingPendingForm | null;
  dirtyFiles: PersonalCodingDirtyFile[];
  branch: string | null;
  canUndoLast: boolean;
  codingReasoning?: "low" | "medium" | "high" | null;
  contextTokens?: number | null;
};
