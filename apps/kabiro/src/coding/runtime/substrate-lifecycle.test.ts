import { describe, expect, test } from "bun:test";
import { resolveActorEgressRules } from "#domain/runtime";
import { fixtureRuntime } from "../../../../../test/fixtures/substrate";
import {
  createNativeActorLifecycle,
  observeWorkspaceCompute,
  observeWorkspaceComputes,
  type WorkspaceActorRow,
} from "./actor-lifecycle";
import { createEnsureWorkspaceReady } from "./demand";
import { executionIdleMS, executionQuietMS, executionReviewMS } from "./idle";
import {
  applyActorEdgeConfiguration,
  applyProjectExecutionPolicy,
  substrateInstallationConfiguration,
} from "./substrate-config";
import { createSubstrateControl, type NativeActor } from "./substrate-control";

test.each([
  ["ACTOR_STATE_RUNNING", "ready"],
  ["ACTOR_STATE_SUSPENDED", "paused"],
  ["ACTOR_STATE_CRASHED", "failed"],
  ["ACTOR_STATE_FAILED", "failed"],
  ["ACTOR_STATE_STOPPED", "stopped"],
])("passive compute uses live %s rather than row existence", async (state, expected) => {
  const row = {
    id: "workspace",
    projectID: "project",
    kind: "personal",
    atespace: "project",
    actorName: "actor",
    createdAt: new Date(),
    updatedAt: new Date(),
  } as WorkspaceActorRow;
  const attempt = await observeWorkspaceCompute(row, {
    getActor: async () => ({ metadata: { uid: "actor" }, status: { state } }) as NativeActor,
  });
  expect(attempt.state).toBe(expected);
});

import { substrateResourceReservation } from "./substrate-template";

test.each([
  ["original", "ready"],
  ["replacement", "unknown"],
  [null, "stopped"],
])("single and batched reads enforce the same Actor identity (%s)", async (uid, state) => {
  const row = {
    id: "workspace",
    projectID: "project",
    kind: "personal",
    atespace: "project",
    actorName: "actor",
    actorUID: "original",
    createdAt: new Date(),
    updatedAt: new Date(),
  } as WorkspaceActorRow;
  const actor = uid
    ? ({
        metadata: { name: "actor", uid },
        status: { state: "ACTOR_STATE_RUNNING" },
      } as NativeActor)
    : null;
  const single = await observeWorkspaceCompute(row, { getActor: async () => actor });
  const batch = await observeWorkspaceComputes([row], {
    listActors: async (_space, options) => {
      expect(options?.timeoutMs).toBe(5_000);
      expect(options?.signal).toBeDefined();
      return actor ? [actor] : [];
    },
  });
  expect([single.state, batch.get(row.id)?.state]).toEqual([state, state]);
  if (uid === "replacement")
    expect([single.native, batch.get(row.id)?.native]).toEqual([undefined, undefined]);
});

test("list observations batch 200 Workspaces by Atespace, including missing and failed Actors", async () => {
  const rows = Array.from(
    { length: 200 },
    (_, i) =>
      ({
        id: `ws-${i}`,
        projectID: "project",
        kind: "ticket",
        atespace: i < 100 ? "first" : "second",
        actorName: `actor-${i}`,
        createdAt: new Date(),
        updatedAt: new Date(),
      }) as WorkspaceActorRow,
  );
  const calls: string[] = [];
  const control = createSubstrateControl(async (method, input, options) => {
    expect(method).toBe("ListActors");
    expect(options?.timeoutMs).toBe(5_000);
    const { atespace } = input as { atespace: string };
    calls.push(atespace);
    return {
      actors: rows
        .filter((r) => r.atespace === atespace && r.id !== "ws-0")
        .map(
          (r) =>
            ({
              metadata: { name: r.actorName, uid: r.id },
              status: { state: r.id === "ws-1" ? "ACTOR_STATE_FAILED" : "ACTOR_STATE_RUNNING" },
            }) as NativeActor,
        ),
    };
  });
  const observed = await observeWorkspaceComputes(rows, control);
  expect(calls.sort()).toEqual(["first", "second"]);
  expect([
    observed.get("ws-0")?.state,
    observed.get("ws-1")?.state,
    observed.get("ws-199")?.state,
  ]).toEqual(["stopped", "failed", "ready"]);
});

