import { expect, test } from "bun:test";
import { runtimeIdentity } from "#domain/runtime/identity";
import { substrateFixture } from "../fixtures/substrate";
import { recordUncreatedWorkspaceAttempt } from "../fixtures/uncreated-workspace-attempt";

test("controller fixtures retain a deterministic uncreated native binding and immutable environment without dispatching an Actor", async () => {
  const f = await substrateFixture();
  try {
    const attemptID = await recordUncreatedWorkspaceAttempt(f.database, {
      workspaceID: f.workspaceID,
      generation: 1,
      createdBy: f.userID,
      parentHash: "a".repeat(64),
      childHash: "b".repeat(64),
      connectorURL: "wss://owned.kabiro.invalid/internal/runtime-connect",
    });
    expect(attemptID).toBe(runtimeIdentity(f.workspaceID, 1).attemptID);
    const [saved] = await f.database.client`
      SELECT attempt.state,attempt.atespace,attempt.actor_uid,
        attempt.meta->>'createAttemptedAt' AS attempted_at,(attempt.meta#>>'{environmentIntent,version}')::float8 AS version
      FROM kabiro.runtime_attempt attempt
      WHERE attempt.id=${attemptID} AND attempt.atespace IS NOT NULL AND NULLIF(attempt.meta->'environmentIntent', 'null'::jsonb) IS NOT NULL`;
    expect(saved).toMatchObject({
      state: "ready",
      atespace: `fa-${attemptID.replaceAll("-", "")}`,
      actor_uid: null,
      attempted_at: null,
      version: 0,
    });
    await expect(
      recordUncreatedWorkspaceAttempt(f.database, {
        workspaceID: crypto.randomUUID(),
        generation: 1,
        createdBy: f.userID,
        parentHash: "a".repeat(64),
        childHash: "b".repeat(64),
        connectorURL: "wss://owned.kabiro.invalid/internal/runtime-connect",
      }),
    ).rejects.toThrow("owned database and Workspace");
    expect(
      await f.database
        .client`SELECT id FROM kabiro.runtime_attempt WHERE project_id=${f.projectID}`,
    ).toHaveLength(1);
  } finally {
    await f.dispose();
  }
}, 60_000);
