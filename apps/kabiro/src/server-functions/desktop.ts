import { createServerFn } from "@tanstack/solid-start";
import { z } from "zod";
import { desktopStateInput } from "../preferences/contracts";
import { kabiroRead, kabiroWrite } from "./context";
import { registerSharedReads } from "./shared-reads";

export const getDesktopState = createServerFn({ method: "POST" })
  .validator((args: [projectID: string]) => args)
  .handler(async ({ data: [projectID] }) =>
    kabiroRead((context) => context.desktopState.get(context.actorID, z.uuid().parse(projectID))),
  );

export const saveDesktopState = createServerFn({ method: "POST" })
  .validator((args: [projectID: string, input: z.input<typeof desktopStateInput>]) => args)
  .handler(async ({ data: [projectID, input] }) =>
    kabiroWrite((context) =>
      context.desktopState.save(
        context.actorID,
        z.uuid().parse(projectID),
        desktopStateInput.parse(input),
      ),
    ),
  );

registerSharedReads(getDesktopState);
