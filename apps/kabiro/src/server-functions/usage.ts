import { createServerFn } from "@tanstack/solid-start";
import { z } from "zod";
import { executionPolicyCommand } from "#domain/conversation/execution-policy";
import { currentComputeView, usageSettingsView } from "#domain/conversation/usage-view";
import { contractRateCommand } from "../usage/contract-rates";
import { kabiroFreshWrite, kabiroRead } from "./context";
import { registerSharedReads } from "./shared-reads";

export const getUsage = createServerFn({ method: "POST" })
  .validator((args: [projectID: string | null]) => args)
  .handler(async ({ data: [projectID] }) =>
    kabiroRead(async (context) =>
      usageSettingsView.parse(
        await context.usage.get(context.actorID, z.uuid().nullable().parse(projectID)),
      ),
    ),
  );

export const getCurrentCompute = createServerFn({ method: "POST" })
  .validator((args: [projectID: string | null]) => args)
  .handler(async ({ data: [projectID] }) =>
    kabiroRead(async (context) =>
      currentComputeView.parse(
        await context.usage.compute(context.actorID, z.uuid().nullable().parse(projectID)),
      ),
    ),
  );

export const saveUsage = createServerFn({ method: "POST" })
  .validator(
    (args: [projectID: string | null, input: z.input<typeof executionPolicyCommand>]) => args,
  )
  .handler(async ({ data: [projectID, input] }) =>
    kabiroFreshWrite(async (context) => {
      await context.usage.set(
        context.actorID,
        z.uuid().nullable().parse(projectID),
        executionPolicyCommand.parse(input),
      );
    }),
  );

export const getContractPrices = createServerFn({ method: "POST" })
  .validator((args: never[]) => args)
  .handler(async () => kabiroRead((context) => context.usage.rates(context.actorID)));

export const saveContractPrices = createServerFn({ method: "POST" })
  .validator((args: [input: z.input<typeof contractRateCommand>]) => args)
  .handler(async ({ data: [input] }) =>
    kabiroFreshWrite(async (context) => {
      await context.usage.setRate(context.actorID, contractRateCommand.parse(input));
    }),
  );

registerSharedReads(getUsage, getCurrentCompute, getContractPrices);
