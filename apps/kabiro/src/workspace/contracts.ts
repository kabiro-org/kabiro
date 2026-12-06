import { z } from "zod";
import type { StudioFocus } from "#domain/conversation/conversation";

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

export type PersonalCodingView = {
  workspaceID: string;
  space: PersonalCodingSpace;
  sessionId: string | null;
  sessionTitle: string;
  sessions: PersonalCodingSessionSummary[];
  available: boolean;
  workspaceState: "ready" | "waking" | "stopped";
  state: "idle" | "working" | "failed" | "unavailable";
  lastError: string | null;
  messages: PersonalCodingMessage[];
  dirtyFiles: PersonalCodingDirtyFile[];
  branch: string | null;
  canUndoLast: boolean;
};

export const sourceWorkspaceViewSchema = z.object({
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

export interface PersonalCodingTool {
  readonly name: string;
  readonly status: string;
  readonly title?: string | undefined;
  readonly filePath?: string | undefined;
}
