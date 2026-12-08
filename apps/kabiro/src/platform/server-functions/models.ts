import { createServerFn } from "@tanstack/solid-start";
import { z } from "zod";
import {
  modelConnectionWrite,
  modelRoleConnectionInput,
} from "#domain/conversation/model-connection";
import { personalModelInput, projectModelInput } from "#domain/conversation/model-inheritance";
import { modelDefaultsInput } from "#domain/conversation/model-settings";
import { kabiroFreshWrite, kabiroRead, kabiroWrite } from "./context";
import { registerSharedReads } from "./shared-reads";

export const getModelSettings = createServerFn({ method: "POST" })
  .validator((args: never[]) => args)
  .handler(async () => kabiroRead((context) => context.models.get(context.actorID)));

export const saveModelSettings = createServerFn({ method: "POST" })
  .validator((args: [input: z.input<typeof modelDefaultsInput>]) => args)
  .handler(async ({ data: [input] }) =>
    kabiroWrite((context) => context.models.set(context.actorID, modelDefaultsInput.parse(input))),
  );

export const getProjectModels = createServerFn({ method: "POST" })
  .validator((args: [projectID: string]) => args)
  .handler(async ({ data: [projectID] }) =>
    kabiroRead((context) => context.models.inherited(context.actorID, z.uuid().parse(projectID))),
  );

export const saveProjectModels = createServerFn({ method: "POST" })
  .validator((args: [projectID: string, input: z.input<typeof projectModelInput>]) => args)
  .handler(async ({ data: [projectID, input] }) =>
    kabiroWrite((context) =>
      context.models.setProject(
        context.actorID,
        z.uuid().parse(projectID),
        projectModelInput.parse(input),
      ),
    ),
  );

export const savePersonalModels = createServerFn({ method: "POST" })
  .validator((args: [projectID: string, input: z.input<typeof personalModelInput>]) => args)
  .handler(async ({ data: [projectID, input] }) =>
    kabiroWrite((context) =>
      context.models.setPersonal(
        context.actorID,
        z.uuid().parse(projectID),
        personalModelInput.parse(input),
      ),
    ),
  );

export const getModelConnections = createServerFn({ method: "POST" })
  .validator((args: never[]) => args)
  .handler(async () => kabiroRead((context) => context.models.catalogue(context.actorID)));

export const getModelConnection = createServerFn({ method: "POST" })
  .validator((args: [connectionID: string]) => args)
  .handler(async ({ data: [connectionID] }) =>
    kabiroRead((context) =>
      context.models.connection(context.actorID, z.uuid().parse(connectionID)),
    ),
  );

export const saveModelConnection = createServerFn({ method: "POST" })
  .validator((args: [input: z.input<typeof modelConnectionWrite>]) => args)
  .handler(async ({ data: [input] }) =>
    kabiroFreshWrite((context) =>
      context.models.saveConnection(context.actorID, modelConnectionWrite.parse(input)),
    ),
  );

export const adoptDeploymentModelConnection = createServerFn({ method: "POST" })
  .validator(
    (
      args: [
        input: {
          role: "planning" | "build";
          commandID: string;
          version: number;
        },
      ],
    ) => args,
  )
  .handler(async ({ data: [input] }) =>
    kabiroWrite((context) =>
      context.models.adoptDeployment(
        context.actorID,
        z
          .object({
            role: z.enum(["planning", "build"]),
            commandID: z.uuid(),
            version: z.number().int().nonnegative(),
          })
          .strict()
          .parse(input),
      ),
    ),
  );

export const selectModelRole = createServerFn({ method: "POST" })
  .validator((args: [input: z.input<typeof modelRoleConnectionInput>]) => args)
  .handler(async ({ data: [input] }) =>
    kabiroWrite((context) =>
      context.models.selectRole(
        context.actorID,
        modelRoleConnectionInput.parse(input),
        context.signal,
      ),
    ),
  );

registerSharedReads(getModelSettings, getProjectModels, getModelConnections, getModelConnection);
