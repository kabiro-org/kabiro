import { createServerFn } from "@tanstack/solid-start";
import { z } from "zod";
import { deployTargetProvider } from "#domain/project/deploy-targets";
import { kabiroRead, kabiroWrite } from "./context";

const positionsSchema = z.record(
  z.string().min(1).max(160),
  z.object({
    x: z.number().finite(),
    y: z.number().finite(),
  }),
);

const blueprintComponentSchema = z.object({
  id: z.string().min(1).max(120),
  catalogId: z.string().min(1).max(60),
  kind: z.enum(["service", "agent", "workflow", "datastore", "mcp", "release"]),
  name: z.string().min(1).max(80),
  port: z.number().int().min(1).max(65535).optional(),
  replicas: z.number().int().min(1).max(50).optional(),
  size: z.enum(["small", "medium", "large"]).optional(),
  connectsTo: z.array(z.string().min(1).max(120)).max(30),
});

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

export const saveProjectSystemBlueprint = createServerFn({ method: "POST" })
  .validator(
    (args: [projectID: string, components: z.infer<typeof blueprintComponentSchema>[]]) => args,
  )
  .handler(async ({ data: [projectID, components] }) =>
    kabiroWrite((context) =>
      context.systemTopology.saveBlueprint(
        context.actorID,
        z.uuid().parse(projectID),
        z.array(blueprintComponentSchema).max(60).parse(components),
      ),
    ),
  );

export const syncProjectSystemBlueprint = createServerFn({ method: "POST" })
  .validator(
    (
      args: [
        projectID: string,
        provider: z.infer<typeof deployTargetProvider>,
        workingDir?: string,
      ],
    ) => args,
  )
  .handler(async ({ data: [projectID, provider, workingDir] }) =>
    kabiroWrite((context) =>
      context.systemTopology.syncBlueprintToRepo(
        context.actorID,
        z.uuid().parse(projectID),
        deployTargetProvider.parse(provider),
        workingDir ? z.string().trim().min(1).max(120).parse(workingDir) : "infra",
      ),
    ),
  );
