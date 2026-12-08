import { createServerFn } from "@tanstack/solid-start";
import { z } from "zod";
import {
  repositoryMirrorCommand,
  repositoryMirrorCreate,
  repositoryMirrorRemove,
} from "#domain/project/repository-mirror";
import { kabiroFreshWrite, kabiroRead } from "./context";
import { registerSharedReads } from "./shared-reads";

export const getRepositoryMirrorProjects = createServerFn({ method: "POST" })
  .validator((args: never[]) => args)
  .handler(async () =>
    kabiroRead((context) => context.repositoryMirrors.projects(context.actorID)),
  );
export const getRepositoryMirrors = createServerFn({ method: "POST" })
  .validator((args: [projectID: string]) => args)
  .handler(async ({ data: [projectID] }) =>
    kabiroRead((context) =>
      context.repositoryMirrors.get(context.actorID, z.uuid().parse(projectID)),
    ),
  );
export const createRepositoryMirror = createServerFn({ method: "POST" })
  .validator((args: [projectID: string, input: z.input<typeof repositoryMirrorCreate>]) => args)
  .handler(async ({ data: [projectID, input] }) =>
    kabiroFreshWrite((context) =>
      context.repositoryMirrors.create(
        context.actorID,
        z.uuid().parse(projectID),
        repositoryMirrorCreate.parse(input),
      ),
    ),
  );
export const removeRepositoryMirror = createServerFn({ method: "POST" })
  .validator((args: [projectID: string, input: z.input<typeof repositoryMirrorRemove>]) => args)
  .handler(async ({ data: [projectID, input] }) =>
    kabiroFreshWrite((context) =>
      context.repositoryMirrors.remove(
        context.actorID,
        z.uuid().parse(projectID),
        repositoryMirrorRemove.parse(input),
      ),
    ),
  );
export const syncRepositoryMirrors = createServerFn({ method: "POST" })
  .validator((args: [projectID: string, input: z.input<typeof repositoryMirrorCommand>]) => args)
  .handler(async ({ data: [projectID, input] }) =>
    kabiroFreshWrite((context) =>
      context.repositoryMirrors.sync(
        context.actorID,
        z.uuid().parse(projectID),
        repositoryMirrorCommand.parse(input).commandID,
      ),
    ),
  );
export const acknowledgeRepositoryMirrorOperation = createServerFn({ method: "POST" })
  .validator((args: [projectID: string, input: z.input<typeof repositoryMirrorCommand>]) => args)
  .handler(async ({ data: [projectID, input] }) =>
    kabiroFreshWrite((context) =>
      context.repositoryMirrors.acknowledge(
        context.actorID,
        z.uuid().parse(projectID),
        repositoryMirrorCommand.parse(input).commandID,
      ),
    ),
  );

registerSharedReads(getRepositoryMirrorProjects, getRepositoryMirrors);
