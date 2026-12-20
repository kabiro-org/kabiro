import { eq, sql as expression } from "drizzle-orm";
import type { createDatabase } from "#db/client";
import { installationSetting } from "#db/schema";
import { activeRuns } from "../../agents/active-runs";
import { createKeyedQueue } from "../../shared/singleflight";

export { assertInstallationAdmittingIn, assertUntrashedTicketIn } from "../access/authority";

const INSTALLATION_MAINTENANCE_KEY = "maintenance";
const runtimeQueue = createKeyedQueue();

export function withRuntimeSingleflight<T>(key: string, fn: () => Promise<T>): Promise<T> {
  return runtimeQueue.run(key, fn);
}

type Database = ReturnType<typeof createDatabase>;

export async function installationInMaintenance(database: Database): Promise<boolean> {
  const [state] = await database.db
    .select({ state: installationSetting.state })
    .from(installationSetting)
    .where(eq(installationSetting.key, INSTALLATION_MAINTENANCE_KEY));
  if (!state) throw new Error("Installation maintenance state is unavailable");
  return state.state === "enabled";
}

export async function beginInstallationMaintenance(database: Database) {
  await database.db.transaction(async (tx) => {
    const [state] = await tx
      .update(installationSetting)
      .set({
        state: "enabled",
        payload: expression`jsonb_build_object('enabled', true, 'requestedAt', now())`,
        updatedAt: expression`now()`,
      })
      .where(eq(installationSetting.key, INSTALLATION_MAINTENANCE_KEY))
      .returning({ key: installationSetting.key });
    if (!state) throw new Error("Installation maintenance state is unavailable");
    const [work] = await tx.execute<{ active: boolean }>(expression`
      SELECT EXISTS(
        SELECT 1 FROM kabiro.project p
        WHERE p.knowledge_state->'generation'->>'state' IN ('pending','running')
      ) AS active`);
    if (activeRuns.hasAny() || work?.active)
      throw new Error(
        "Finish or explicitly stop active and unresolved work before upgrading. The running installation was not changed.",
      );
  });
}

export async function finishInstallationMaintenance(database: Database) {
  await database.db
    .update(installationSetting)
    .set({
      state: "disabled",
      payload: { enabled: false, requestedAt: null },
      updatedAt: expression`now()`,
    })
    .where(eq(installationSetting.key, INSTALLATION_MAINTENANCE_KEY));
}
