import { createServerFn } from "@tanstack/solid-start";
import { z } from "zod";
import type { monitoringChange, monitoringSave } from "#domain/conversation/monitoring";
import { kabiroFreshWrite, kabiroRead, kabiroWrite } from "./context";
import { registerSharedReads } from "./shared-reads";

export const getProjectMonitoring = createServerFn({ method: "POST" })
  .validator((args: [projectID: string]) => args)
  .handler(async ({ data: [projectID] }) =>
    kabiroRead((context) => context.monitoring.get(context.actorID, z.uuid().parse(projectID))),
  );
export const saveProjectMonitoring = createServerFn({ method: "POST" })
  .validator((args: [projectID: string, input: z.input<typeof monitoringSave>]) => args)
  .handler(async ({ data: [projectID, input] }) =>
    kabiroWrite((context) =>
      context.monitoring.save(context.actorID, z.uuid().parse(projectID), input),
    ),
  );
export const disableProjectMonitoring = createServerFn({ method: "POST" })
  .validator(
    (args: [projectID: string, id: string, input: z.input<typeof monitoringChange>]) => args,
  )
  .handler(async ({ data: [projectID, id, input] }) =>
    kabiroWrite((context) =>
      context.monitoring.disable(
        context.actorID,
        z.uuid().parse(projectID),
        z.uuid().parse(id),
        input,
      ),
    ),
  );
export const rotateProjectMonitoring = createServerFn({ method: "POST" })
  .validator(
    (args: [projectID: string, id: string, input: z.input<typeof monitoringChange>]) => args,
  )
  .handler(async ({ data: [projectID, id, input] }) =>
    kabiroFreshWrite((context) =>
      context.monitoring.rotate(
        context.actorID,
        z.uuid().parse(projectID),
        z.uuid().parse(id),
        input,
      ),
    ),
  );

registerSharedReads(getProjectMonitoring);
