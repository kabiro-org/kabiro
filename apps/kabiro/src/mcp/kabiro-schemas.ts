import { createHash } from "node:crypto";
import { z } from "zod";
import type { createDatabase, DatabaseTransaction, drizzleTransaction } from "#db/client";
import type { AgentTurnRecord } from "../agent/turn-record";
import type { projectReadInput, projectSearchInput } from "../project-agent/api";

const actionKey = z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/);

export const kabiroCreateTicketInput = z.strictObject({
  key: actionKey,
  title: z.string().trim().min(1).max(200),
  description: z.string().max(10_000).default(""),
  stage: z.enum(["ideas", "requirements"]).default("requirements"),
});

export const kabiroCreateEpicInput = z.strictObject({
  key: actionKey,
  title: z.string().trim().min(1).max(200),
  description: z.string().max(10_000).default(""),
  parentId: z.uuid().nullable().optional(),
});

export const kabiroAssignEpicInput = z.strictObject({
  key: actionKey,
  ticketId: z.uuid(),
  epicId: z.uuid().nullable(),
});

export const kabiroUpdateTicketInput = z
  .strictObject({
    key: actionKey,
    ticketId: z.uuid(),
    title: z.string().trim().min(1).max(200).optional(),
    description: z.string().max(10_000).optional(),
    stage: z.enum(["ideas", "requirements"]).optional(),
  })
  .refine(
    (value) =>
      value.title !== undefined || value.description !== undefined || value.stage !== undefined,
    { message: "Provide at least one field to update (title, description, or stage)." },
  );

export const kabiroOpenViewInput = z.strictObject({
  key: actionKey,
  target: z.enum(["board", "ticket", "epic", "wiki", "ide", "preview", "settings"]),
  id: z.uuid().optional(),
  split: z.boolean().optional(),
});

export const kabiroWorkerStatusInput = z.strictObject({
  ticketId: z.uuid(),
});

export const kabiroRouteToWorkerInput = z.strictObject({
  key: actionKey,
  ticketId: z.uuid(),
  instruction: z.string().trim().min(1).max(4_000),
});

export const kabiroStopWorkerInput = z.strictObject({
  key: actionKey,
  ticketId: z.uuid(),
  reason: z.string().trim().max(300).optional(),
});

export type ActionCitation = {
  source: "ticket" | "epic";
  id: string;
  label: string;
  reference: number;
};

export type DrizzleDB =
  | ReturnType<typeof createDatabase>["db"]
  | ReturnType<typeof drizzleTransaction>;
export type SqlTransaction = DatabaseTransaction;

export type KabiroMCPInput = {
  database: ReturnType<typeof createDatabase>;
  turn: AgentTurnRecord;
  ownerToken: string;
  signal: AbortSignal;
  authorize(): Promise<void>;
  canDevelop?: () => Promise<boolean>;
  requireDevelopment?: () => Promise<void>;
  coordinator?: {
    promptWorker(
      changeID: string,
      text: string,
      userID: string,
      commandID: string,
    ): Promise<unknown>;
    stopWorker(changeID: string): Promise<unknown>;
  };
  search(args: z.infer<typeof projectSearchInput>): Promise<unknown>;
  read(args: z.infer<typeof projectReadInput>): Promise<unknown>;
  created?(id: string): void;
  observedTicket?(id: string): void;
};

export const idempotentWriteAnnotations = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const;

export function deterministicUUID(seed: string) {
  const hash = createHash("sha256").update(seed).digest("hex");
  return `${hash.slice(0, 8)}-${hash.slice(8, 12)}-5${hash.slice(13, 16)}-a${hash.slice(17, 20)}-${hash.slice(20, 32)}`;
}

export function escapeMarkdown(text: string) {
  return text.replace(/[\\`*_{}[\]<>]/g, "\\$&");
}

export function inputDigest(value: unknown) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

export function canCreateKabiroTicket(turn: AgentTurnRecord) {
  return (
    turn.authority.mode === "plan" &&
    turn.command.kind === "project-message" &&
    turn.command.ticketId === null &&
    !turn.command.intent
  );
}

export function jsonToolResult(value: unknown) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(value) }],
  };
}
