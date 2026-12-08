import { createServerFn } from "@tanstack/solid-start";
import { z } from "zod";
import { kabiroRead } from "./context";
import { registerSharedReads } from "./shared-reads";

export const getProjectSystemTopology = createServerFn({ method: "POST" })
  .validator((args: [projectID: string]) => args)
  .handler(async ({ data: [projectID] }) =>
    kabiroRead((context) =>
      context.systemTopology.snapshot(context.actorID, z.uuid().parse(projectID)),
    ),
  );

registerSharedReads(getProjectSystemTopology);
