import {
  and,
  asc,
  desc,
  eq,
  exists,
  sql as expression,
  inArray,
  isNotNull,
  isNull,
  or,
} from "drizzle-orm";
import { z } from "zod";
import { drizzleTransaction } from "#db/client";
import {
  accountAccess,
  change,
  developmentWorkspace,
  projectMembership,
  runtimeAttempt,
  ticket,
  workspaceShare,
} from "#db/schema";
import { workspaceShareInput } from "#domain/workspace/sharing";
import {
  DEFAULT_NATIVE_WORKSPACE_FOLDER,
  workspaceLocalIDEURL,
  workspaceSSHCommand,
  workspaceSSHConfigBlock,
  workspaceSSHHostAlias,
  workspaceSSHUsername,
} from "#domain/workspace/ssh";
import { CommandError } from "../../shared/command-error";
import { appRuntimeOrigin } from "../../shared/runtime-origins";
import { type createWorkspaceLifecycle, resolvePublicSSHConfig } from "../../coding/workspace/api";
import {
  type ExternalToolContext,
  latestRuntimeAttempt,
  lifecycleInput,
  openWorkspaceInput,
  paginateRows,
  requireProjectDevelopmentAuthority,
  requireTicketWorkspaceChange,
  requireWorkspaceAuthority,
  resolveOpenWorkspaceTarget,
  resolveStartWorkspaceTarget,
  startWorkspaceInput,
  ticketEditingEpochInput,
  workspaceInput,
} from "./external-schemas";

async function readWorkspaceSsh(ctx: ExternalToolContext, workspaceID: string) {
  const { database, kabiroOrigin } = ctx.services;
  const access = await requireWorkspaceAuthority(ctx, workspaceID);
  const attempt = await latestRuntimeAttempt(database, workspaceID);
  const intent =
    attempt?.bindingIntent && typeof attempt.bindingIntent === "object"
      ? (attempt.bindingIntent as Record<string, unknown>)
      : undefined;
  const remoteFolder =
    typeof intent?.["workspaceFolder"] === "string" && intent["workspaceFolder"].startsWith("/")
      ? intent["workspaceFolder"]
      : DEFAULT_NATIVE_WORKSPACE_FOLDER;
  const ssh = resolvePublicSSHConfig(kabiroOrigin);
  const sshHostAlias = workspaceSSHHostAlias(workspaceID);
  const sshUser = workspaceSSHUsername(workspaceID);
  const ideTarget = { host: ssh.host, port: ssh.port, workspaceID, remoteFolder };
  return {
    workspaceID,
    kind: access.kind,
    canConnect: access.permission === "collaborate",
    sshEnabled: ssh.enabled,
    sshHost: ssh.host,
    sshPort: ssh.port,
    sshUser,
    workspaceFolder: remoteFolder,
    sshHostAlias,
    sshCommand: workspaceSSHCommand({ host: ssh.host, port: ssh.port, workspaceID }),
    sshConfigSnippet: workspaceSSHConfigBlock({ host: ssh.host, port: ssh.port, workspaceID }),
    ideUrls: {
      vscode: workspaceLocalIDEURL("vscode", ideTarget),
      cursor: workspaceLocalIDEURL("cursor", ideTarget),
      zed: workspaceLocalIDEURL("zed", ideTarget),
    },
  };
}