test("Actor batch listing follows native pagination without per-Actor lookups", async () => {
  const tokens: string[] = [];
  const control = createSubstrateControl(async (method, request) => {
    expect(method).toBe("ListActors");
    const token = (request as { options: { pageToken: string } }).options.pageToken;
    tokens.push(token);
    return { actors: [], nextPageToken: token ? "" : "next" };
  });
  expect(await control.listActors("project")).toEqual([]);
  expect(tokens).toEqual(["", "next"]);
});

test("passive compute observations pass a short deadline and caller cancellation", async () => {
  const abort = new AbortController();
  const row = {
    id: "workspace",
    projectID: "project",
    kind: "personal",
    atespace: "project",
    actorName: "actor",
    createdAt: new Date(),
    updatedAt: new Date(),
  } as WorkspaceActorRow;
  let options: { signal?: AbortSignal | undefined; timeoutMs?: number | undefined } | undefined;
  const attempt = await observeWorkspaceCompute(
    row,
    {
      getActor: async (_ref, opts) => {
        options = opts;
        return null;
      },
    },
    abort.signal,
  );
  expect(attempt.state).toBe("stopped");
  expect(options?.timeoutMs).toBeLessThanOrEqual(5_000);
  expect(options?.signal).toBeDefined();
  abort.abort();
  expect(options?.signal?.aborted).toBe(true);
  await expect(
    observeWorkspaceCompute(row, { getActor: async () => null }, abort.signal),
  ).rejects.toThrow();
});

test("cancelling an in-flight passive observation aborts Substrate and rejects the read", async () => {
  const row = {
    id: "workspace",
    projectID: "project",
    kind: "personal",
    atespace: "project",
    actorName: "actor",
    createdAt: new Date(),
    updatedAt: new Date(),
  } as WorkspaceActorRow;
  const entered = Promise.withResolvers<void>();
  const abort = new AbortController();
  const reading = observeWorkspaceCompute(
    row,
    {
      getActor: async (_ref, options) =>
        new Promise((_, reject) => {
          options?.signal?.addEventListener("abort", () => reject(options.signal?.reason), {
            once: true,
          });
          entered.resolve();
        }),
    },
    abort.signal,
  );
  await entered.promise;
  abort.abort(new Error("Caller cancelled"));
  await expect(reading).rejects.toThrow("Caller cancelled");
});

const EDITOR_PRINCIPAL = "user:system:serviceaccount:owned:kabiro-control";

test.each(["starting", "ready", "paused"])(
  "explicit Source demand reattaches %s compute without waiting for App health",
  async (state) => {
    let connected = false;
    let attachments = 0;
    const runtime = {
      get: async () => ({ state }),
      resumeForSource: async () => {
        attachments++;
        connected = true;
      },
      start: async () => {
        throw new Error("Must retain the Actor");
      },
      startPersisted: async () => {
        throw new Error("Must retain the Actor");
      },
    } as unknown as Parameters<typeof createEnsureWorkspaceReady>[2];
    const ensure = createEnsureWorkspaceReady(
      {} as Parameters<typeof createEnsureWorkspaceReady>[0],
      { ready: () => false, sourceConnected: () => connected },
      runtime,
    );
    const authorized = { attemptID: "workspace", projectID: "project" } as NonNullable<
      NonNullable<Parameters<typeof ensure>[2]>["authorized"]
    >;
    expect(await ensure("workspace", "user", { sourceOnly: true, authorized })).toBe("workspace");
    expect(attachments).toBe(1);
  },
);

