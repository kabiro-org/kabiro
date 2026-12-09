import { desc, eq, sql as query } from "drizzle-orm";
import { z } from "zod";
import { type createDatabase, drizzleTransaction } from "#db/client";
import { runtimeAttempt } from "#db/schema";
import { workspaceCommandInput, workspaceCommandRead } from "#domain/workspace";
import type { createRuntimeController, RuntimeHub } from "../../coding/runtime/api";
import {
  type createWorkspaceCollaboration,
  type createWorkspaceCommands,
  type createWorkspaceContainerFiles,
  type createWorkspaceSharing,
  type createWorkspaceSourceController,
  type createWorkspaceSubmission,
  workspaceSubmissionInput,
} from "../../coding/workspace/api";
import type { createChangeWriterController } from "../../coding/writer/api";
import type { createProjectService } from "../../planning/projects/service";
import type { createIdentityConfiguration } from "../../platform/access/api";
import { projectAuthorityIn, projectDevelopmentAuthorityIn } from "../../platform/access/authority";
import type { createRuntimeAccess } from "../../platform/access/runtime";
import { workspaceAuthorityIn } from "../../platform/access/workspace";
import { CommandError } from "../../shared/command-error";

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

type OpenWorkspaceTarget =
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

type StartWorkspaceTarget =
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

