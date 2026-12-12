import { createServerFn } from "@tanstack/solid-start";
import { z } from "zod";
import { kabiroRead, kabiroWrite } from "./context";
import { registerSharedReads } from "./shared-reads";

export const getWorkspaceSource = createServerFn({ method: "POST" })
  .validator((args: [workspaceID: string]) => args)
  .handler(async ({ data: [workspaceID] }) =>
    kabiroRead((context) =>
      context.workspaces.getSource(context.actorID, z.uuid().parse(workspaceID)),
    ),
  );

export const ensureWorkspaceSource = createServerFn({ method: "POST" })
  .validator((args: [workspaceID: string]) => args)
  .handler(async ({ data: [workspaceID] }) =>
    kabiroWrite((context) =>
      context.workspaces.ensureSource(context.actorID, z.uuid().parse(workspaceID)),
    ),
  );

export const ensurePersonalSource = createServerFn({ method: "POST" })
  .validator((args: [projectID: string]) => args)
  .handler(async ({ data: [projectID] }) =>
    kabiroWrite((context) =>
      context.workspaces.ensurePersonalSource(context.actorID, z.uuid().parse(projectID)),
    ),
  );

export const ensureChangeSource = createServerFn({ method: "POST" })
  .validator((args: [changeID: string]) => args)
  .handler(async ({ data: [changeID] }) =>
    kabiroWrite((context) =>
      context.workspaces.ensureChangeSource(context.actorID, z.uuid().parse(changeID)),
    ),
  );

export const getDeveloperIDE = createServerFn({ method: "POST" })
  .validator((args: never[]) => args)
  .handler(async () => kabiroRead((context) => context.workspaces.getEditor(context.actorID)));

export const ensureDeveloperIDE = createServerFn({ method: "POST" })
  .validator((args: [projectID: string]) => args)
  .handler(async ({ data: [projectID] }) =>
    kabiroWrite((context) =>
      context.workspaces.ensureEditor(context.actorID, z.uuid().parse(projectID)),
    ),
  );

export const stopDeveloperIDE = createServerFn({ method: "POST" })
  .validator((args: never[]) => args)
  .handler(async () => kabiroWrite((context) => context.workspaces.stopEditor(context.actorID)));

registerSharedReads(getWorkspaceSource, getDeveloperIDE);