test.each(["starting", "ready", "paused"])(
  "retained Source demand avoids a passive native observation before %s activation",
  async (state) => {
    let connected = false;
    const runtime = {
      get: async () => {
        throw new Error("Redundant native observation");
      },
      resumeForSource: async () => {
        connected = true;
        return { state };
      },
    } as unknown as Parameters<typeof createEnsureWorkspaceReady>[2];
    const ensure = createEnsureWorkspaceReady(
      {} as Parameters<typeof createEnsureWorkspaceReady>[0],
      { ready: () => false, sourceConnected: () => connected },
      runtime,
    );
    const authorized = { attemptID: "workspace", attemptReadable: true } as NonNullable<
      NonNullable<Parameters<typeof ensure>[2]>["authorized"]
    >;
    expect(await ensure("workspace", "user", { sourceOnly: true, authorized })).toBe("workspace");
  },
);

test.each(["original", "replacement"])(
  "native resume uses its returned Actor and enforces retained identity (%s)",
  async (uid) => {
    const control = createSubstrateControl(async (method) => {
      expect(method).toBe("ResumeActor");
      return { actor: { metadata: { uid }, status: { state: "ACTOR_STATE_RUNNING" } } };
    });
    const native = createNativeActorLifecycle(
      control,
      control,
      {} as Parameters<typeof createNativeActorLifecycle>[2],
    );
    const result = native.activate({ atespace: "project", name: "actor" }, {
      metadata: { uid: "original" },
      status: { state: "ACTOR_STATE_SUSPENDED" },
    } as NativeActor);
    if (uid === "replacement") await expect(result).rejects.toThrow("original native Actor");
    else expect((await result).metadata.uid).toBe("original");
  },
);
const WORKLOAD_IMAGE = `registry.test/native@sha256:${"a".repeat(64)}`;

describe("Substrate configuration, tier clamping, egress, and idle defaults", () => {
  test("derives Pod edge defaults, clamps compute tiers, resolves egress rules, and sets idle bounds", () => {
    const derived = substrateInstallationConfiguration(
      applyActorEdgeConfiguration(
        {
          profile: "microvm-default",
          runtime: fixtureRuntime,
          workerSelector: { pool: "default" },
          egressHosts: [],
        },
        {
          KABIRO_NAMESPACE: "kabiro",
          KABIRO_SERVICE_ACCOUNT: "kabiro",
          KABIRO_ACTOR_CONNECTOR_URL: "https://kabiro.example/internal/runtime-ready",
          KABIRO_RUNTIME_ARTIFACTS: JSON.stringify({ "runtime-host": WORKLOAD_IMAGE }),
        },
      ),
    );
    expect(derived).toMatchObject({
      editorPrincipal: "user:system:serviceaccount:kabiro:kabiro",
      workloadImage: WORKLOAD_IMAGE,
      egressHosts: ["kabiro.example"],
    });

    const conn = { bridge: "/b", endpoint: "127.0.0.1:1", caFile: "/c", tokenFile: "/t" };
    const base = substrateInstallationConfiguration({
      connection: conn,
      provisioner: conn,
      editorPrincipal: EDITOR_PRINCIPAL,
      connectorURL: "https://kabiro.test/internal/runtime-ready",
      workloadImage: WORKLOAD_IMAGE,
      profile: "p1",
      runtime: fixtureRuntime,
      workerSelector: { k: "v" },
      egressHosts: ["kabiro.test"],
    });
    expect([base.resources, substrateResourceReservation({})]).toEqual([
      { cpuMilli: 1000, memoryMiB: 1536 },
      { cpuMilli: 1000, memoryMiB: 1536 },
    ]);
    const tiered = applyProjectExecutionPolicy(
      base,
      { computeTier: "small", egressHosts: ["extra.test"] },
      { applyTier: true },
    );
    expect([
      (tiered.resources?.memoryMiB ?? Infinity) <= 2048,
      tiered.egressHosts.includes("extra.test"),
      resolveActorEgressRules({ connectorHost: "kabiro.test", connectorPort: 443, isolated: false })
        .length > 0,
    ]).toEqual([true, true, true]);
    expect([executionIdleMS({}), executionQuietMS({}), executionReviewMS({})]).toEqual([
      15 * 60_000,
      5 * 60_000,
      10 * 60_000,
    ]);
  });
});
