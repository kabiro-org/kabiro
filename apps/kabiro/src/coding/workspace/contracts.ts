import { z } from "zod";
import type { StudioFocus } from "#domain/conversation";

export type PersonalCodingSpace = "ide" | "system" | "agents";

export type PersonalCodingMessage = {
  id: string;
  role: "user" | "assistant";
  text: string;
  studioFocus?: StudioFocus | undefined;
  tools: Array<{ name: string; status: string; title?: string; filePath?: string }>;
  createdAt?: number;
};

export type PersonalCodingSessionSummary = {
  id: string;
  space: PersonalCodingSpace;
  title: string;
  state: "idle" | "working" | "failed";
  updatedAt: string;
};

export type PersonalCodingDirtyFile = {
  path: string;
  status: string;
};

export type PersonalCodingFormOption = {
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
  space: PersonalCodingSpace;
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
};

const sourceWorkspaceViewSchema = z.object({
  workspaceID: z.uuid(),
  serviceID: z.string(),
  epoch: z.number().int().positive(),
  state: z.enum([
    "create-intended",
    "preparing",
    "ready",
    "paused",
    "failed",
    "stop-intended",
    "stopped",
  ]),
  failure: z.string().nullable(),
});
export type WorkspaceSourceView = z.infer<typeof sourceWorkspaceViewSchema>;
