import { createServerFn } from "@tanstack/solid-start";
import { z } from "zod";
import { createRegisterProjectInput, type RegisterProjectInput } from "#domain/project/project";
import { kabiroRead, kabiroWrite } from "./context";
import { registerSharedReads } from "./shared-reads";

export const getProjects = createServerFn({ method: "POST" })
  .validator((args: never[]) => args)
  .handler(async () => kabiroRead((context) => context.projects.list(context.actorID)));
export const registerProject = createServerFn({ method: "POST" })
  .validator((args: [input: RegisterProjectInput]) => args)
  .handler(async ({ data: [input] }) =>
    kabiroWrite((context) =>
      // Source-origin validation belongs to the service's configured Forgejo.
      context.projects.register(
        context.actorID,
        createRegisterProjectInput().extend({ repositoryUrl: z.url() }).parse(input),
      ),
    ),
  );

registerSharedReads(getProjects);
