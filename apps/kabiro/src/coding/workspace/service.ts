import { and, asc, eq, exists, isNull, or, sql } from "drizzle-orm";
import type { z } from "zod";
import type { createDatabase } from "#db/client";
import { authUser, developmentWorkspace, ticket, workspaceShare } from "#db/schema";
import type { WorkspaceShareInput } from "#domain/workspace/sharing";
import { projectDevelopmentAuthorityIn } from "../../platform/access/authority";
import { workspaceAuthorityIn } from "../../platform/access/workspace";
import { CommandError } from "../../shared/command-error";
import type { createWorkspaceCollaboration } from "./collaboration";
import type { createDeveloperIDEController } from "./developer-ide-controller";
import type {
  createPersonalCoding,
  personalCodingPromptInput,
  personalCodingShipInput,
  personalCodingViewInput,
} from "./personal-coding";
import type { createWorkspaceSharing } from "./sharing";
import type { createWorkspaceSourceController } from "./source-controller";
import type { createWorkspaceSubmission, workspaceSubmissionInput } from "./submission";

export function createWorkspaceService(options: {
  sources: Pick<
    ReturnType<typeof createWorkspaceSourceController>,
    "get" | "ensure" | "ensurePersonal" | "ensureChange"
  >;
  editors: Pick<ReturnType<typeof createDeveloperIDEController>, "get" | "ensure" | "stop">;
  revokeEditor(userID: string): void | Promise<void>;
  sharing?: ReturnType<typeof createWorkspaceSharing>;
  collaboration?: ReturnType<typeof createWorkspaceCollaboration>;
  database?: ReturnType<typeof createDatabase>;
  submission?: ReturnType<typeof createWorkspaceSubmission>;
  personalCoding?: ReturnType<typeof createPersonalCoding>;
}) {
  return {
    personalCodingView(
      userID: string,
      workspaceID: string,
      viewOptions?: z.input<typeof personalCodingViewInput>,
    ) {
      if (!options.personalCoding)
        throw new CommandError("unavailable", "Personal coding agent is unavailable");
      return options.personalCoding.view(userID, workspaceID, viewOptions);
    },
    sendPersonalCodingPrompt(
      userID: string,
      workspaceID: string,
      input: z.input<typeof personalCodingPromptInput>,
    ) {
      if (!options.personalCoding)
        throw new CommandError("unavailable", "Personal coding agent is unavailable");
      return options.personalCoding.prompt(userID, workspaceID, input);
    },
    stopPersonalCoding(
      userID: string,
      workspaceID: string,
      opts?: z.input<typeof personalCodingViewInput>,
    ) {
      if (!options.personalCoding)
        throw new CommandError("unavailable", "Personal coding agent is unavailable");
      return options.personalCoding.stop(userID, workspaceID, opts);
    },
    resetPersonalCoding(
      userID: string,
      workspaceID: string,
      opts?: z.input<typeof personalCodingViewInput>,
    ) {
      if (!options.personalCoding)
        throw new CommandError("unavailable", "Personal coding agent is unavailable");
      return options.personalCoding.reset(userID, workspaceID, opts);
    },
    undoPersonalCoding(
      userID: string,
      workspaceID: string,
      opts?: z.input<typeof personalCodingViewInput>,
    ) {
      if (!options.personalCoding)
        throw new CommandError("unavailable", "Personal coding agent is unavailable");
      return options.personalCoding.undoLast(userID, workspaceID, opts);
    },
    diffPersonalCodingFile(userID: string, workspaceID: string, path: string) {
      if (!options.personalCoding)
        throw new CommandError("unavailable", "Personal coding agent is unavailable");
      return options.personalCoding.diffFile(userID, workspaceID, path);
    },
    discardPersonalCoding(
      userID: string,
      workspaceID: string,
      path?: string,
      opts?: z.input<typeof personalCodingViewInput>,
    ) {
      if (!options.personalCoding)
        throw new CommandError("unavailable", "Personal coding agent is unavailable");
      return options.personalCoding.discard(userID, workspaceID, path, opts);
    },
    shipPersonalCoding(
      userID: string,
      workspaceID: string,
      input?: z.input<typeof personalCodingShipInput>,
    ) {
      if (!options.personalCoding)
        throw new CommandError("unavailable", "Personal coding agent is unavailable");
      return options.personalCoding.shipToReview(userID, workspaceID, input);
    },
    inspectSubmission(userID: string, workspaceID: string) {
      if (!options.submission) throw new CommandError("unavailable", "Submission is unavailable");
      return options.submission.inspect(userID, workspaceID);
    },
    submit(userID: string, input: z.infer<typeof workspaceSubmissionInput>) {
      if (!options.submission) throw new CommandError("unavailable", "Submission is unavailable");
      return options.submission.submit(userID, input);
    },
    async available(userID: string, projectID: string) {
      const database = options.database;
      if (!database) throw new CommandError("unavailable", "Workspace listing is unavailable");
      await database.client.begin((sql) => projectDevelopmentAuthorityIn(sql, userID, projectID));
      return database.db
        .select({
          workspaceID: developmentWorkspace.id,
          ownerID: developmentWorkspace.ownerUserId,
          name: sql<string>`COALESCE(${authUser.name},${ticket.title},'Ticket')`,
          kind: developmentWorkspace.kind,
          collaborative: developmentWorkspace.collaborationEnabled,
        })
        .from(developmentWorkspace)
        .leftJoin(authUser, eq(authUser.id, developmentWorkspace.ownerUserId))
        .leftJoin(ticket, eq(ticket.id, developmentWorkspace.ticketId))
        .where(
          and(
            eq(developmentWorkspace.projectId, projectID),
            or(
              eq(developmentWorkspace.kind, "ticket"),
              eq(developmentWorkspace.ownerUserId, userID),
              exists(
                database.db
                  .select({ workspaceID: workspaceShare.workspaceId })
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
    },
    async collaboration(userID: string, workspaceID: string) {
      if (!options.database || !options.collaboration)
        throw new CommandError("unavailable", "Shared editing is unavailable");
      const access = await options.database.client.begin((sql) =>
        workspaceAuthorityIn(sql, workspaceID, userID),
      );
      return {
        workspaceID,
        ownerID: access.ownerID,
        kind: access.kind,
        collaborative: access.collaborative,
        permission: access.permission,
        participants: await options.collaboration.participants(workspaceID, userID),
      };
    },
    enableCollaboration(userID: string, workspaceID: string, commandID: string) {
      if (!options.collaboration)
        throw new CommandError("unavailable", "Shared editing is unavailable");
      return options.collaboration.enable(userID, workspaceID, commandID);
    },
    getSharing(userID: string, workspaceID: string) {
      if (!options.sharing)
        throw new CommandError("unavailable", "Workspace sharing is unavailable");
      return options.sharing.view(userID, workspaceID);
    },
    share(userID: string, input: WorkspaceShareInput) {
      if (!options.sharing)
        throw new CommandError("unavailable", "Workspace sharing is unavailable");
      return options.sharing.decide(userID, input);
    },
    getSource: (userID: string, workspaceID: string) => options.sources.get(workspaceID, userID),
    ensureSource: (userID: string, workspaceID: string) =>
      options.sources.ensure(workspaceID, userID),
    ensurePersonalSource: (userID: string, projectID: string) =>
      options.sources.ensurePersonal(projectID, userID),
    ensureChangeSource: (userID: string, changeID: string) =>
      options.sources.ensureChange(changeID, userID),
    getEditor: (userID: string) => options.editors.get(userID),
    ensureEditor: (userID: string, projectID: string) => options.editors.ensure(projectID, userID),
    async stopEditor(userID: string) {
      // Revoke established grants only after the same controller has recorded
      // Stop. Losing a browser response does not roll back that decision.
      await options.editors.stop(userID);
      await options.revokeEditor(userID);
    },
  };
}
