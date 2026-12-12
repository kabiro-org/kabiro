import { and, asc, eq, isNotNull, isNull, sql as query } from "drizzle-orm";
import { z } from "zod";
import type { createDatabase } from "#db/client";
import { runtimeAttempt } from "#db/schema";
import { currentComputeView, usageRate, usageSettingsView } from "#domain/usage";
import { createAccessController } from "../access/api";
import { createContractRates } from "./contract-rates";
import { createUsagePolicy } from "./policy";

const rateRowSchema = z.object({
  provider: z.string(),
  model: z.string(),
  version: z.number(),
  rate: usageRate.nullable(),
});

export function createUsageService(
  database: ReturnType<typeof createDatabase>,
  providedAccess?: Pick<
    ReturnType<typeof createAccessController>,
    "requireProject" | "requireSystemManager"
  >,
) {
  const policies = createUsagePolicy(database);
  const rates = createContractRates(database);
  const access = providedAccess ?? createAccessController(database);
  return {
    async get(userID: string, projectID: string | null) {
      return usageSettingsView.parse(await policies.get(userID, projectID));
    },
    set: policies.set,
    setRate: rates.set,
    async rates(userID: string) {
      return { rates: z.array(rateRowSchema).parse(await rates.list(userID)) };
    },
    async compute(userID: string, projectID: string | null) {
      if (projectID) await access.requireProject(userID, projectID);
      else await access.requireSystemManager(userID);
      const attempts = await database.db
        .select({
          id: runtimeAttempt.id,
          createdAt: runtimeAttempt.createdAt,
          kind: runtimeAttempt.isolatedKind,
        })
        .from(runtimeAttempt)
        .where(
          and(
            isNotNull(runtimeAttempt.atespace),
            isNull(runtimeAttempt.deletedAt),
            query`NOT COALESCE((${runtimeAttempt.meta}->>'createRejected')::boolean, false)`,
            projectID === null ? undefined : eq(runtimeAttempt.projectId, projectID),
          ),
        )
        .orderBy(asc(runtimeAttempt.createdAt))
        .limit(64);
      // Actor-level limits are allocations, not measured consumption. The
      // pinned API does not return per-Actor CPU/RAM samples. Never substitute
      // a shared Worker Pod's aggregate or report missing data as zero.
      return currentComputeView.parse({
        hasMore: attempts.length > 16,
        observations: attempts.slice(0, 16).map((attempt) => ({
          id: attempt.id,
          kind: attempt.kind ?? "development",
          startedAt: new Date(attempt.createdAt).toISOString(),
          status: "unavailable",
          timestamp: null,
          cpuMilli: null,
          memoryMiB: null,
        })),
      });
    },
  };
}
