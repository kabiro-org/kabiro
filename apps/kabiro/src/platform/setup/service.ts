import { eq, sql as expression } from "drizzle-orm";
import type { z } from "zod";
import type { createDatabase } from "#db/client";
import { project } from "#db/schema";
import { type projectSetupCreate, type SetupTask, setupReadiness } from "#domain/project";
import { createAccessController } from "../access/api";
import { scanRepositoryAdoption, validateAdoptionFiles } from "./configuration";
import type { createProjectSetupController } from "./controller";
import type { createSetupInspection } from "./inspection";
import type { createSetupReadiness } from "./readiness";

export function createSetupService(options: {
  database: ReturnType<typeof createDatabase>;
  setup: ReturnType<typeof createProjectSetupController>;
  inspection: ReturnType<typeof createSetupInspection>;
  readiness: Omit<ReturnType<typeof createSetupReadiness>, "markConfigurationReady">;
  access?: Pick<ReturnType<typeof createAccessController>, "requireProject">;
}) {
  const access = options.access ?? createAccessController(options.database);
  return {
    create: (userID: string, input: z.output<typeof projectSetupCreate>) =>
      options.setup.create(userID, input),
    inspection: (userID: string, projectID: string) => options.inspection.view(projectID, userID),
    inspect: (userID: string, projectID: string) => options.inspection.start(projectID, userID),
    propose: (userID: string, projectID: string) => options.inspection.propose(projectID, userID),
    commitProposal: (
      userID: string,
      projectID: string,
      input: {
        mode: "main" | "pr";
        files?: readonly { path: string; content: string }[] | undefined;
      },
    ) => options.inspection.commitProposal(projectID, userID, input),
    buildCustomImage: (userID: string, projectID: string, imageName: string) =>
      options.inspection.buildCustomImage(projectID, userID, imageName),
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
