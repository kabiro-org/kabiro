import { createDatabase } from "#db/client";
import { waitForDatabase } from "#db/wait";
import { beginInstallationMaintenance } from "../../apps/kabiro/src/platform/installation/maintenance";

const database = createDatabase(1);
try {
  await waitForDatabase(database.client);
  const [schema] = await database.client<{ ready: boolean; baseline: boolean }[]>`
    SELECT to_regclass('kabiro.installation_setting') IS NOT NULL
      AND EXISTS(SELECT 1 FROM kabiro.installation_setting WHERE key='maintenance') AS ready,
      to_regclass('kabiro.agent_turn') IS NOT NULL AS baseline`;
  if (!schema?.ready) {
    if (schema?.baseline) {
      const [history] = await database.client<{ exists: boolean }[]>`
        SELECT EXISTS(SELECT 1 FROM kabiro.agent_turn) AS exists`;
      if (history?.exists)
        throw new Error(
          "The existing installation has work but no maintenance gate; upgrade refused",
        );
    }
    console.log(
      "First installation has not admitted application work; initialization may continue",
    );
  } else {
    await beginInstallationMaintenance(database);
    console.log("The installation is fenced for upgrade.");
  }
} finally {
  await database.client.end();
}
