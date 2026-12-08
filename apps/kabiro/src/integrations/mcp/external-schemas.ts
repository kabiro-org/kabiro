import { desc, eq, sql as query } from "drizzle-orm";
import { z } from "zod";
import { type createDatabase, drizzleTransaction } from "#db/client";
import { runtimeAttempt } from "#db/schema";
import type { createIdentityConfiguration } from "../../platform/access/api";
import { projectAuthorityIn, projectDevelopmentAuthorityIn } from "../../platform/access/authority";
import type { createRuntimeAccess } from "../../platform/access/runtime";
import { workspaceAuthorityIn } from "../../platform/access/workspace";
import { CommandError } from "../../shared/command-error";
import type { createProjectService } from "../../planning/projects/service";
import type { createRuntimeController, RuntimeHub } from "../../coding/runtime/api";
import type {
  createWorkspaceCollaboration,
  createWorkspaceCommands,
  createWorkspaceContainerFiles,
  createWorkspaceSharing,
  createWorkspaceSourceController,
  createWorkspaceSubmission,
} from "../../coding/workspace/api";
import type { createChangeWriterController } from "../../coding/writer/api";

export type ExternalMCPServices = {
  database: ReturnType<typeof createDatabase>;
  kabiroAuth: ReturnType<typeof createIdentityConfiguration>;
  kabiroOrigin: string;
  workspaceSources: ReturnType<typeof createWorkspaceSourceController>;
  workspaceSharing: ReturnType<typeof createWorkspaceSharing>;
  workspaceCommands: ReturnType<typeof createWorkspaceCommands>;
  workspaceFiles: ReturnType<typeof createWorkspaceContainerFiles>;
  workspaceCollaboration: ReturnType<typeof createWorkspaceCollaboration>;
  workspaceSubmission: ReturnType<typeof createWorkspaceSubmission>;
  writers: Pick<ReturnType<typeof createChangeWriterController>, "view" | "takeOver"> &
    Partial<Pick<ReturnType<typeof createChangeWriterController>, "release">>;
  runtimeController: ReturnType<typeof createRuntimeController>;
  runtimeAccess: ReturnType<typeof createRuntimeAccess>;
  runtimeHub: RuntimeHub;
  projects: ReturnType<typeof createProjectService>;
};

export type ExternalMCPActor = Awaited<ReturnType<ExternalMCPServices["kabiroAuth"]["mcpSession"]>>;

export type RegisterExternalTool = <T extends z.ZodObject>(
  name: string,
  description: string,
  schema: T,
  write: boolean,
  execute: (value: z.output<T>) => Promise<unknown>,
) => void;

export type ExternalToolContext = {
  services: ExternalMCPServices;
  actor: ExternalMCPActor;
  request: Request;
  tool: RegisterExternalTool;
};

export const workspaceInput = z.strictObject({ workspaceID: z.uuid() });
export const lifecycleInput = workspaceInput.extend({ requestID: z.uuid() });
export const ticketEditingEpochInput = workspaceInput.extend({
  requestID: z.uuid(),
  epoch: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
});

export const startWorkspaceInput = z
  .strictObject({
    workspaceID: z.uuid().optional(),
    projectID: z.uuid().optional(),
    requestID: z.uuid(),
  })
  .refine(
    (value) => [value.workspaceID, value.projectID].filter(Boolean).length === 1,
    "Choose exactly one Workspace or Project",
  );

export const openWorkspaceInput = z
  .strictObject({
    workspaceID: z.uuid().optional(),
    projectID: z.uuid().optional(),
    changeID: z.uuid().optional(),
  })
  .refine(
    (value) => [value.workspaceID, value.projectID, value.changeID].filter(Boolean).length === 1,
    "Choose exactly one Workspace, Project or Ticket Change",
  );

export const fileInput = workspaceInput.extend({
  path: z.string().max(4096),
  location: z.enum(["checkout", "container"]).default("checkout"),
});

export type OpenWorkspaceTarget =
  | { target: "workspace"; workspaceID: string }
  | { target: "change"; changeID: string }
  | { target: "project"; projectID: string };

export function resolveOpenWorkspaceTarget(
  input: z.output<typeof openWorkspaceInput>,
): OpenWorkspaceTarget {
  if (input.workspaceID) return { target: "workspace", workspaceID: input.workspaceID };
  if (input.changeID) return { target: "change", changeID: input.changeID };
  if (input.projectID) return { target: "project", projectID: input.projectID };
  throw new CommandError("invalid", "Choose exactly one Workspace, Project or Ticket Change");
}

export type StartWorkspaceTarget =
  | { target: "workspace"; workspaceID: string; requestID: string }
  | { target: "project"; projectID: string; requestID: string };

export function resolveStartWorkspaceTarget(
  input: z.output<typeof startWorkspaceInput>,
): StartWorkspaceTarget {
  if (input.workspaceID)
    return { target: "workspace", workspaceID: input.workspaceID, requestID: input.requestID };
  if (input.projectID)
    return { target: "project", projectID: input.projectID, requestID: input.requestID };
  throw new CommandError("invalid", "Choose exactly one Workspace or Project");
}

export function iso(value: Date | string | null | undefined): string | null {
  if (!value) return null;
  return value instanceof Date ? value.toISOString() : value;
}

export function paginateRows<T>(rows: T[], offset: number, limit: number) {
  return {
    items: rows.slice(0, limit),
    nextOffset: rows.length > limit ? offset + limit : null,
  };
}

export function requireProjectAuthority(ctx: ExternalToolContext, projectID: string) {
  return ctx.services.database.client.begin((sql) =>
    projectAuthorityIn(sql, ctx.actor.userID, projectID),
  );
}

export function requireProjectDevelopmentAuthority(ctx: ExternalToolContext, projectID: string) {
  return ctx.services.database.client.begin((sql) =>
    projectDevelopmentAuthorityIn(sql, ctx.actor.userID, projectID),
  );
}

export function requireWorkspaceAuthority(
  ctx: ExternalToolContext,
  workspaceID: string,
  write?: boolean,
) {
  return ctx.services.database.client.begin((sql) =>
    workspaceAuthorityIn(sql, workspaceID, ctx.actor.userID, write),
  );
}

export async function requireTicketWorkspaceChange(ctx: ExternalToolContext, workspaceID: string) {
  const access = await requireWorkspaceAuthority(ctx, workspaceID, true);
  if (!access.changeID)
    throw new CommandError("invalid", "Personal Workspaces do not have a Ticket writer handoff");
  return access.changeID;
}

export async function latestRuntimeAttempt(
  database: ReturnType<typeof createDatabase>,
  workspaceID: string,
) {
  const [attempt] = await drizzleTransaction(database.client)
    .select({
      id: runtimeAttempt.id,
      bindingIntent: query<unknown>`NULLIF(${runtimeAttempt.meta}->'bindingIntent', 'null'::jsonb)`,
    })
    .from(runtimeAttempt)
    .where(eq(runtimeAttempt.workspaceId, workspaceID))
    .orderBy(desc(runtimeAttempt.generation))
    .limit(1);
  return attempt;
}
