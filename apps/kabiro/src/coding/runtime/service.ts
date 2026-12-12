import { eq } from "drizzle-orm";
import type { createDatabase } from "#db/client";
import { developmentWorkspace, runtimeAttempt } from "#db/schema";
import type { createAccessController, createProjectAppPreviews } from "../../platform/access/api";
import { workspaceWriteAuthorityIn } from "../../platform/access/workspace";
import type { createChangeController } from "../change/api";
import { changeSchema, changesResponseSchema } from "../change/contracts";
import { CommandError } from "../../shared/command-error";
import { appPreviewsSchema, attemptsResponseSchema, runtimeAttemptSchema } from "./contracts";
import type { createRuntimeController } from "./controller";

export function createRuntimeService(options: {
  database: ReturnType<typeof createDatabase>;
  access: Pick<
    ReturnType<typeof createAccessController>,
    "requireProject" | "requireChange" | "requireRuntime" | "requireDevelopment"
  >;
  changes: Pick<ReturnType<typeof createChangeController>, "list" | "cancel" | "get">;
  runtime: Pick<
    ReturnType<typeof createRuntimeController>,
    "list" | "ensureStaging" | "start" | "startPersisted" | "stop"
  >;
  previews: ReturnType<typeof createProjectAppPreviews>;
  closeBrowser(changeID: string): Promise<unknown>;
  cancelDelivery(changeID: string): Promise<unknown>;
  revokeAttempt(attemptID: string): void;
  suspendAttempt(attemptID: string): void;
}) {
  const time = (value: unknown) => (value instanceof Date ? value.toISOString() : value);
  const attempt = (row: Awaited<ReturnType<typeof options.runtime.ensureStaging>>) => {
    if (!row)
      throw new CommandError(
        "unavailable",
        "Runtime response is unconfirmed. Observe this same runtime before retrying.",
      );
    return runtimeAttemptSchema.parse({
      ...row,
      createdAt: time(row.createdAt),
      updatedAt: time(row.updatedAt),
    });
  };
  return {
    async startPersonal(userID: string, projectID: string) {
      await options.access.requireDevelopment(userID, projectID);
      return attempt(await options.runtime.start(projectID, userID));
    },
    async startTicket(userID: string, changeID: string) {
      const projectID = await options.access.requireChange(userID, changeID);
      await options.access.requireDevelopment(userID, projectID);
      const [workspace] = await options.database.db
        .select({ id: developmentWorkspace.id })
        .from(developmentWorkspace)
        .where(eq(developmentWorkspace.changeId, changeID));
      if (!workspace)
        throw new CommandError("conflict", "Prepare workspace source before starting compute");
      await options.database.client.begin((sql) =>
        workspaceWriteAuthorityIn(sql, workspace.id, userID),
      );
      return attempt(await options.runtime.startPersisted(changeID, userID));
    },
    async stop(userID: string, attemptID: string) {
      await options.access.requireRuntime(userID, attemptID, "ide");
      const [workspace] = await options.database.db
        .select({ id: runtimeAttempt.workspaceId })
        .from(runtimeAttempt)
        .where(eq(runtimeAttempt.id, attemptID));
      if (workspace?.id)
        throw new CommandError(
          "conflict",
          "Use Pause compute for this Workspace. Stop is reserved for isolated execution.",
        );
      try {
        return attempt(await options.runtime.stop(attemptID));
      } finally {
        options.revokeAttempt(attemptID);
        options.suspendAttempt(attemptID);
      }
    },
    async cancelChange(userID: string, changeID: string) {
      const projectID = await options.access.requireChange(userID, changeID);
      await options.access.requireDevelopment(userID, projectID);
      await options.changes.cancel(changeID);
      await options.closeBrowser(changeID);
      await options.cancelDelivery(changeID);
      return changeSchema.parse(await options.changes.get(changeID));
    },
    async changes(userID: string, projectID?: string) {
      if (projectID) await options.access.requireProject(userID, projectID);
      const rows = await options.changes.list(projectID, userID);
      return changesResponseSchema.parse({
        changes: rows.map((row) => ({ ...row, deliveryApprovedAt: time(row.deliveryApprovedAt) })),
      });
    },
    async attempts(userID: string, projectID?: string) {
      if (projectID) await options.access.requireProject(userID, projectID);
      const rows = await options.runtime.list(projectID, userID);
      return attemptsResponseSchema.parse({
        attempts: rows.map((row) => ({
          ...row,
          createdAt: time(row.createdAt),
          updatedAt: time(row.updatedAt),
        })),
      });
    },
    async previews(userID: string, projectID: string) {
      await options.access.requireProject(userID, projectID);
      return appPreviewsSchema.parse({ previews: await options.previews(projectID, userID) });
    },
    async projectLifecycle(userID: string, projectID: string) {
      await options.access.requireProject(userID, projectID);
      const [changeRows, attemptRows, previewRows] = await Promise.all([
        options.changes.list(projectID, userID),
        options.runtime.list(projectID, userID),
        options.previews(projectID, userID),
      ]);
      return {
        ...changesResponseSchema.parse({
          changes: changeRows.map((row) => ({
            ...row,
            deliveryApprovedAt: time(row.deliveryApprovedAt),
          })),
        }),
        ...attemptsResponseSchema.parse({
          attempts: attemptRows.map((row) => ({
            ...row,
            createdAt: time(row.createdAt),
            updatedAt: time(row.updatedAt),
          })),
        }),
        ...appPreviewsSchema.parse({ previews: previewRows }),
      };
    },
    async ensureStaging(userID: string, projectID: string) {
      await options.access.requireProject(userID, projectID);
      return attempt(await options.runtime.ensureStaging(projectID, userID));
    },
  };
}
