import { eq, sql as expression } from "drizzle-orm";
import type { z } from "zod";
import type { createDatabase } from "#db/client";
import { project } from "#db/schema";
import {
  type ProjectSetupView,
  type projectSetupCreate,
  type projectSetupRetry,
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

const confirmed = <T extends ProjectSetupView | SetupInspectionView>(
  value: T | null | undefined,
): T => {
  if (!value)
    throw new CommandError(
      "unavailable",
      "Setup outcome is unconfirmed. Refresh its status before retrying.",
    );
  return value;
};

export function createSetupService(options: {
  database: ReturnType<typeof createDatabase>;
  drafts: ReturnType<typeof createProjectSetupController>;
  inspection: ReturnType<typeof createSetupInspection>;
  readiness: Omit<ReturnType<typeof createSetupReadiness>, "markConfigurationReady">;
  access?: Pick<ReturnType<typeof createAccessController>, "requireProject">;
}) {
  const access = options.access ?? createAccessController(options.database);
  return {
    draft: options.drafts.view,
    create: async (userID: string, input: z.output<typeof projectSetupCreate>) =>
      confirmed(await options.drafts.create(userID, input)),
    check: async (userID: string, id: string) => confirmed(await options.drafts.check(userID, id)),
    retry: async (userID: string, input: z.output<typeof projectSetupRetry>) =>
      confirmed(await options.drafts.retry(userID, input)),
    reset: (userID: string, id?: string) => options.drafts.reset(userID, id),
    inspection: (userID: string, projectID: string) => options.inspection.view(projectID, userID),
    inspect: async (
      userID: string,
      projectID: string,
      id: string,
      continuation: Parameters<typeof options.inspection.start>[3],
    ) => confirmed(await options.inspection.start(projectID, userID, id, continuation)),
    confirm: async (userID: string, projectID: string, id: string) =>
      confirmed(await options.inspection.confirm(projectID, userID, id)),
    stop: async (userID: string, projectID: string, id: string) =>
      confirmed(await options.inspection.stop(projectID, userID, id)),
    readiness: async (userID: string, projectID: string) =>
      setupReadiness.parse(await options.readiness.status(projectID, userID)),
    scanAdoption: scanRepositoryAdoption,
    validateFiles: validateAdoptionFiles,
    async retryTask(userID: string, projectID: string, task: SetupTask) {
      await access.requireProject(userID, projectID);
      const [intent] = await options.database.db
        .select({
          kind: expression<string | null>`${project.setupState}->'repositoryIntent'->>'kind'`,
        })
        .from(project)
        .where(eq(project.id, projectID))
        .limit(1);
      await options.readiness.retry(projectID, userID, task, intent?.kind === "starter");
      return setupReadiness.parse(await options.readiness.status(projectID, userID));
    },
  };
}
