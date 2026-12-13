import type { createDatabase } from "#db/client";
import { createContractRates } from "./contract-rates";
import { createUsagePolicy } from "./policy";

export function createUsageService(database: ReturnType<typeof createDatabase>) {
  const policies = createUsagePolicy(database);
  const rates = createContractRates(database);
  return {
    get: policies.get,
    set: policies.set,
    setRate: rates.set,
    async rates(userID: string) {
      return { rates: await rates.list(userID) };
    },
  };
}
