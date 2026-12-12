import { kabiroSigningSecret } from "#auth/signing-secret";
import { createDatabase } from "#db/client";
import { waitForDatabase } from "#db/wait";
import {
  closePersistentSubstrateBridges,
  createPersistentSubstrateControl,
  type SubstrateCall,
} from "#runtime-kubernetes/substrate-control";
import { RuntimeHub } from "../../apps/kabiro/src/coding/runtime/hub";
import { createSubstrateWorkspaces } from "../../apps/kabiro/src/coding/runtime/substrate-workspaces";
import { beginInstallationMaintenance } from "../../apps/kabiro/src/platform/installation/maintenance";
import { requireNativeInstallation } from "../kabiro/native-installation";

const database = createDatabase(1);
try {
  await waitForDatabase(database.client);
  const [schema] = await database.client<{ ready: boolean; baseline: boolean }[]>`
    SELECT to_regclass('kabiro.installation_setting') IS NOT NULL
      AND EXISTS(SELECT 1 FROM kabiro.installation_setting WHERE key='maintenance') AS ready,
      to_regclass('kabiro.agent_turn') IS NOT NULL AS baseline`;
  if (!schema?.ready) {
    // Helm also runs pre-upgrade hooks when explicitly retrying a failed first
    // install. No application can start before the maintenance migration.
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
    await beginInstallationMaintenance(database, async (sql, target) => {
      const namespace = process.env["KABIRO_NAMESPACE"];
      const serviceAccount = process.env["KABIRO_SERVICE_ACCOUNT"];
      if (!namespace || !serviceAccount)
        throw new Error("Retained Stop maintenance requires its original native Editor identity");
      const configuration = requireNativeInstallation(process.env, {
        editorPrincipal: `user:system:serviceaccount:${namespace}:${serviceAccount}`,
      });
      const native = createPersistentSubstrateControl(configuration.connection);
      const readNative: SubstrateCall = (method, request) => {
        if (!["GetAtespace", "GetActorTemplate", "GetActor"].includes(method))
          throw new Error("Maintenance cannot dispatch native mutations");
        return native(method, request);
      };
      const hub = new RuntimeHub(async () => {});
      const owner = createSubstrateWorkspaces(
        database,
        hub,
        kabiroSigningSecret(),
        { ...configuration, projectID: target.projectID },
        readNative,
        async () => {
          throw new Error("Maintenance has no native Owner authority");
        },
        undefined,
      );
      const execution = await owner.forAttempt(target.attemptID, sql);
      return (await execution?.stoppedWorkRetainedIn(sql, target.stopID)) ?? false;
    });
    console.log(
      "The installation is fenced for upgrade. Any retained Coding Stop remains unconfirmed and is not replayed.",
    );
  }
} finally {
  closePersistentSubstrateBridges();
  await database.client.end();
}
