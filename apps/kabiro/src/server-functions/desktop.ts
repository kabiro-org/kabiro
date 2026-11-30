import { createServerFn } from "@tanstack/solid-start";
import { z } from "zod";
import { desktopStateInput } from "../preferences/contracts";
import { factoryFunction, factoryFunctionContext } from "./context";
import { registerSharedReads } from "./shared-reads";

export const getDesktopState = createServerFn({ method: "POST" })
  .validator((args: [projectID: string]) => args)
  .handler(async ({ data: [projectID] }) =>
    factoryFunction(async () => {
      const id = z.uuid().parse(projectID);
      const context = factoryFunctionContext();
      return context.desktopState.get(context.actorID, id);
    }),
  );

export const saveDesktopState = createServerFn({ method: "POST" })
  .validator((args: [projectID: string, input: z.input<typeof desktopStateInput>]) => args)
  .handler(async ({ data: [projectID, input] }) =>
    factoryFunction(async () => {
      const id = z.uuid().parse(projectID);
      const state = desktopStateInput.parse(input);
      const context = factoryFunctionContext();
      await context.beforeWrite(false);
      return context.desktopState.save(context.actorID, id, state);
    }),
  );

registerSharedReads(getDesktopState);
