import { and, eq, sql as expression } from "drizzle-orm";
import type { z } from "zod";
import type { createDatabase } from "#db/client";
import { operation } from "#db/schema";
import {
  type ProjectSetupView,
  type projectSetupCreate,
  type projectSetupSave,
  type SetupInspectionView,
  type SetupTask,
  setupReadiness,
} from "#domain/project";
import { CommandError } from "../../shared/command-error";
import { createAccessController } from "../access/api";
import { scanRepositoryAdoption, validateAdoptionFiles } from "./configuration";
import type { createProjectSetupController } from "./controller";
import type { createSetupInspection } from "./inspection";
import type { createSetupReadiness } from "./readiness";

export function createSetupService(options: {
  database: ReturnType<typeof createDatabase>;
  drafts: ReturnType<typeof createProjectSetupController>;
  inspection: ReturnType<typeof createSetupInspection>;
  readiness: ReturnType<typeof createSetupReadiness>;
  access?: Pick<ReturnType<typeof createAccessController>, "requireProject">;
}) {
  const access = options.access ?? createAccessController(options.database);
  function confirmed<T extends ProjectSetupView | SetupInspectionView>(
    value: T | null | undefined,
  ): T {
    if (!value)
      throw new CommandError(
        "unavailable",
        "Setup outcome is unconfirmed. Refresh its status before retrying.",
      );
    return value;
  }
  return {
    draft: options.drafts.view,
    begin: options.drafts.begin,
    async startAnother(userID: string, id: string) {
      return confirmed(await options.drafts.startAnother(userID, id));
    },
    async save(userID: string, input: z.output<typeof projectSetupSave>) {
      return confirmed(await options.drafts.save(userID, input));
    },
    async create(userID: string, input: z.output<typeof projectSetupCreate>) {
      return confirmed(await options.drafts.create(userID, input));
    },
    async check(userID: string, id: string) {
      return confirmed(await options.drafts.check(userID, id));
    },
    async retry(userID: string, id: string) {
      return confirmed(await options.drafts.retry(userID, id));
    },
    async inspection(userID: string, projectID: string) {
      await access.requireProject(userID, projectID);
      return options.inspection.view(projectID, userID);
    },
    async inspect(
      userID: string,
      projectID: string,
      id: string,
      continuation: Parameters<typeof options.inspection.start>[3],
    ) {
      await access.requireProject(userID, projectID);
      return confirmed(await options.inspection.start(projectID, userID, id, continuation));
    },
    async confirm(userID: string, projectID: string, id: string) {
      await access.requireProject(userID, projectID);
      return confirmed(await options.inspection.confirm(projectID, userID, id));
    },
    async stop(userID: string, projectID: string, id: string) {
      await access.requireProject(userID, projectID);
      return confirmed(await options.inspection.stop(projectID, userID, id));
    },
    async readiness(userID: string, projectID: string) {
      await access.requireProject(userID, projectID);
      return setupReadiness.parse(await options.readiness.status(projectID, userID));
    },
    scanAdoption(paths: readonly string[]) {
      return scanRepositoryAdoption(paths);
    },
    validateFiles(files: readonly { path: string; content: string }[]) {
      return validateAdoptionFiles(files);
    },
    async retryTask(userID: string, projectID: string, task: SetupTask) {
      await access.requireProject(userID, projectID);
      const [intent] = await options.database.db
        .select({ kind: expression<string>`${operation.payload}->>'kind'` })
        .from(operation)
        .where(
          and(
            eq(operation.kind, "projects.repository_intent"),
            eq(operation.scopeType, "project"),
            eq(operation.idempotencyKey, `projects.repository_intent:${projectID}`),
          ),
        )
        .limit(1);
      await options.readiness.retry(projectID, userID, task, intent?.kind === "starter");
      return setupReadiness.parse(await options.readiness.status(projectID, userID));
    },
  };
}
