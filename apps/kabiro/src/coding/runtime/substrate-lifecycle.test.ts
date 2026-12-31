import { describe, expect, test } from "bun:test";
import { resolveActorEgressRules, runtimeWorkImageToken } from "#domain/runtime";
import { compareSystemContractDrift, type SystemContract } from "#domain/system-contract";
import { createWorkImageExecutor } from "./work-image-executor";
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
import {
  closePersistentSubstrateBridges,
  createSubstrateControl,
  type NativeActor,
  SubstrateRPCError,
} from "./substrate-control";
import { createLiveTTLCache } from "../../shared/singleflight";
import { chmod, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { withTempDir } from "../../../../../test/fixtures/integration-helpers";

test.each([false, true])("bridge close awaits exit (ignore TERM: %s)", async (ignore) => {
  await withTempDir("kabiro-bridge-close-", async (root) => {
    const binary = join(root, "bridge");
    await writeFile(
      binary,
      `#!${process.execPath}
const socket = process.argv[2];
if (${ignore}) process.on("SIGTERM", () => {});
Bun.serve({ unix: socket, fetch: () => Response.json({ result: { pid: process.pid, socket } }) });
console.log("ready");
`,
    );
    await chmod(binary, 0o755);
    const control = createSubstrateControl({
      bridge: binary,
      endpoint: "local",
      caFile: "",
      tokenFile: "",
    });
    const result = (await control.call("Observe", {})) as { pid: number; socket: string };
    try {
      expect(existsSync(result.socket)).toBe(true);
      await Promise.all([closePersistentSubstrateBridges(), closePersistentSubstrateBridges()]);
      expect(() => process.kill(result.pid, 0)).toThrow();
      expect(existsSync(result.socket)).toBe(false);
    } finally {
      await closePersistentSubstrateBridges();
    }
  });
});

test.each([2, 3])("TTL cache at capacity %s evicts only the oldest entry", async (capacity) => {
  const cache = createLiveTTLCache<number>(capacity);
  const loaded: string[] = [];
  const get = (key: string, ttl = 60_000) =>
    cache.get(key, ttl, async () => {
      loaded.push(key);
      return loaded.length;
    });
  for (let i = 0; i < capacity; i++) await get(String(i));
  await get("new");
  for (let i = 1; i < capacity; i++) await get(String(i));
  expect(loaded).toEqual([...Array.from({ length: capacity }, (_, i) => String(i)), "new"]);
  await get("0");
  expect(loaded.at(-1)).toBe("0");
});

test.each([2, 3])(
  "refreshing an existing TTL key at capacity %s does not evict unrelated entries",
  async (capacity) => {
    const cache = createLiveTTLCache<number>(capacity);
    let loaded = 0;
    const get = (key: string, ttl = 60_000) => cache.get(key, ttl, async () => ++loaded);
    for (let i = 0; i < capacity; i++) await get(String(i));
    await get("0", 0);
    for (let i = 1; i < capacity; i++) await get(String(i));
    expect(loaded).toBe(capacity + 1);
  },
);

test.each([
  ["missing", 0, false, false],
  ["success", 3, false, true],
  ["success", 4, false, false],
  ["missing", 0, true, false],
  ["failed", 0, false, false],
  ["aborted", 0, false, false],
] as const)(
  "Kaniko %s with %s transient errors and cleanupFailure=%s",
  async (state, errors, cleanupFailure, succeeds) => {
    const child = Bun.spawn(
      [
        process.execPath,
        "--no-env-file",
        "-e",
        `
    import assert from "node:assert/strict";
    import { mock } from "bun:test";
    import { SubstrateRPCError } from ${JSON.stringify(new URL("./substrate-control.ts", import.meta.url).pathname)};
    import { waitForRuntimeCondition } from ${JSON.stringify(new URL("./demand.ts", import.meta.url).pathname)};
    const actualWait = waitForRuntimeCondition;
    import { renderKanikoBuildActorTemplate } from ${JSON.stringify(new URL("../../platform/setup/work-image.ts", import.meta.url).pathname)};
    const calls = [], waits = [], reports = [];
    let observations = 0, released = 0, tracked = 0;
    const actor = { metadata: { name: "build", uid: "uid" }, status: { state: "ACTOR_STATE_RUNNING" } };
    const abort = new AbortController();
    const control = {
      async getActor() {
        calls.push("get"); observations++;
        if (observations <= ${errors}) throw new SubstrateRPCError("Unavailable", "transient");
        if (${JSON.stringify(state)} === "missing") return null;
        return { ...actor, status: { state: ${JSON.stringify(state === "failed" ? "ACTOR_STATE_FAILED" : "ACTOR_STATE_SUCCEEDED")} } };
      },
      async ensureActorEgressPolicy() { calls.push("egress"); },
      async resumeActor() { calls.push("resume"); return actor; },
      async deleteActor() { calls.push("delete-actor"); await Promise.resolve(); calls.push("actor-deleted"); if (${cleanupFailure}) throw Error("cleanup"); },
      async deleteActorTemplate() { calls.push("delete-template"); },
    };
    mock.module(${JSON.stringify(new URL("./substrate-config.ts", import.meta.url).pathname)}, () => ({
      configuredSubstrateInstallation: () => ({ connection: {}, provisioner: {}, workerSelector: {}, connectorURL: "https://kabiro.example", egressHosts: [] }),
      cachedPersistentControl: () => control,
      projectAtespaceName: id => "proj-" + id,
      applyProjectExecutionPolicy: (_base, policy, options) => { assert.equal(options.applyTier, true); return { resources: { cpuMilli: 500, memoryMiB: 512 } }; },
      trackNativeOperation: p => { tracked++; return p; },
    }));
    mock.module(${JSON.stringify(new URL("./actor-lifecycle.ts", import.meta.url).pathname)}, () => ({
      createNativeActorLifecycle: () => ({ async create(_ref, template) { calls.push("create"); assert.equal(template.resources.limits.cpuMillicores, "4000"); assert.equal(template.resources.limits.memoryBytes, String(4096 * 1024 ** 2)); if (${JSON.stringify(state)} === "aborted") abort.abort(); return actor; } }),
    }));
    mock.module(${JSON.stringify(new URL("../../platform/usage/policy.ts", import.meta.url).pathname)}, () => ({
      async reserveComputeSlot() { calls.push("reserve"); let done = false; return { effective: { computeTier: "small", egressHosts: [] }, release() { if (!done) { done = true; released++; calls.push("release"); } } }; },
    }));
    mock.module(${JSON.stringify(new URL("../../platform/server/failure-log.ts", import.meta.url).pathname)}, () => ({ reportFailure: label => error => reports.push(label) }));
    mock.module(${JSON.stringify(new URL("./demand.ts", import.meta.url).pathname)}, () => ({
      waitForRuntimeCondition: options => actualWait({ ...options, sleep: async ms => { waits.push(ms); } }),
    }));
    const { executeKanikoWorkImageBuild } = await import(${JSON.stringify(new URL("./work-image-executor.ts", import.meta.url).pathname)});
    let failure;
    try { await executeKanikoWorkImageBuild({ db: {}, projectID: "project", buildID: "12345678-1234-1234-1234-123456789abc", kanikoImage: "gcr.io/kaniko-project/executor@sha256:" + "a".repeat(64), archiveURL: "https://forge.example/archive.tar.gz", destination: { registryRoot: "https://forge.example", repository: "forge.example/project/work", tag: "commit" }, registryCredentials: { username: "user", password: "password" }, dockerfilePath: ".kabiro/work.Dockerfile", egressHosts: [] }, abort.signal); } catch (error) { failure = error; }
    assert.equal(!failure, ${succeeds});
    assert.equal(released, 1); assert.equal(tracked, 1);
    assert.ok(calls.indexOf("release") < calls.indexOf("egress"));
    assert.ok(calls.indexOf("egress") < calls.indexOf("resume"));
    assert.ok(calls.indexOf("actor-deleted") < calls.indexOf("delete-template"));
    assert.equal(waits.length, ${state === "aborted" ? 0 : Math.min(errors, 3)});
    if (waits.length) assert.deepEqual(waits, [1500, 2250, 3375].slice(0, waits.length));
    if (${cleanupFailure}) assert.ok(reports.some(label => label.includes("Actor cleanup")));
    if (${JSON.stringify(state)} === "missing") assert.match(failure.message, /disappeared/);
  `,
      ],
      { stdout: "pipe", stderr: "pipe" },
    );
    const [status, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
    expect({ status, stderr }).toEqual({ status: 0, stderr: "" });
  },
);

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

test.each(["present", "absent", "shared", "failure"] as const)(
  "native retirement deletes owned templates idempotently (%s)",
  async (state) => {
    const deleted: string[] = [];
    const control = createSubstrateControl(async (method) => {
      if (method === "GetActor") {
        if (state === "absent") throw new SubstrateRPCError("NotFound", "absent");
        return {
          metadata: { name: "actor", uid: "uid", version: "1" },
          actorTemplate: { atespace: "project", name: state === "shared" ? "shared" : "actor" },
          status: { state: "ACTOR_STATE_SUSPENDED" },
        };
      }
      if (method === "ListActors")
        return { actors: [{ actorTemplate: { atespace: "project", name: "shared" } }] };
      if (method === "GetActorTemplate")
        return { metadata: { name: "actor", uid: "template", version: "1" } };
      if (method === "DeleteActor" && state === "failure")
        throw new SubstrateRPCError("Unavailable", "offline");
      deleted.push(method);
      return {};
    });
    const native = createNativeActorLifecycle(
      control,
      control,
      {} as Parameters<typeof createNativeActorLifecycle>[2],
    );
    const retiring = native.destroy({ atespace: "project", name: "actor" }, true);
    if (state === "failure") await expect(retiring).rejects.toThrow("offline");
    else {
      await retiring;
      expect(deleted).toEqual(
        state === "absent"
          ? ["DeleteActorTemplate"]
          : state === "shared"
            ? ["DeleteActor"]
            : ["DeleteActor", "DeleteActorTemplate"],
      );
    }
  },
);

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

  const workContainer = {
    name: "work",
    image: `registry.example/work@sha256:${"a".repeat(64)}`,
    volumeMounts: [{ name: "source", mountPath: "/workspace" }],
  };
  const baseRuntime = {
    volumes: [{ name: "source", durableDir: {} }],
    containers: [workContainer],
  };
  const baseContract: SystemContract = {
    version: 1,
    apps: [
      {
        id: "web",
        label: "Web",
        command: ["bun", "run", "dev"],
        port: 3000,
        healthPath: "/health",
      },
    ],
    primaryApp: "web",
    runtime: baseRuntime,
  };
  const driftCases: ReadonlyArray<
    readonly [string, SystemContract, boolean, string[], string[], string[], boolean]
  > = [
    ["identical", baseContract, false, [], [], [], false],
    [
      "added postgres service",
      {
        ...baseContract,
        runtime: {
          ...baseRuntime,
          containers: [
            ...baseRuntime.containers,
            {
              name: "postgres",
              image: `registry.example/postgres@sha256:${"b".repeat(64)}`,
              command: ["postgres"],
            },
          ],
        },
      },
      true,
      ["postgres"],
      [],
      [],
      false,
    ],
    [
      "updated work image",
      {
        ...baseContract,
        runtime: {
          ...baseRuntime,
          containers: [
            {
              ...workContainer,
              image: `registry.example/work@sha256:${"c".repeat(64)}`,
            },
          ],
        },
      },
      true,
      [],
      [],
      ["work"],
      false,
    ],
    [
      "added backend app",
      {
        ...baseContract,
        apps: [
          ...baseContract.apps,
          {
            id: "api",
            label: "API",
            command: ["bun", "run", "api"],
            port: 4000,
            healthPath: "/ok",
          },
        ],
      },
      true,
      [],
      [],
      [],
      true,
    ],
  ];
  test.each(driftCases)(
    "compareSystemContractDrift detects %s",
    (_label, latest, drifted, addedServices, removedServices, changedImages, appsChanged) => {
      expect(compareSystemContractDrift(baseContract, latest, "main")).toEqual({
        drifted,
        addedServices,
        removedServices,
        changedImages,
        appsChanged,
        targetBranch: "main",
      });
    },
  );
  test("compareSystemContractDrift flags environment secret version drift even without contract changes", () => {
    expect(compareSystemContractDrift(baseContract, baseContract, "main", true)).toEqual({
      drifted: true,
      addedServices: [],
      removedServices: [],
      changedImages: [],
      appsChanged: false,
      environmentChanged: true,
      targetBranch: "main",
    });
    expect(compareSystemContractDrift(null, null, "main", true)).toEqual({
      drifted: true,
      addedServices: [],
      removedServices: [],
      changedImages: [],
      appsChanged: false,
      environmentChanged: true,
      targetBranch: "main",
    });
  });

  test.each([
    [
      "callback GET rejected 405",
      "callback",
      "GET",
      "01994a7d-0000-7000-8000-000000000001",
      true,
      405,
    ],
    ["callback non-UUID rejected 404", "callback", "POST", "not-a-uuid", true, 404],
    [
      "callback wrong token rejected 401",
      "callback",
      "POST",
      "01994a7d-0000-7000-8000-000000000001",
      false,
      401,
    ],
    [
      "callback unknown buildID rejected 404",
      "callback",
      "POST",
      "01994a7d-0000-7000-8000-000000000001",
      true,
      404,
    ],
    [
      "context POST rejected 405",
      "context",
      "POST",
      "01994a7d-0000-7000-8000-000000000001",
      true,
      405,
    ],
    [
      "context wrong token rejected 401",
      "context",
      "GET",
      "01994a7d-0000-7000-8000-000000000001",
      false,
      401,
    ],
    [
      "context unknown buildID rejected 404",
      "context",
      "GET",
      "01994a7d-0000-7000-8000-000000000001",
      true,
      404,
    ],
  ] as const)(
    "work-image internal endpoints fail closed: %s",
    async (_label, kind, method, buildID, validToken, expectedStatus) => {
      const secret = "test-runtime-secret";
      const exec = createWorkImageExecutor(secret);
      const token = validToken ? runtimeWorkImageToken(secret, buildID) : "forged-token";
      const req = new Request(`https://kabiro.test/internal/work-image/${buildID}`, {
        method,
        headers: { authorization: `Bearer ${token}` },
      });
      const res =
        kind === "callback"
          ? await exec.handleCallback(req, buildID)
          : exec.handleContext(req, buildID);
      expect(res.status).toBe(expectedStatus);
    },
  );
});
