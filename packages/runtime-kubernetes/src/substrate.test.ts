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

describe("Substrate control, snapshot schemas, project template, and architecture", () => {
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

  test("native actor and snapshot schemas validate states and reject invalid fields", () => {
    const actor = nativeActor.parse({
      metadata: {
        uid: crypto.randomUUID(),
        name: "owned",
        atespace: "owned",
        version: "2",
        createTime: "2026-11-25T00:00:00.000Z",
      },
      actorTemplate: { atespace: "owned", name: "runtime" },
      status: { state: "ACTOR_STATE_SUSPENDED", assignedNode: "node-1", snapshots: [snap] },
    });
    expect(actor.status.assignedNode).toBe("node-1");
    expect(nativeSnapshot.parse({ ...snap, fidelity: "SNAPSHOT_FIDELITY_ROOTFS" }).fidelity).toBe(
      "SNAPSHOT_FIDELITY_ROOTFS",
    );
    for (const bad of [
      { ...snap, fidelity: "UNKNOWN" },
      {
        ...snap,
        durableSnapshot: { ...snap.durableSnapshot, state: "SNAPSHOT_STORAGE_STATE_PENDING" },
      },
      { ...snap, uuid: "not-a-uuid" },
      { ...snap, generation: 0 },
      { ...snap, sandboxRuntime: { ...snap.sandboxRuntime, sandboxClass: "other" } },
    ])
      expect(nativeSnapshot.safeParse(bad).success).toBe(false);
  });

  test("persistent bridge enforces minimal env and multiplexes RPCs over --serve", async () => {
    let ctrl: ReadableStreamDefaultController<Uint8Array> | undefined;
    let exitRes: ((code: number) => void) | undefined;
    const spy = spyOn(Bun, "spawn").mockImplementation((...args: unknown[]) => {
      expect(args[0]).toEqual(["/owned/persistent-bridge", "--serve"]);
      expect(Object.keys((args[1] as { env?: Record<string, string> }).env ?? {})).toEqual([
        "PATH",
      ]);
      return {
        stdin: {
          write(chunk: string) {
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
        stdout: new ReadableStream<Uint8Array>({ start: (c) => (ctrl = c) }),
        stderr: new Response("").body,
        exitCode: null,
        kill: () => exitRes?.(0),
        exited: new Promise<number>((r) => (exitRes = r)),
      } as unknown as ReturnType<typeof Bun.spawn>;
    });
    try {
      const call = createPersistentSubstrateControl({
        bridge: "/owned/persistent-bridge",
        endpoint: "127.0.0.1:1",
        serverName: "api.ate-system.svc",
        caFile: "/owned/ca",
        tokenFile: "/owned/token",
      });
      expect(await Promise.all([call("GetActor", {}), call("GetAtespace", {})])).toEqual([
        { method: "GetActor" },
        { method: "GetAtespace" },
      ]);
      expect(spy.mock.calls.length).toBe(1);
      await expect(call("FailMe", {})).rejects.toBeInstanceOf(SubstrateRPCError);
    } finally {
      closePersistentSubstrateBridges();
      spy.mockRestore();
    }
  });

  test("project ActorTemplate accepts valid containers/image volumes and rejects unsafe mutations", () => {
    const proj = () => structuredClone(example);
    const parse = (v: unknown) => parseSubstrateProjectTemplate(JSON.stringify(v));
    const t = parse(proj());
    expect([substrateProjectSource(t), t.volumes.length]).toEqual(["/workspaces/monorepo", 2]);

    const depImage = `registry.test/deps@sha256:${"e".repeat(64)}`;
    const withImage = proj();
    withImage.volumes.push({
      name: "deps",
      image: { reference: depImage },
    } as unknown as (typeof withImage.volumes)[number]);
    withImage.containers[0]?.volumeMounts.push({ name: "deps", mountPath: "/opt/deps" });
    expect(parse(withImage).volumes).toContainEqual({
      name: "deps",
      image: { reference: depImage },
    });

    type P = ReturnType<typeof proj>;
    const badMutations: Array<(v: P) => void> = [
      (v) => {
        if (v.containers[0]) v.containers[0].image = "node:latest";
      },
      (v) => {
        if (v.containers[1]) Reflect.deleteProperty(v.containers[1], "command");
      },
      (v) => {
        if (v.containers[1]) Object.assign(v.containers[1], { privileged: true });
      },
      (v) => {
        if (v.containers[1]) v.containers[1].env = [{ name: "LD_PRELOAD", value: "x" }];
      },
      (v) => {
        if (v.volumes[1]) Object.assign(v.volumes[1], { hostPath: {} });
      },
      (v) => {
        v.containers[1]?.volumeMounts.push({ name: "source", mountPath: "/checkout" });
      },
      (v) => {
        if (v.containers[0]?.volumeMounts[0])
          v.containers[0].volumeMounts[0].mountPath = "/work/../escape";
      },
    ];
    for (const mutate of badMutations) {
      const p = proj();
      mutate(p);
      expect(() => parse(p)).toThrow();
    }
    expect(() => parse({ ...proj(), snapshotConfig: { preferredFidelity: "INVALID" } })).toThrow();
    expect(() => parseSubstrateProjectTemplate("{")).toThrow(/valid JSON/);
    expect(() => parseSubstrateProjectTemplate(" ".repeat(65537))).toThrow(/64 KiB/);
  });

  test("extracts amd64/arm64 architecture and rejects unknown/ambiguous", () => {
    for (const value of ["amd64", "arm64"] as const)
      expect(
        nativeRuntimeArchitecture({ version: { attributes: [{ key: "architecture", value }] } }),
      ).toBe(value);
    for (const attrs of [
      [],
      [{ key: "architecture", value: "riscv64" }],
      [
        { key: "architecture", value: "arm64" },
        { key: "architecture", value: "amd64" },
      ],
    ])
      expect(() => nativeRuntimeArchitecture({ version: { attributes: attrs } })).toThrow();
  });
});
