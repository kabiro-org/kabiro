import { createServerFn } from "@tanstack/solid-start";
import { z } from "zod";
import { kabiroRead, kabiroWrite } from "./context";
import { registerSharedReads } from "./shared-reads";

export const startPersonalWorkspace = createServerFn({ method: "POST" })
  .validator((args: [projectID: string]) => args)
  .handler(async ({ data: [projectID] }) =>
    kabiroWrite((context) =>
      context.runtime.startPersonal(context.actorID, z.uuid().parse(projectID)),
    ),
  );
export const startTicketWorkspace = createServerFn({ method: "POST" })
  .validator((args: [changeID: string]) => args)
  .handler(async ({ data: [changeID] }) =>
    kabiroWrite((context) =>
      context.runtime.startTicket(context.actorID, z.uuid().parse(changeID)),
    ),
  );
export const stopRuntimeAttempt = createServerFn({ method: "POST" })
  .validator((args: [attemptID: string]) => args)
  .handler(async ({ data: [attemptID] }) =>
    kabiroWrite((context) => context.runtime.stop(context.actorID, z.uuid().parse(attemptID))),
  );
export const cancelChange = createServerFn({ method: "POST" })
  .validator((args: [changeID: string]) => args)
  .handler(async ({ data: [changeID] }) =>
    kabiroWrite((context) =>
      context.runtime.cancelChange(context.actorID, z.uuid().parse(changeID)),
    ),
  );

export const getChanges = createServerFn({ method: "POST", strict: { input: false } })
  .validator((args: [projectID?: string | undefined]) => args)
  .handler(async ({ data: [projectID] }) =>
    kabiroRead((context) =>
      context.runtime.changes(context.actorID, z.uuid().optional().parse(projectID)),
    ),
  );
export const getRuntimeAttempts = createServerFn({ method: "POST", strict: { input: false } })
  .validator((args: [projectID?: string | undefined]) => args)
  .handler(async ({ data: [projectID] }) =>
    kabiroRead((context) =>
      context.runtime.attempts(context.actorID, z.uuid().optional().parse(projectID)),
    ),
  );
export const getProjectPreviews = createServerFn({ method: "POST" })
  .validator((args: [projectID: string]) => args)
  .handler(async ({ data: [projectID] }) =>
    kabiroRead((context) => context.runtime.previews(context.actorID, z.uuid().parse(projectID))),
  );
export const getProjectLifecycle = createServerFn({ method: "POST" })
  .validator((args: [projectID: string]) => args)
  .handler(async ({ data: [projectID] }) =>
    kabiroRead((context) =>
      context.runtime.projectLifecycle(context.actorID, z.uuid().parse(projectID)),
    ),
  );
export const ensureStaging = createServerFn({ method: "POST" })
  .validator((args: [projectID: string]) => args)
  .handler(async ({ data: [projectID] }) =>
    kabiroWrite((context) =>
      context.runtime.ensureStaging(context.actorID, z.uuid().parse(projectID)),
    ),
  );

registerSharedReads(getChanges, getRuntimeAttempts, getProjectPreviews, getProjectLifecycle);
