import { expect, test } from "bun:test";
import { z } from "zod";
import type { createDatabase } from "#db/client";
import { runtimeIdentity } from "#runtime-domain/identity";
import { nativeActor, substrateConnection } from "#runtime-kubernetes/substrate-control";
import {
  type requireSubstrateActor,
  substrateTemplateSHA256,
} from "../../apps/kabiro/src/runtime/substrate";
import { boundNativeProvisioningResource } from "../../apps/kabiro/src/runtime/substrate-bound-provisioning";
import { nativeRuntimeFixture } from "../fixtures/native-runtime";
import { readNativeWorkspaceObservation } from "../fixtures/native-workspace-observation";

async function readReleaseNativeTemplate(
  native: {
    call(
      method: string,
      request: Record<string, unknown>,
    ): Promise<Record<string, unknown> | undefined>;
  },
  binding: Awaited<ReturnType<typeof readReleaseNativeBinding>>,
) {
  const space = boundNativeProvisioningResource.parse(
    await native.call("GetAtespace", { atespace: { name: binding.atespace } }),
  );
  const original = await native.call("GetActorTemplate", {
    actorTemplate: { atespace: binding.atespace, name: "runtime" },
  });
  if (!original) throw new Error("Release native template unavailable");
  const template = boundNativeProvisioningResource.parse(original);
  if (
    space.metadata.name !== binding.atespace ||
    space.metadata.uid !== binding.intent.atespaceUID ||
    template.metadata.atespace !== binding.atespace ||
    template.metadata.name !== "runtime" ||
    template.metadata.uid !== binding.intent.templateUID ||
    template.metadata.version !== binding.intent.templateVersion ||
    substrateTemplateSHA256(original) !== binding.intent.templateSHA256
  )
    throw new Error("Release native Atespace/template differs from its frozen original binding");
  return original;
}

async function readReleaseNativeBinding(
  database: ReturnType<typeof createDatabase>,
  projectID: string,
  attemptID: string,
) {
  type Bound = Parameters<typeof requireSubstrateActor>[1];
  const [row] = await database.client<
    Array<
      Bound & {
        id: string;
        projectID: string;
        workspaceID: string | null;
        generation: number;
        state: string;
        stopIntendedAt: string | null;
        deletedAt: string | null;
        rejected: boolean;
      }
    >
  >`
    SELECT attempt.id,attempt.project_id AS "projectID",attempt.workspace_id AS "workspaceID",
      attempt.generation::float8 AS generation,attempt.state,attempt.stop_intended_at::text AS "stopIntendedAt",
      attempt.atespace,attempt.actor_name AS "actorName",attempt.actor_uid AS "actorUID",
      attempt.create_attempted_at::text AS "attemptedAt",attempt.binding_intent AS intent,
      attempt.deleted_at::text AS "deletedAt",attempt.create_rejected AS rejected
    FROM kabiro.runtime_attempt attempt
    WHERE attempt.id=${z.uuid().parse(attemptID)} AND attempt.project_id=${z.uuid().parse(projectID)}`;
  if (!row?.intent || !row.actorUID || !row.attemptedAt || row.rejected)
    throw new Error("Release attempt has no confirmed original native binding");
  const ownerID =
    "workspaceID" in row.intent
      ? row.intent.workspaceID
      : "isolatedID" in row.intent
        ? row.intent.isolatedID
        : row.intent.verificationID;
  if (
    !ownerID ||
    row.intent.projectID !== projectID ||
    row.intent.generation !== row.generation ||
    (row.workspaceID !== null && row.workspaceID !== ownerID) ||
    runtimeIdentity(ownerID, row.generation).attemptID !== attemptID ||
    row.atespace !== `fa-${attemptID.replaceAll("-", "")}` ||
    row.actorName !== `runtime-${attemptID.replaceAll("-", "")}`
  )
    throw new Error("Release native binding differs from its original Attempt/Workspace identity");
  substrateConnection.parse(row.intent.connection);
  return { ...row, actorUID: row.actorUID };
}

