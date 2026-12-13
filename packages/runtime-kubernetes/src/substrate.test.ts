import { describe, expect, spyOn, test } from "bun:test";
import example from "../../../test/fixtures/native-project/actor-template.json";
import {
  closePersistentSubstrateBridges,
  createPersistentSubstrateControl,
  nativeActor,
  nativeSnapshot,
  SubstrateRPCError,
} from "./substrate-control";
import { nativeRuntimeArchitecture } from "./substrate-profile";
import {
  parseSubstrateProjectTemplate,
  substrateProjectSource,
} from "./substrate-project-template";

describe("Substrate control and snapshot schemas", () => {
  const snap = nativeSnapshot.parse({
    uuid: crypto.randomUUID(),
    generation: 1,
    owner: "SNAPSHOT_OWNER_ACTOR",
    fidelity: "SNAPSHOT_FIDELITY_MEMORY",
    actorTemplateUid: crypto.randomUUID(),
    sandboxRuntime: {
      sandboxClass: "gvisor",
      version: { schemaVersion: "v1", attributes: [{ key: "architecture", value: "amd64" }] },
    },
    durableSnapshot: {
      state: "SNAPSHOT_STORAGE_STATE_COMPLETED",
      object: { snapshotUri: "s3://owned/snapshot" },
    },
  });

  test("native actor/snapshot accept valid states and reject malformed fields", () => {
    const actor = nativeActor.parse({
      metadata: {
        uid: crypto.randomUUID(),
        name: "owned",
        atespace: "owned",
        version: "2",
        createTime: "2026-11-25T00:00:00.000Z",
      },
      actorTemplate: { atespace: "owned", name: "runtime" },
      status: {
        state: "ACTOR_STATE_SUSPENDED",
        assignedNode: "owned-worker-node",
        snapshots: [snap],
      },
    });
    expect(actor.status).toMatchObject({ assignedNode: "owned-worker-node" });
    expect(actor.status.workerAssignment).toBeUndefined();
    for (const fidelity of ["SNAPSHOT_FIDELITY_ROOTFS", "SNAPSHOT_FIDELITY_MEMORY"] as const)
      expect(nativeSnapshot.parse({ ...snap, fidelity })).toEqual({ ...snap, fidelity });
    const microvm = {
      ...snap,
      sandboxRuntime: { ...snap.sandboxRuntime, sandboxClass: "microvm" as const },
    };
    expect(nativeSnapshot.parse(microvm)).toEqual(microvm);

    const ds = snap.durableSnapshot;
    const sr = snap.sandboxRuntime;
    const invalid = [
      ...[
        "SNAPSHOT_FIDELITY_UNKNOWN",
        "SNAPSHOT_FIDELITY_FILESYSTEM",
        "UNKNOWN",
        "FILESYSTEM",
        "MEMORY",
        "",
        null,
        undefined,
      ].map((f) => ({ ...snap, fidelity: f })),
      { ...snap, durableSnapshot: undefined },
      { ...snap, durableSnapshot: null },
      { ...snap, durableSnapshot: { ...ds, state: "SNAPSHOT_STORAGE_STATE_PENDING" } },
      { ...snap, durableSnapshot: { ...ds, state: "SNAPSHOT_STORAGE_STATE_FAILED" } },
      { ...snap, durableSnapshot: { state: "SNAPSHOT_STORAGE_STATE_COMPLETED" } },
      { ...snap, durableSnapshot: { ...ds, object: {} } },
      { ...snap, durableSnapshot: { ...ds, object: { snapshotUri: "" } } },
      { ...snap, uuid: "not-a-uuid" },
      { ...snap, actorTemplateUid: "not-a-uuid" },
      { ...snap, uuid: undefined },
      ...[0, -1, 1.5, "1", Number.MAX_SAFE_INTEGER + 1].map((g) => ({ ...snap, generation: g })),
      { ...snap, owner: "SNAPSHOT_OWNER_UNKNOWN" },
      { ...snap, sandboxRuntime: undefined },
      { ...snap, sandboxRuntime: { ...sr, sandboxClass: "other" } },
      { ...snap, sandboxRuntime: { ...sr, version: { ...sr.version, schemaVersion: "v2" } } },
      { ...snap, sandboxRuntime: { ...sr, version: { ...sr.version, attributes: [] } } },
    ];
    for (const bad of invalid) expect(nativeSnapshot.safeParse(bad).success).toBe(false);
  });

  test("persistent bridge enforces minimal env and multiplexes RPCs over --serve", async () => {
    const baseCfg = {
      bridge: "/owned/persistent-bridge",
      endpoint: "127.0.0.1:1",
      serverName: "api.ate-system.svc" as const,
      caFile: "/owned/ca",
      tokenFile: "/owned/token",
    };
    let ctrl: ReadableStreamDefaultController<Uint8Array> | undefined;
    let exitRes: ((code: number) => void) | undefined;
    const written: string[] = [];
    const s2 = spyOn(Bun, "spawn").mockImplementation((...args: unknown[]) => {
      expect(args[0]).toEqual(["/owned/persistent-bridge", "--serve"]);
      expect(
        Object.keys((args[1] as { env?: Record<string, string | undefined> }).env ?? {}),
      ).toEqual(["PATH"]);
      const stdout = new ReadableStream<Uint8Array>({
        start: (c) => {
          ctrl = c;
        },
      });
      return {
        stdin: {
          write(chunk: string) {
            written.push(chunk);
            const { id, method } = JSON.parse(chunk.trim()) as { id: string; method: string };
            const reply =
              method === "FailMe"
                ? { id, error: { code: "NotFound", message: "missing" } }
                : { id, result: { method } };
            ctrl?.enqueue(new TextEncoder().encode(`${JSON.stringify(reply)}\n`));
          },
          flush() {},
          end() {
            ctrl?.close();
            exitRes?.(0);
          },
        },
        stdout,
        stderr: new Response("").body,
        exitCode: null,
        kill: () => exitRes?.(0),
        exited: new Promise<number>((r) => {
          exitRes = r;
        }),
      } as unknown as ReturnType<typeof Bun.spawn>;
    });
    try {
      const call = createPersistentSubstrateControl(baseCfg);
      expect(
        await Promise.all([call("GetActor", { a: 1 }), call("GetAtespace", { b: 2 })]),
      ).toEqual([{ method: "GetActor" }, { method: "GetAtespace" }]);
      expect([s2.mock.calls.length, written.length]).toEqual([1, 2]);
      await expect(call("FailMe", {})).rejects.toBeInstanceOf(SubstrateRPCError);
    } finally {
      closePersistentSubstrateBridges();
      s2.mockRestore();
    }
  });
});

