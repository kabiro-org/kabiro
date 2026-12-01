import { z } from "zod";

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

export const developerIDEViewSchema = z.object({
  serviceID: z.string(),
  epoch: z.number().int().positive(),
  state: z.enum(["create-intended", "preparing", "ready", "failed", "stop-intended", "stopped"]),
  failure: z.string().nullable(),
});

export interface PersonalCodingTool {
  readonly name: string;
  readonly status: string;
  readonly filePath?: string | undefined;
}

export interface PersonalCodingMessage {
  readonly id: string;
  readonly role: "user" | "assistant";
  readonly text: string;
  readonly tools: readonly PersonalCodingTool[];
  readonly createdAt: number;
}

export interface PersonalCodingView {
  readonly workspaceID: string;
  readonly state: "idle" | "working" | "failed" | "unavailable";
  readonly sessionID: string | null;
  readonly modelId: string | null;
  readonly lastError: string | null;
  readonly messages: readonly PersonalCodingMessage[];
}
