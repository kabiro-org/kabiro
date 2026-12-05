import { createServerFn } from "@tanstack/solid-start";
import { z } from "zod";
import {
  projectSetupCreate,
  projectSetupSave,
  type SetupTask,
  setupInspectionCommand,
  setupTask,
} from "#domain/project/setup";
import { kabiroRead, kabiroWrite } from "./context";
import { registerSharedReads } from "./shared-reads";

export const getSetupDraft = createServerFn({ method: "POST" })
  .validator((args: never[]) => args)
  .handler(async () => kabiroRead((context) => context.setup.draft(context.actorID)));
export const beginSetupDraft = createServerFn({ method: "POST" })
  .validator((args: never[]) => args)
  .handler(async () => kabiroWrite((context) => context.setup.begin(context.actorID)));
export const saveSetupDraft = createServerFn({ method: "POST" })
  .validator((args: [input: z.input<typeof projectSetupSave>]) => args)
  .handler(async ({ data: [input] }) =>
    kabiroWrite((context) => context.setup.save(context.actorID, projectSetupSave.parse(input))),
  );
export const startAnotherSetupDraft = createServerFn({ method: "POST" })
  .validator((args: [id: string]) => args)
  .handler(async ({ data: [id] }) =>
    kabiroWrite((context) => context.setup.startAnother(context.actorID, z.uuid().parse(id))),
  );
export const createSetupProject = createServerFn({ method: "POST" })
  .validator((args: [input: z.input<typeof projectSetupCreate>]) => args)
  .handler(async ({ data: [input] }) =>
    kabiroWrite((context) =>
      context.setup.create(context.actorID, projectSetupCreate.parse(input)),
    ),
  );
export const checkSetupProject = createServerFn({ method: "POST" })
  .validator((args: [id: string]) => args)
  .handler(async ({ data: [id] }) =>
    kabiroWrite((context) => context.setup.check(context.actorID, z.uuid().parse(id))),
  );
export const retrySetupProject = createServerFn({ method: "POST" })
  .validator((args: [id: string]) => args)
  .handler(async ({ data: [id] }) =>
    kabiroWrite((context) => context.setup.retry(context.actorID, z.uuid().parse(id))),
  );
export const getSetupInspection = createServerFn({ method: "POST" })
  .validator((args: [projectID: string]) => args)
  .handler(async ({ data: [projectID] }) =>
    kabiroRead((context) => context.setup.inspection(context.actorID, z.uuid().parse(projectID))),
  );
export const startSetupInspection = createServerFn({ method: "POST" })
  .validator((args: [projectID: string, input: z.input<typeof setupInspectionCommand>]) => args)
  .handler(async ({ data: [projectID, input] }) =>
    kabiroWrite((context) => {
      const command = setupInspectionCommand.parse(input);
      return context.setup.inspect(context.actorID, z.uuid().parse(projectID), command.id, {
        ...(command.parentID ? { parentID: command.parentID } : {}),
        answers: command.answers,
      });
    }),
  );
export const confirmSetupInspection = createServerFn({ method: "POST" })
  .validator((args: [projectID: string, id: string]) => args)
  .handler(async ({ data: [projectID, id] }) =>
    kabiroWrite((context) =>
      context.setup.confirm(context.actorID, z.uuid().parse(projectID), z.uuid().parse(id)),
    ),
  );
export const stopSetupInspection = createServerFn({ method: "POST" })
  .validator((args: [projectID: string, id: string]) => args)
  .handler(async ({ data: [projectID, id] }) =>
    kabiroWrite((context) =>
      context.setup.stop(context.actorID, z.uuid().parse(projectID), z.uuid().parse(id)),
    ),
  );
export const getSetupReadiness = createServerFn({ method: "POST" })
  .validator((args: [projectID: string]) => args)
  .handler(async ({ data: [projectID] }) =>
    kabiroRead((context) => context.setup.readiness(context.actorID, z.uuid().parse(projectID))),
  );
export const retrySetupTask = createServerFn({ method: "POST" })
  .validator((args: [projectID: string, task: SetupTask]) => args)
  .handler(async ({ data: [projectID, task] }) =>
    kabiroWrite((context) =>
      context.setup.retryTask(context.actorID, z.uuid().parse(projectID), setupTask.parse(task)),
    ),
  );

registerSharedReads(getSetupDraft, getSetupInspection, getSetupReadiness);
