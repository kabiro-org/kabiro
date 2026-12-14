import type { createDatabase } from "#db/client";
import { createContractRates } from "./contract-rates";
import { exportUsageData } from "./export";
import { createUsagePolicy } from "./policy";

export function createUsageService(database: ReturnType<typeof createDatabase>) {
  const policies = createUsagePolicy(database);
  const rates = createContractRates(database);
  return {
    get: policies.get,
    set: policies.set,
    setMemberCap: policies.setMemberCap,
    status: policies.status,
    export: (actorID: string, raw: unknown) => exportUsageData(database, actorID, raw),
    setRate: rates.set,
    async rates(userID: string) {
      return { rates: await rates.list(userID) };
    },
  };
}
