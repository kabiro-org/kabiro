import { z } from "zod";
import type { createDatabase } from "#db/client";
import { usageRate, usageSettingsView } from "#domain/usage";
import { createContractRates } from "./contract-rates";
import { createUsagePolicy } from "./policy";

const rateRowSchema = z.object({
  provider: z.string(),
  model: z.string(),
  version: z.number(),
  rate: usageRate.nullable(),
});

export function createUsageService(database: ReturnType<typeof createDatabase>) {
  const policies = createUsagePolicy(database);
  const rates = createContractRates(database);
  return {
    async get(userID: string, projectID: string | null) {
      return usageSettingsView.parse(await policies.get(userID, projectID));
    },
    set: policies.set,
    setRate: rates.set,
    async rates(userID: string) {
      return { rates: z.array(rateRowSchema).parse(await rates.list(userID)) };
    },
  };
}