export function registerWorkspaceTools(
  ctx: ExternalToolContext,
  lifecycle: ReturnType<typeof createWorkspaceLifecycle>,
) {
  const { services, actor, tool } = ctx;
  const {
    database,
    kabiroOrigin,
    workspaceSources,
    workspaceSharing,
    runtimeController,
    runtimeAccess,
    runtimeHub,
  } = services;
  const userID = actor.userID;

  tool(
    "listTicketWorkspaces",
    "List retained Ticket Changes and whether canonical Workspace source has been prepared. This reads saved decisions; it starts neither compute nor inference.",
    z.strictObject({
      projectID: z.uuid(),
      offset: z.number().int().nonnegative().default(0),
      limit: z.number().int().positive().max(100).default(50),
    }),
    false,
    async (input) => {
      await requireProjectDevelopmentAuthority(ctx, input.projectID);
      const rows = await drizzleTransaction(database.client)
        .select({
          changeID: change.id,
          ticketID: ticket.id,
          title: ticket.title,
          state: change.state,
          workspaceID: developmentWorkspace.id,
        })
        .from(change)
        .innerJoin(ticket, eq(ticket.id, change.ticketId))
        .leftJoin(developmentWorkspace, eq(developmentWorkspace.changeId, change.id))
        .where(
          and(
            eq(change.projectId, input.projectID),
            isNull(change.cancelRequestedAt),
            isNull(ticket.trashedAt),
            inArray(change.state, ["starting", "active", "failed"]),
          ),
        )
        .orderBy(desc(change.createdAt), desc(change.id))
        .offset(input.offset)
        .limit(input.limit + 1);
      const { items, nextOffset } = paginateRows(rows, input.offset, input.limit);
      return { workspaces: items, nextOffset };
    },
  );

  tool(
    "getWorkspaceEditing",
    "Observe current editing permission and the exact Ticket writer epoch without acquiring editing or waking compute.",
    workspaceInput,
    false,
    async (input) => {
      const access = await requireWorkspaceAuthority(ctx, input.workspaceID);
      return access.changeID
        ? services.writers.view(access.changeID, userID)
        : {
            kind: "personal",
            canWrite: access.permission === "collaborate",
            collaborative: access.collaborative,
          };
    },
  );

  tool(
    "takeOverTicketEditing",
    "Deliberately take over the exact observed Ticket writer epoch through Kabiro's existing handoff. This stops and fences previous Agent work, but grants no requirements or Delivery approval and starts no inference. Active human editing still follows Kabiro's release rules.",
    ticketEditingEpochInput,
    true,
    async (input) => {
      const changeID = await requireTicketWorkspaceChange(ctx, input.workspaceID);
      return services.writers.takeOver(
        changeID,
        userID,
        input.requestID,
        undefined,
        undefined,
        input.epoch,
      );
    },
  );

  tool(
    "releaseTicketEditing",
    "Explicitly release your active Ticket writer epoch back to Kabiro so its coding agent or another developer can continue. Never starts inference or grants approval.",
    ticketEditingEpochInput,
    true,
    async (input) => {
      const changeID = await requireTicketWorkspaceChange(ctx, input.workspaceID);
      if (!services.writers.release)
        throw new CommandError("unavailable", "Ticket editing release is unavailable");
      return services.writers.release(changeID, userID, input.requestID, input.epoch);
    },
  );

  tool(
    "listProjects",
    "List Projects currently accessible to your Kabiro account. Starts no compute or inference.",
    z.strictObject({}),
    false,
    () => services.projects.list(userID),
  );

  tool(
    "listWorkspaces",
    "List authorized retained Workspaces, including explicitly shared personal Workspaces. Does not start compute.",
    z.strictObject({ projectID: z.uuid().optional() }),
    false,
    async ({ projectID }) => {
      if (projectID) await requireProjectDevelopmentAuthority(ctx, projectID);
      const db = drizzleTransaction(database.client);
      const rows = await db
        .select({
          workspaceID: developmentWorkspace.id,
          projectID: developmentWorkspace.projectId,
          kind: developmentWorkspace.kind,
          ownerID: developmentWorkspace.ownerUserId,
          changeID: developmentWorkspace.changeId,
          collaborative: developmentWorkspace.collaborationEnabled,
        })
        .from(developmentWorkspace)
        .where(
          and(
            projectID ? eq(developmentWorkspace.projectId, projectID) : undefined,
            or(
              exists(
                db
                  .select({ userID: accountAccess.userId })
                  .from(accountAccess)
                  .where(
                    and(
                      eq(accountAccess.userId, userID),
                      isNotNull(accountAccess.administratorSince),
                    ),
                  ),
              ),
              exists(
                db
                  .select({ userID: projectMembership.userId })
                  .from(projectMembership)
                  .where(
                    and(
                      eq(projectMembership.projectId, developmentWorkspace.projectId),
                      eq(projectMembership.userId, userID),
                      eq(projectMembership.role, "developer"),
                    ),
                  ),
              ),
            ),
            or(
              eq(developmentWorkspace.kind, "ticket"),
              eq(developmentWorkspace.ownerUserId, userID),
              exists(
                db
                  .select({ userID: workspaceShare.userId })
                  .from(workspaceShare)
                  .where(
                    and(
                      eq(workspaceShare.workspaceId, developmentWorkspace.id),
                      eq(workspaceShare.userId, userID),
                      isNull(workspaceShare.revokedAt),
                    ),
                  ),
              ),
            ),
          ),
        )
        .orderBy(asc(developmentWorkspace.createdAt), asc(developmentWorkspace.id));
      return { workspaces: rows };
    },
  );

  tool(
    "openWorkspace",
    "Open retained source for an existing Workspace, Ticket Change or your personal Project Workspace. Current files may wake paused compute; this never starts an Agent.",
    openWorkspaceInput,
    true,
    async (input) => {
      const resolved = resolveOpenWorkspaceTarget(input);
      switch (resolved.target) {
        case "workspace":
          return workspaceSources.ensure(resolved.workspaceID, userID);
        case "change":
          return workspaceSources.ensureChange(resolved.changeID, userID);
        case "project":
          return workspaceSources.ensurePersonal(resolved.projectID, userID);
      }
    },
  );

  tool(
    "getWorkspace",
    "Observe exact Workspace access, source and Runtime Attempt. No automatic Start or Resume.",
    workspaceInput,
    false,
    async ({ workspaceID }) => {
      const access = await requireWorkspaceAuthority(ctx, workspaceID);
      const attempt = await latestRuntimeAttempt(database, workspaceID);
      return {
        workspaceID,
        ...access,
        runtime: attempt ? await runtimeController.get(attempt.id) : null,
      };
    },
  );

  tool(
    "getWorkspaceSsh",
    "Get native OpenSSH and local IDE connection details for an authorized Workspace without waking compute or copying source files locally.",
    workspaceInput,
    false,
    ({ workspaceID }) => readWorkspaceSsh(ctx, workspaceID),
  );

  tool(
    "startWorkspace",
    "Explicitly start or resume your Workspace's retained native environment, including first initialization of your personal Project Workspace. Choose exactly one projectID or workspaceID. Use one requestID per deliberate operation; reuse it only to observe that operation.",
    startWorkspaceInput,
    true,
    (input) => {
      const resolved = resolveStartWorkspaceTarget(input);
      return resolved.target === "workspace"
        ? lifecycle.start(userID, {
            workspaceID: resolved.workspaceID,
            requestID: resolved.requestID,
          })
        : lifecycle.start(userID, {
            projectID: resolved.projectID,
            requestID: resolved.requestID,
          });
    },
  );

  tool(
    "pauseWorkspace",
    "Durably pause shared Workspace compute for all participants, retaining its native Actor and files. startWorkspace resumes it. This is not deletion or Coding Stop. Use one requestID per deliberate operation; reuse it only to observe that operation. Unknown outcomes are not success.",
    lifecycleInput,
    true,
    (input) => lifecycle.pause(userID, input),
  );

  tool(
    "shareWorkspace",
    "Record an explicit owner decision granting observation/collaboration or removing access. Removal never stops shared compute or admitted jobs.",
    workspaceShareInput,
    true,
    (input) => workspaceSharing.decide(userID, input),
  );

  tool(
    "getPreview",
    "Get a private one-use Preview link for a declared App. The local browser uses it; browser credentials are not copied into Kabiro.",
    workspaceInput.extend({
      app: z
        .string()
        .regex(/^app(?:-[a-z][a-z0-9-]{0,26})?$/)
        .default("app"),
    }),
    false,
    async ({ workspaceID, app }) => {
      await requireWorkspaceAuthority(ctx, workspaceID);
      const attempt = await latestRuntimeAttempt(database, workspaceID);
      if (!attempt) throw new CommandError("not-found", "No Workspace execution exists");
      const [declared] = await drizzleTransaction(database.client)
        .select({ id: runtimeAttempt.id })
        .from(runtimeAttempt)
        .where(
          and(
            eq(runtimeAttempt.id, attempt.id),
            expression`${runtimeAttempt.declaredApps} @> ${JSON.stringify([app])}::jsonb`,
          ),
        );
      if (!declared) throw new CommandError("not-found", "Declared App not found");
      const token = await runtimeAccess.issue({
        attemptID: attempt.id,
        channel: "app",
        appChannel: app,
        userID,
        sessionID: actor.sessionID,
        expires: Date.now() + 8 * 60 * 60_000,
        mode: "top-level",
      });
      const url = new URL(
        `/runtime/${attempt.id}/preview/${app}/`,
        appRuntimeOrigin(kabiroOrigin, attempt.id, app),
      );
      url.searchParams.set("kabiro-grant", token);
      return {
        workspaceID,
        attemptID: attempt.id,
        app,
        url: url.href,
        connected: runtimeHub.connected(attempt.id),
      };
    },
  );
}
