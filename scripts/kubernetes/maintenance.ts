import { createDatabase } from "#db/client";
import { waitForDatabase } from "#db/wait";
import {
  closePersistentSubstrateBridges,
  createPersistentSubstrateControl,
  type SubstrateCall,
} from "#runtime-kubernetes/substrate-control";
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
      const [row] = await sql<
        {
          state: string;
          readyAt: Date | null;
          atespace: string | null;
          actorName: string | null;
          actorUid: string | null;
          deletedAt: Date | null;
          hasCheckpoint: boolean;
        }[]
      >`
        SELECT a.state, a.ready_at AS "readyAt", a.atespace, a.meta->>'actorName' AS "actorName",
          a.actor_uid AS "actorUid", a.deleted_at AS "deletedAt",
          (a.meta->'checkpoint') IS NOT NULL AND jsonb_typeof(a.meta->'checkpoint') = 'object' AS "hasCheckpoint"
        FROM kabiro.runtime_attempt a
        JOIN kabiro.change c ON c.id = a.change_id AND c.runtime_attempt_id = a.id AND c.session_runtime_attempt_id = a.id
        WHERE a.id = ${target.attemptID} AND a.state IN ('paused', 'ready')
          AND c.session_state = 'stopped' AND c.session_stop_pending
          AND (c.meta->>'sessionStopId')::uuid = ${target.stopID}::uuid`;
      if (!row || row.deletedAt || !row.atespace || !row.actorName || !row.actorUid) return false;
      const actor = (await readNative("GetActor", {
        actor: { atespace: row.atespace, name: row.actorName },
      }).catch(() => null)) as { status?: { state?: string } } | null;
      if (!actor?.status?.state) return false;
      return row.state === "ready"
        ? row.readyAt !== null && actor.status.state === "ACTOR_STATE_RUNNING"
        : row.hasCheckpoint && actor.status.state === "ACTOR_STATE_SUSPENDED";
    });
    console.log(
      "The installation is fenced for upgrade. Any retained Coding Stop remains unconfirmed and is not replayed.",
    );
  }
} finally {
  closePersistentSubstrateBridges();
  await database.client.end();
}
