import { createServerFn } from "@tanstack/solid-start";
import { z } from "zod";
import { kabiroRead, kabiroWrite } from "./context";

const positionsSchema = z.record(
  z.string().min(1).max(160),
  z.object({
    x: z.number().finite(),
    y: z.number().finite(),
  }),
);

export const getProjectSystemTopology = createServerFn({ method: "POST" })
  .validator((args: [projectID: string]) => args)
  .handler(async ({ data: [projectID] }) =>
    kabiroRead((context) =>
      context.systemTopology.snapshot(context.actorID, z.uuid().parse(projectID)),
    ),
  );

export const saveProjectSystemLayout = createServerFn({ method: "POST" })
  .validator(
    (args: [projectID: string, positions: Record<string, { x: number; y: number }>]) => args,
  )
  .handler(async ({ data: [projectID, positions] }) =>
    kabiroWrite((context) =>
      context.systemTopology.saveLayout(
        context.actorID,
        z.uuid().parse(projectID),
        positionsSchema.parse(positions),
      ),
    ),
  );
