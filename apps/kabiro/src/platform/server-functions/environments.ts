import { createServerFn } from "@tanstack/solid-start";
import { z } from "zod";
import {
  environmentWrite,
  type ProjectEnvironment,
  projectEnvironment,
} from "#domain/project/environment";
import { kabiroFreshWrite, kabiroRead, kabiroWrite } from "./context";
import { registerSharedReads } from "./shared-reads";

export const getEnvironment = createServerFn({ method: "POST" })
  .validator((args: [projectID: string, environment: ProjectEnvironment]) => args)
  .handler(async ({ data: [projectID, environment] }) =>
    kabiroRead((context) =>
      context.environments.get(
        z.uuid().parse(projectID),
        context.actorID,
        projectEnvironment.parse(environment),
      ),
    ),
  );

export const saveEnvironment = createServerFn({ method: "POST" })
  .validator(
    (
      args: [
        projectID: string,
        environment: ProjectEnvironment,
        input: z.input<typeof environmentWrite>,
      ],
    ) => args,
  )
  .handler(async ({ data: [projectID, environment, input] }) =>
    kabiroFreshWrite((context) =>
      context.environments.save(
        z.uuid().parse(projectID),
        context.actorID,
        projectEnvironment.parse(environment),
        environmentWrite
          .refine(
            (value) => new TextEncoder().encode(JSON.stringify(value)).byteLength <= 2_097_152,
            {
              message: "Environment settings are too large",
            },
          )
          .parse(input),
      ),
    ),
  );

export const discardEnvironmentSave = createServerFn({ method: "POST" })
  .validator(
    (args: [projectID: string, environment: ProjectEnvironment, commandID: string]) => args,
  )
  .handler(async ({ data: [projectID, environment, commandID] }) =>
    kabiroWrite((context) =>
      context.environments.discard(
        z.uuid().parse(projectID),
        context.actorID,
        projectEnvironment.parse(environment),
        z.uuid().parse(commandID),
      ),
    ),
  );

registerSharedReads(getEnvironment);