test("native fixture evidence reads the saved original Actor binding without worker exec, liveness claims or capabilities", async () => {
  const f = await nativeRuntimeFixture();
  try {
    const runtime = f.controller();
    const started = await runtime.start(f.projectID, f.userID);
    if (!started) throw Error("Owned native fixture was not admitted");
    const selected = {
      attemptID: started.id,
      projectID: f.projectID,
      workspaceID: f.workspaceID,
      actorUID: z.uuid().parse(started.native?.actorUID),
    };
    await f.database.client`UPDATE kabiro.runtime_attempt SET state='ready' WHERE id=${started.id}`;
    const calls = f.calls.length;
    const result = await readNativeWorkspaceObservation(f.database, selected);
    expect(result).toMatchObject({
      ...selected,
      generation: "1",
      scope: "recorded-native-binding",
      coldRestart: true,
      currentLivenessProven: false,
    });
    expect(result.atespace).toBe(`fa-${started.id.replaceAll("-", "")}`);
    expect(JSON.stringify(result)).not.toMatch(
      /token|credential|connection|assignment|bootstrap|kubernetes/i,
    );
    expect(f.calls).toHaveLength(calls);
    const binding = await readReleaseNativeBinding(f.database, f.projectID, started.id);
    expect(binding).toMatchObject({
      id: started.id,
      projectID: f.projectID,
      workspaceID: f.workspaceID,
      generation: 1,
      actorUID: selected.actorUID,
      intent: { connection: f.configuration.connection },
    });
    const resources = f.resources.get(binding.atespace);
    if (!resources) throw Error("Owned native resource scope missing");
    const originalTemplate = resources.get("ActorTemplate");
    if (!originalTemplate) throw Error("Owned frozen native template missing");
    let template = originalTemplate;
    const native = {
      async call(method: string) {
        if (method === "GetAtespace") return resources.get("Atespace");
        if (method === "GetActorTemplate") return template;
        throw Error("Unexpected release native observation");
      },
      async credential() {
        throw Error("Binding proof must not read credentials");
      },
    };
    expect(await readReleaseNativeTemplate(native, binding)).toBe(originalTemplate);
    template = {
      ...originalTemplate,
      metadata: { ...(originalTemplate["metadata"] as object), version: "999" },
    };
    await expect(readReleaseNativeTemplate(native, binding)).rejects.toThrow(
      "frozen original binding",
    );
    await expect(
      readReleaseNativeBinding(f.database, crypto.randomUUID(), started.id),
    ).rejects.toThrow("no confirmed");
    expect(f.calls).toHaveLength(calls);
    for (const field of ["projectID", "workspaceID", "actorUID"] as const)
      await expect(
        readNativeWorkspaceObservation(f.database, { ...selected, [field]: crypto.randomUUID() }),
      ).rejects.toThrow("original saved binding");
    const [saved] = await f.database
      .client`SELECT observation FROM kabiro.runtime_attempt WHERE id=${started.id}`;
    if (!saved) throw Error("Saved native observation missing");
    for (const mutate of [
      (row: ReturnType<typeof nativeActor.parse>) => {
        row.metadata.uid = crypto.randomUUID();
      },
      (row: ReturnType<typeof nativeActor.parse>) => {
        row.actorTemplate.name = "foreign";
      },
      (row: ReturnType<typeof nativeActor.parse>) => {
        row.workerSelector = { matchLabels: {} };
      },
      (row: ReturnType<typeof nativeActor.parse>) => {
        row.status.state = "ACTOR_STATE_SUSPENDED";
      },
      (row: ReturnType<typeof nativeActor.parse>) => {
        row.status.workerAssignment = {
          sandboxRuntime: {
            ...f.configuration.runtime,
            version: {
              schemaVersion: "v1",
              attributes: [{ key: "architecture", value: "foreign" }],
            },
          },
        };
      },
    ]) {
      const observation = nativeActor.parse(structuredClone(saved["observation"]));
      mutate(observation);
      await f.database
        .client`UPDATE kabiro.runtime_attempt SET observation=${JSON.stringify(observation)}::jsonb WHERE id=${started.id}`;
      await expect(readNativeWorkspaceObservation(f.database, selected)).rejects.toThrow(
        "original saved binding",
      );
    }
    await f.database
      .client`UPDATE kabiro.runtime_attempt SET observation=${JSON.stringify(saved["observation"])}::jsonb WHERE id=${started.id}`;
    await f.database
      .client`UPDATE kabiro.runtime_attempt SET state='stopping',stop_intended_at=now() WHERE id=${started.id}`;
    await expect(readNativeWorkspaceObservation(f.database, selected)).rejects.toThrow();
    expect(f.calls).toHaveLength(calls);
  } finally {
    await f.dispose();
  }
}, 60_000);
