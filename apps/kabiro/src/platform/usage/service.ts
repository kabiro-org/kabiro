import type { createDatabase } from "#db/client";
import { createUsagePolicy } from "./policy";

export function createUsageService(database: ReturnType<typeof createDatabase>) {
  const policies = createUsagePolicy(database);
  return {
    get: policies.get,
    set: policies.set,
    status: policies.status,
  };
}
