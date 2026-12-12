import { eq, sql as expression } from "drizzle-orm";
import type { z } from "zod";
import type { createDatabase } from "#db/client";
import { project } from "#db/schema";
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
  readiness: ReturnType<typeof createSetupReadiness>;
  access?: Pick<ReturnType<typeof createAccessController>, "requireProject">;
}) {
  const access = options.access ?? createAccessController(options.database);
  return {
    draft: options.drafts.view,
    begin: options.drafts.begin,
    startAnother: async (userID: string, id: string) =>
      confirmed(await options.drafts.startAnother(userID, id)),
    save: async (userID: string, input: z.output<typeof projectSetupSave>) =>
      confirmed(await options.drafts.save(userID, input)),
    create: async (userID: string, input: z.output<typeof projectSetupCreate>) =>
      confirmed(await options.drafts.create(userID, input)),
    check: async (userID: string, id: string) => confirmed(await options.drafts.check(userID, id)),
    retry: async (userID: string, id: string) => confirmed(await options.drafts.retry(userID, id)),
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