describe("Project native ActorTemplate and Substrate runtime profile", () => {
  const proj = () => structuredClone(example);
  const parse = (v: unknown) => parseSubstrateProjectTemplate(JSON.stringify(v));

  test("accepts native containers, snapshot preferences, and work prep argv; rejects unsafe mutations", () => {
    const t = parse(proj());
    expect([substrateProjectSource(t), t.containers[1]?.command, t.volumes.length]).toEqual([
      "/workspaces/monorepo",
      ["/usr/local/bin/docker-entrypoint.sh", "postgres"],
      2,
    ]);
    expect(t).toStrictEqual(proj());
    expect(t).not.toHaveProperty("snapshotConfig");

    for (const preferredFidelity of [
      "SNAPSHOT_FIDELITY_MEMORY",
      "SNAPSHOT_FIDELITY_ROOTFS",
    ] as const) {
      const v = { ...proj(), snapshotConfig: { preferredFidelity } };
      expect(parse(v)).toStrictEqual(v);
    }
    const prep = proj();
    if (prep.containers[0])
      Object.assign(prep.containers[0], {
        command: ["/bin/sh", "-ec"],
        args: ["npm ci && npm run db:migrate"],
      });
    const [w] = parse(prep).containers;
    expect([w?.command, w?.args]).toEqual([["/bin/sh", "-ec"], ["npm ci && npm run db:migrate"]]);

    for (const pf of [
      "SNAPSHOT_FIDELITY_VOLUMES",
      "SNAPSHOT_FIDELITY_UNSPECIFIED",
      "SNAPSHOT_FIDELITY_UNKNOWN",
      "MEMORY",
      "ROOTFS",
      "",
      1,
      2,
      3,
      null,
      undefined,
    ])
      expect(() => parse({ ...proj(), snapshotConfig: { preferredFidelity: pf } })).toThrow();
    for (const sc of [null, [], "SNAPSHOT_FIDELITY_ROOTFS", {}])
      expect(() => parse({ ...proj(), snapshotConfig: sc })).toThrow();
    for (const [k, v] of [
      ["storageLocation", "s3://unowned/snapshots"],
      ["goldenSnapshotConfig", { mode: "GOLDEN_SNAPSHOT_MODE_ENABLED" }],
      ["goldenSnapshotConfig", { mode: "GOLDEN_SNAPSHOT_MODE_DISABLED" }],
      ["unknown", true],
    ] as const)
      expect(() =>
        parse({
          ...proj(),
          snapshotConfig: { preferredFidelity: "SNAPSHOT_FIDELITY_ROOTFS", [k]: v },
        }),
      ).toThrow();
    for (const k of "metadata workerSelector resources storageLocation goldenSnapshotConfig status dockerComposeFile build".split(
      " ",
    ))
      expect(() => parse({ ...proj(), [k]: {} })).toThrow();

    for (const [k, v, err] of [
      ["args", ["sh"], /preparation command/],
      ["wakeupProbe", { httpGet: { path: "/ready", port: 3000 } }, /Kabiro owns/],
    ] as const) {
      const p = proj();
      if (p.containers[0]) Object.assign(p.containers[0], { [k]: v });
      expect(() => parse(p)).toThrow(err);
    }
    const mut = proj();
    if (mut.containers[0]) mut.containers[0].image = "node:latest";
    expect(() => parse(mut)).toThrow(/immutable/);
    const noCmd = proj();
    if (noCmd.containers[1]) Reflect.deleteProperty(noCmd.containers[1], "command");
    expect(() => parse(noCmd)).toThrow(/explicit entrypoint/);

    for (const k of "privileged devices securityContext resources depends_on".split(" ")) {
      const p = proj();
      if (p.containers[1]) Object.assign(p.containers[1], { [k]: {} });
      expect(() => parse(p)).toThrow();
    }
    for (const name of "KABIRO_CONNECTOR_TOKEN ATE_NAMESPACE LD_PRELOAD HTTP_PROXY https_proxy SSL_CERT_FILE".split(
      " ",
    )) {
      const p = proj();
      if (p.containers[1]) p.containers[1].env = [{ name, value: "not-authority" }];
      expect(() => parse(p)).toThrow();
    }
    for (const type of "external hostPath image systemInfo".split(" ")) {
      const p = proj();
      if (p.volumes[1]) Object.assign(p.volumes[1], { [type]: {} });
      expect(() => parse(p)).toThrow();
    }

    type P = ReturnType<typeof proj>;
    const mutations: Array<(v: P) => void> = [
      (v) => {
        if (v.containers[1]) v.containers[1].name = "work";
      },
      (v) => {
        if (v.volumes[1]) v.volumes[1].name = "source";
      },
      (v) => {
        if (v.containers[0]?.volumeMounts[0]) v.containers[0].volumeMounts[0].name = "missing";
      },
      (v) => {
        if (v.containers[0]) v.containers[0].volumeMounts = [];
      },
      (v) => {
        if (v.containers[0]) v.containers[0].name = "kabiro-control";
      },
      (v) => {
        if (v.volumes[1]) v.volumes[1].name = "kabiro-skills";
      },
      (v) => {
        if (v.containers[1]) v.containers[1].name = "database-";
      },
      ...[
        "/run/kabiro-skills/admitted",
        "/",
        "/opt/kabiro/stolen",
        "/opt",
        "/workspaces/monorepo/",
        "/work/../escape",
      ].map((mp) => (v: P) => {
        if (v.containers[0]?.volumeMounts[0]) v.containers[0].volumeMounts[0].mountPath = mp;
      }),
      (v) => {
        v.containers[0]?.volumeMounts.push({
          name: "database",
          mountPath: "/workspaces/monorepo/data",
        });
      },
    ];
    for (const m of mutations) {
      const p = proj();
      m(p);
      expect(() => parse(p)).toThrow();
    }
    const shSrc = proj();
    shSrc.containers[1]?.volumeMounts.push({ name: "source", mountPath: "/checkout" });
    expect(() => parse(shSrc)).toThrow(/must not be shared with native services/);
    const shDat = proj();
    shDat.containers[0]?.volumeMounts.push({ name: "database", mountPath: "/service-data" });
    expect(() => parse(shDat)).toThrow(/must not be shared with native services/);
    expect(() => parseSubstrateProjectTemplate("{")).toThrow(/valid JSON/);
    expect(() => parseSubstrateProjectTemplate(" ".repeat(65537))).toThrow(/64 KiB/);
  });

  test("accepts immutable OCI image volumes and rejects mutable, reserved, unmounted, or source image volumes", () => {
    const depImage = `registry.test/deps-store@sha256:${"e".repeat(64)}`;
    const withImage = proj();
    withImage.volumes.push({
      name: "deps-store",
      image: { reference: depImage },
    } as unknown as (typeof withImage.volumes)[number]);
    withImage.containers[0]?.volumeMounts.push({
      name: "deps-store",
      mountPath: "/opt/deps-store",
    });
    withImage.containers[1]?.volumeMounts.push({
      name: "deps-store",
      mountPath: "/opt/deps-store",
    });
    const parsed = parse(withImage);
    expect(parsed.volumes).toContainEqual({
      name: "deps-store",
      image: { reference: depImage },
    });

    // Mutable tag, empty image object, combining durableDir+image, source as image, reserved name, and unmounted image all fail closed.
    for (const mutate of [
      (p: Record<string, unknown>) => {
        (p["volumes"] as Array<Record<string, unknown>>).push({
          name: "deps-store",
          image: { reference: "registry.test/deps-store:latest" },
        });
        (
          (
            p["containers"] as Array<{ volumeMounts: Array<{ name: string; mountPath: string }> }>
          )[0]?.volumeMounts ?? []
        ).push({ name: "deps-store", mountPath: "/opt/deps-store" });
      },
      (p: Record<string, unknown>) => {
        (p["volumes"] as Array<Record<string, unknown>>).push({
          name: "deps-store",
          image: {},
        });
        (
          (
            p["containers"] as Array<{ volumeMounts: Array<{ name: string; mountPath: string }> }>
          )[0]?.volumeMounts ?? []
        ).push({ name: "deps-store", mountPath: "/opt/deps-store" });
      },
      (p: Record<string, unknown>) => {
        (p["volumes"] as Array<Record<string, unknown>>).push({
          name: "deps-store",
          durableDir: {},
          image: { reference: depImage },
        });
        (
          (
            p["containers"] as Array<{ volumeMounts: Array<{ name: string; mountPath: string }> }>
          )[0]?.volumeMounts ?? []
        ).push({ name: "deps-store", mountPath: "/opt/deps-store" });
      },
      (p: Record<string, unknown>) => {
        (p["volumes"] as Array<Record<string, unknown>>)[0] = {
          name: "source",
          image: { reference: depImage },
        };
      },
      (p: Record<string, unknown>) => {
        (p["volumes"] as Array<Record<string, unknown>>).push({
          name: "kabiro-tools",
          image: { reference: depImage },
        });
        (
          (
            p["containers"] as Array<{ volumeMounts: Array<{ name: string; mountPath: string }> }>
          )[0]?.volumeMounts ?? []
        ).push({ name: "kabiro-tools", mountPath: "/opt/deps-store" });
      },
      (p: Record<string, unknown>) => {
        (p["volumes"] as Array<Record<string, unknown>>).push({
          name: "deps-store",
          image: { reference: depImage },
        });
      },
    ]) {
      const p = proj() as unknown as Record<string, unknown>;
      mutate(p);
      expect(() => parse(p)).toThrow();
    }
  });

  test("extracts amd64/arm64 architecture and rejects unknown/ambiguous", () => {
    for (const value of ["amd64", "arm64"] as const) {
      const rt = {
        version: {
          attributes: [
            { key: "architecture", value },
            { key: "sandbox_bundle_hash", value: `sha256:${"a".repeat(64)}` },
          ],
        },
      };
      const before = structuredClone(rt);
      expect(nativeRuntimeArchitecture(rt)).toBe(value);
      expect(rt).toEqual(before);
    }
    for (const attrs of [
      [],
      [{ key: "architecture", value: "riscv64" }],
      [{ key: "architecture", value: "ARM64" }],
      [
        { key: "architecture", value: "arm64" },
        { key: "architecture", value: "arm64" },
      ],
      [
        { key: "architecture", value: "arm64" },
        { key: "architecture", value: "amd64" },
      ],
    ])
      expect(() => nativeRuntimeArchitecture({ version: { attributes: attrs } })).toThrow();
  });
});
