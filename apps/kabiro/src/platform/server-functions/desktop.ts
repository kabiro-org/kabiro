import { createServerFn } from "@tanstack/solid-start";
import { z } from "zod";
import { desktopStateSchema } from "../../app/preferences/contracts";
import { kabiroRead, kabiroWrite } from "./context";
import { registerSharedReads } from "./shared-reads";

export const getDesktopState = createServerFn({ method: "POST" })
  .validator((args: [projectID: string]) => args)
  .handler(async ({ data: [projectID] }) =>
    kabiroRead((context) => context.desktopState.get(context.actorID, z.uuid().parse(projectID))),
  );

export const saveDesktopState = createServerFn({ method: "POST" })
  .validator((args: [projectID: string, input: z.input<typeof desktopStateSchema>]) => args)
  .handler(async ({ data: [projectID, input] }) =>
    kabiroWrite((context) =>
      context.desktopState.save(
        context.actorID,
        z.uuid().parse(projectID),
        desktopStateSchema.parse(input),
      ),
    ),
  );

registerSharedReads(getDesktopState);
