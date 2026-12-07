import { createServerFn } from "@tanstack/solid-start";
import { z } from "zod";
import type { monitoringChange, monitoringSave } from "#domain/conversation/monitoring";
import { kabiroFreshWrite, kabiroRead, kabiroWrite } from "./context";
import { registerSharedReads } from "./shared-reads";

export const getProjectInputs = createServerFn({ method: "POST" })
  .validator((args: [projectID: string]) => args)
  .handler(async ({ data: [projectID] }) =>
    kabiroRead((context) => context.inputs.get(context.actorID, z.uuid().parse(projectID))),
  );
export const saveProjectInput = createServerFn({ method: "POST" })
  .validator((args: [projectID: string, input: z.input<typeof monitoringSave>]) => args)
  .handler(async ({ data: [projectID, input] }) =>
    kabiroWrite((context) =>
      context.inputs.save(context.actorID, z.uuid().parse(projectID), input),
    ),
  );
export const disableProjectInput = createServerFn({ method: "POST" })
  .validator(
    (args: [projectID: string, id: string, input: z.input<typeof monitoringChange>]) => args,
  )
  .handler(async ({ data: [projectID, id, input] }) =>
    kabiroWrite((context) =>
      context.inputs.disable(context.actorID, z.uuid().parse(projectID), z.uuid().parse(id), input),
    ),
  );
export const rotateProjectInput = createServerFn({ method: "POST" })
  .validator(
    (args: [projectID: string, id: string, input: z.input<typeof monitoringChange>]) => args,
  )
  .handler(async ({ data: [projectID, id, input] }) =>
    kabiroFreshWrite((context) =>
      context.inputs.rotate(context.actorID, z.uuid().parse(projectID), z.uuid().parse(id), input),
    ),
  );

registerSharedReads(getProjectInputs);
