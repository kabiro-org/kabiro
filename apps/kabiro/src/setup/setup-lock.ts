import { type createDatabase, withTryAdvisoryLock } from "#db/client";

type Database = ReturnType<typeof createDatabase>;

// A session lock must live across external I/O or inference without occupying
// the application pool used by authorization, usage and ordinary requests.
export async function withSetupCoordinationLock(
  database: Database,
  lockKey: string,
  work: () => Promise<void>,
): Promise<void> {
  await withTryAdvisoryLock(database, lockKey, () => work());
}
