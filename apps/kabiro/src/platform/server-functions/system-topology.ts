import { createServerFn } from "@tanstack/solid-start";
import { z } from "zod";
import { kabiroRead } from "./context";
import { registerSharedReads } from "./shared-reads";

const systemTopologyOptionsSchema = z
  .object({
    includeRepo: z.boolean().optional(),
  })
  .strict()
  .optional();

export const getProjectSystemTopology = createServerFn({ method: "POST" })
  .validator((args: [projectID: string, options?: { includeRepo?: boolean }]) => args)
  .handler(async ({ data: [projectID, options] }) =>
    kabiroRead((context) =>
      context.systemTopology.snapshot(
        context.actorID,
        z.uuid().parse(projectID),
        systemTopologyOptionsSchema.parse(options),
      ),
    ),
  );

registerSharedReads(getProjectSystemTopology);
