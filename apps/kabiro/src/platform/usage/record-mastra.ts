import type { createDatabase } from "#db/client";
import { createUsageJournal, type MastraUsageSink, type UsageOperation } from "./journal";

export function recordedMastraUsage(
  database: ReturnType<typeof createDatabase>,
  input: Omit<UsageOperation, "engine"> & {
    engine?: UsageOperation["engine"];
  },
): MastraUsageSink {
  const journal = createUsageJournal(database);
  return {
    begin: () =>
      journal.begin({
        ...input,
        engine: input.engine ?? "mastra",
      }),
    record: (value) => journal.record(input.id, value),
    settle: (outcome) => journal.settle(input.id, outcome),
  };
}
