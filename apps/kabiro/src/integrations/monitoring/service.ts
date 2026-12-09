import type { z } from "zod";
import { monitoringChange, monitoringSave, monitoringView } from "#domain/monitoring";
import type { createAccessController } from "../../platform/access/api";
import { parseBoundedCommand } from "../../shared/command-error";
import type { createMonitoringController } from "./controller";

const parse = <T>(input: unknown, schema: z.ZodType<T>) =>
  parseBoundedCommand(input, schema, 16_000, "Input command");

export function createMonitoringService(
  controller: Pick<ReturnType<typeof createMonitoringController>, "view" | "save" | "change">,
  access: Pick<ReturnType<typeof createAccessController>, "requireProject">,
) {
  return {
    async get(userID: string, projectID: string) {
      await access.requireProject(userID, projectID);
      return monitoringView.parse(await controller.view(projectID, userID));
    },
    async save(userID: string, projectID: string, input: z.input<typeof monitoringSave>) {
      await access.requireProject(userID, projectID);
      return controller.save(projectID, userID, parse(input, monitoringSave));
    },
    async disable(
      userID: string,
      projectID: string,
      id: string,
      input: z.input<typeof monitoringChange>,
    ) {
      await access.requireProject(userID, projectID);
      return controller.change(projectID, id, userID, "disable", parse(input, monitoringChange));
    },
    async rotate(
      userID: string,
      projectID: string,
      id: string,
      input: z.input<typeof monitoringChange>,
    ) {
      await access.requireProject(userID, projectID);
      return controller.change(projectID, id, userID, "rotate", parse(input, monitoringChange));
    },
  };
}
