import { createServerFn } from "@tanstack/solid-start";
import { z } from "zod";
import { externalAccessInput, publishRelease } from "#domain/project/release";
import { kabiroFreshWrite, kabiroRead, kabiroWrite } from "./context";
import { registerSharedReads } from "./shared-reads";

export const getProjectReleases = createServerFn({ method: "POST" })
  .validator((args: [projectID: string]) => args)
  .handler(async ({ data: [projectID] }) =>
    kabiroRead((context) => context.releases.view(context.actorID, z.uuid().parse(projectID))),
  );
export const publishProjectRelease = createServerFn({ method: "POST" })
  .validator((args: [projectID: string, input: z.input<typeof publishRelease>]) => args)
  .handler(async ({ data: [projectID, input] }) =>
    kabiroWrite((context) =>
      context.releases.publish(
        context.actorID,
        z.uuid().parse(projectID),
        publishRelease.parse(input),
      ),
    ),
  );
export const reconcileProjectRelease = createServerFn({ method: "POST" })
  .validator((args: [projectID: string, id: string]) => args)
  .handler(async ({ data: [projectID, id] }) =>
    kabiroWrite((context) =>
      context.releases.reconcile(context.actorID, z.uuid().parse(projectID), z.uuid().parse(id)),
    ),
  );
export const createReleaseAccess = createServerFn({ method: "POST" })
  .validator((args: [projectID: string, input: z.input<typeof externalAccessInput>]) => args)
  .handler(async ({ data: [projectID, input] }) =>
    kabiroFreshWrite((context) =>
      context.releases.createAccess(
        context.actorID,
        z.uuid().parse(projectID),
        externalAccessInput.parse(input),
      ),
    ),
  );
export const revokeReleaseAccess = createServerFn({ method: "POST" })
  .validator((args: [projectID: string, id: string]) => args)
  .handler(async ({ data: [projectID, id] }) =>
    kabiroFreshWrite((context) =>
      context.releases.revokeAccess(context.actorID, z.uuid().parse(projectID), z.uuid().parse(id)),
    ),
  );
export const rotateReleaseAccess = createServerFn({ method: "POST" })
  .validator((args: [projectID: string, id: string, commandID: string]) => args)
  .handler(async ({ data: [projectID, id, commandID] }) =>
    kabiroFreshWrite((context) =>
      context.releases.rotateAccess(
        context.actorID,
        z.uuid().parse(projectID),
        z.uuid().parse(id),
        z.uuid().parse(commandID),
      ),
    ),
  );
export const endProjectPublication = createServerFn({ method: "POST" })
  .validator((args: [projectID: string, id: string]) => args)
  .handler(async ({ data: [projectID, id] }) =>
    kabiroWrite((context) =>
      context.releases.end(context.actorID, z.uuid().parse(projectID), z.uuid().parse(id)),
    ),
  );

registerSharedReads(getProjectReleases);
