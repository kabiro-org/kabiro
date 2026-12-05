import { createServerFn } from "@tanstack/solid-start";
import { kabiroRead } from "./context";
import { registerSharedReads } from "./shared-reads";

export const getBootstrap = createServerFn({ method: "POST" })
  .validator((args: never[]) => args)
  .handler(async () => kabiroRead((context) => context.readBootstrap()));

export const getModelAvailability = createServerFn({ method: "POST" })
  .validator((args: never[]) => args)
  .handler(async () =>
    kabiroRead(async (context) => ({
      modelRelayConfigured: await context.bootstrap.modelAvailability(),
    })),
  );

registerSharedReads(getModelAvailability);