export function registerOperationTools({ services, actor, tool }: ExternalToolContext) {
  const { workspaceCommands } = services;
  const userID = actor.userID;

  tool(
    "inspectWorkspaceSubmission",
    "Observe the saved Ticket checkout HEAD, remote branch and changed files before explicitly submitting. This does not save shared buffers or approve anything.",
    workspaceInput,
    false,
    (input) => services.workspaceSubmission.inspect(userID, input.workspaceID),
  );

  tool(
    "submitWorkspace",
    "Explicitly capture the saved shared Ticket checkout and submit its exact commit for Verification and independent review. This grants no approval or Delivery authority. Unsaved shared buffers must be saved first.",
    workspaceSubmissionInput,
    true,
    (input) => services.workspaceSubmission.submit(userID, input),
  );

  tool(
    "getWorkspaceSubmission",
    "Observe an immutable shared Ticket submission without replaying commit or push.",
    z.strictObject({ requestID: z.uuid() }),
    false,
    (input) => services.workspaceSubmission.observe(userID, input.requestID),
  );

  tool(
    "enableSharedEditing",
    "Enable collaborative document editing for this Workspace. Ticket editing remains bounded by the current human editing phase; this grants no approval or Delivery authority.",
    lifecycleInput,
    true,
    (input) => services.workspaceCollaboration.enable(userID, input.workspaceID, input.requestID),
  );

  tool(
    "readSharedDocument",
    "Read the shared editor buffer, including unsaved edits. This is not necessarily the saved checkout. Use its revision when editing.",
    workspaceInput.extend({
      path: z.string().min(1).max(4096),
      offset: z.number().int().nonnegative().default(0),
      limit: z.number().int().positive().max(16384).default(8192),
      expectedRevision: z.string().optional(),
    }),
    false,
    async (input) => {
      const value = await services.workspaceCollaboration.read(
        userID,
        input.workspaceID,
        input.path,
      );
      if (input.expectedRevision && input.expectedRevision !== value.revision)
        throw new CommandError("conflict", "Shared document changed between pages");
      const end = Math.min(value.content.length, input.offset + input.limit);
      return {
        ...value,
        content: value.content.slice(input.offset, end),
        savedContent: value.conflict
          ? value.savedContent.slice(input.offset, input.offset + input.limit)
          : undefined,
        offset: input.offset,
        nextOffset: end < value.content.length ? end : null,
      };
    },
  );

  tool(
    "editSharedDocument",
    "Apply UTF-16-offset edits to the exact observed shared buffer. Stale revisions conflict; this does not save to disk or submit a Ticket.",
    workspaceInput.extend({
      path: z.string().min(1).max(4096),
      revision: z.string(),
      edits: z
        .array(
          z.strictObject({
            offset: z.number().int().nonnegative(),
            deleteCount: z.number().int().nonnegative(),
            text: z.string().max(65536),
          }),
        )
        .min(1)
        .max(100),
    }),
    true,
    (input) =>
      services.workspaceCollaboration.edit(
        { userID, sessionID: actor.sessionID, kind: "agent", oauthClientID: actor.clientID },
        input.workspaceID,
        { path: input.path, revision: input.revision, edits: input.edits },
      ),
  );

  tool(
    "saveSharedDocument",
    "Save the exact synchronized shared buffer to canonical source. External disk changes never silently overwrite an unsaved shared buffer.",
    workspaceInput.extend({ path: z.string().min(1).max(4096), revision: z.string() }),
    true,
    (input) =>
      services.workspaceCollaboration.save(userID, input.workspaceID, {
        path: input.path,
        revision: input.revision,
      }),
  );

  tool(
    "getWorkspaceParticipants",
    "List currently connected people and agents in the shared editor, with authenticated identities and document cursors. Presence is temporary.",
    workspaceInput,
    false,
    (input) => services.workspaceCollaboration.participants(input.workspaceID, userID),
  );

  tool(
    "resolveSharedDocument",
    "Record an explicit decision after comparing shared and saved content. keep-shared keeps the buffer for a later deliberate Save; use-saved replaces the shared buffer for every participant. Requires both exact observed versions.",
    workspaceInput.extend({
      requestID: z.uuid(),
      path: z.string().min(1).max(4096),
      revision: z.string(),
      diskVersion: z.string(),
      choice: z.enum(["keep-shared", "use-saved"]),
    }),
    true,
    (input) =>
      services.workspaceCollaboration.resolve(userID, input.workspaceID, {
        requestID: input.requestID,
        path: input.path,
        revision: input.revision,
        diskVersion: input.diskVersion,
        choice: input.choice,
      }),
  );

  tool(
    "runCommand",
    "Run a shell command in the native Work container, not locally or on the worker host. Reuse requestID for the same execution. Paused compute resumes; stopped/failed compute requires explicit Start. Returned completion is not Verification.",
    workspaceCommandInput,
    true,
    (input) => workspaceCommands.start(userID, input),
  );

  tool(
    "getCommand",
    "Observe a retained command ID without replaying it or waking compute. Retained observations may not be current.",
    z.strictObject({ commandID: z.uuid() }),
    false,
    ({ commandID }) => workspaceCommands.status(userID, commandID),
  );

  tool(
    "listWorkspaceCommands",
    "List recorded command and PTY identities, participants and compact outcomes without waking compute. These are retained observations, not proof that a process is still running. Use IDs to inspect or cancel an exact execution.",
    workspaceInput.extend({
      offset: z.number().int().nonnegative().default(0),
      limit: z.number().int().positive().max(100).default(50),
    }),
    false,
    (input) => workspaceCommands.list(userID, input.workspaceID, input.offset, input.limit),
  );

  tool(
    "readCommandOutput",
    "Read bounded stdout/stderr with byte cursors. Resumes paused compute, but never restarts stopped compute. outputLost marks evicted history. Save full logs as a file deliberately.",
    workspaceCommandRead,
    true,
    (input) => workspaceCommands.read(userID, input),
  );

  tool(
    "cancelCommand",
    "Cancel the selected command, not other commands or Workspace compute. Does not guarantee termination of processes or jobs it detached.",
    z.strictObject({ commandID: z.uuid() }),
    true,
    ({ commandID }) => workspaceCommands.cancel(userID, commandID),
  );

  tool(
    "openTerminal",
    "Open a retained PTY in the same native Work container. Disconnect does not close it. Reuse requestID to observe the same shell, never to create another.",
    lifecycleInput,
    true,
    (input) =>
      workspaceCommands.start(
        userID,
        {
          requestID: input.requestID,
          workspaceID: input.workspaceID,
          command: "interactive-terminal",
          env: {},
        },
        "terminal",
      ),
  );

  tool(
    "readTerminal",
    "Read a bounded terminal page without stealing its browser attachment. Resumes paused compute. PTY stdout/stderr are merged. Advance cursor using stdoutNext; outputLost marks missing scrollback.",
    z.strictObject({
      terminalID: z.uuid(),
      cursor: z.number().int().nonnegative().default(0),
    }),
    true,
    (input) =>
      workspaceCommands.read(
        userID,
        { commandID: input.terminalID, stdout: input.cursor, stderr: 0 },
        "terminal",
      ),
  );

  tool(
    "writeTerminal",
    "Send terminal input once. Use a fresh requestID per deliberate input; never replay an unconfirmed input. Read the terminal to determine its effects.",
    z.strictObject({
      requestID: z.uuid(),
      terminalID: z.uuid(),
      input: z.string().max(8192),
    }),
    true,
    (input) => workspaceCommands.terminalOperation(userID, { ...input, action: "input" }),
  );

  tool(
    "resizeTerminal",
    "Set the selected PTY's dimensions, not the editor viewport.",
    z.strictObject({
      requestID: z.uuid(),
      terminalID: z.uuid(),
      columns: z.number().int().min(2).max(500),
      rows: z.number().int().min(1).max(500),
    }),
    true,
    (input) => workspaceCommands.terminalOperation(userID, { ...input, action: "resize" }),
  );

  tool(
    "closeTerminal",
    "Explicitly close one PTY shell, not shared compute. Detached jobs are not guaranteed to stop.",
    z.strictObject({ terminalID: z.uuid() }),
    true,
    ({ terminalID }) => workspaceCommands.cancel(userID, terminalID, "terminal"),
  );
}
