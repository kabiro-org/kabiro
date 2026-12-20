import { describe, expect, spyOn, test } from "bun:test";
import example from "../../../test/fixtures/native-project/actor-template.json";
import {
  closePersistentSubstrateBridges,
  createPersistentSubstrateControl,
  createSubstrateControl,
  SubstrateRPCError,
} from "./substrate-control";
import { nativeRuntimeArchitecture } from "./substrate-profile";
import {
  parseSubstrateProjectTemplate,
  substrateProjectSource,
} from "./substrate-project-template";

describe("Substrate control, project template, and architecture", () => {
  test("persistent bridge enforces minimal env, multiplexes RPCs, cancels via AbortSignal, and isolates ID-less errors", async () => {
    let ctrl: ReadableStreamDefaultController<Uint8Array> | undefined;
    let exitRes: ((code: number) => void) | undefined;
    const written: Array<Record<string, unknown>> = [];
    const spy = spyOn(Bun, "spawn").mockImplementation((...args: unknown[]) => {
      expect(args[0]).toEqual(["/owned/persistent-bridge"]);
      expect(Object.keys((args[1] as { env?: Record<string, string> }).env ?? {})).toEqual([
        "PATH",
      ]);
      return {
        stdin: {
          write(chunk: string) {
            const frame = JSON.parse(chunk.trim()) as {
              id: string;
              method?: string;
              cancel?: boolean;
              timeoutMs?: number;
            };
            written.push(frame);
            if (frame.cancel) return;
            if (frame.method === "HangUntilCancel") return;
            if (frame.method === "EmitStrayError") {
              ctrl?.enqueue(
                new TextEncoder().encode(
                  `${JSON.stringify({ id: "", error: { code: "InvalidArgument", message: "bad" } })}\n`,
                ),
              );
              ctrl?.enqueue(
                new TextEncoder().encode(
                  `${JSON.stringify({ id: frame.id, result: { ok: true } })}\n`,
                ),
              );
              return;
            }
            const reply =
              frame.method === "FailMe" ||
              (frame.method === "GetActor" &&
                (frame as { request?: { actor?: { name?: string } } }).request?.actor?.name ===
                  "missing-actor")
                ? { id: frame.id, error: { code: "NotFound", message: "missing" } }
                : frame.method === "GetActor" &&
                    (frame as { request?: { actor?: { name?: string } } }).request?.actor?.name ===
                      "ok-actor"
                  ? {
                      id: frame.id,
                      result: {
                        metadata: {
                          name: "ok-actor",
                          atespace: "ok-space",
                          uid: "u1",
                          version: "1",
                          createTime: "2026-01-01T00:00:00Z",
                        },
                      },
                    }
                  : { id: frame.id, result: { method: frame.method, timeoutMs: frame.timeoutMs } };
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
        caFile: "/owned/ca",
        tokenFile: "/owned/token",
      });
      expect(
        await Promise.all([
          call("GetActor", {}),
          call("ResumeActor", {}, { timeoutMs: 25_000 }),
          call("EmitStrayError", {}),
        ]),
      ).toEqual([
        { method: "GetActor", timeoutMs: 180_000 },
        { method: "ResumeActor", timeoutMs: 25_000 },
        { ok: true },
      ]);
      expect(spy.mock.calls.length).toBe(1);
      await expect(call("FailMe", {})).rejects.toBeInstanceOf(SubstrateRPCError);

      const ac = new AbortController();
      const pending = call("HangUntilCancel", {}, { signal: ac.signal });
      ac.abort(new Error("caller cancelled"));
      await expect(pending).rejects.toThrow("caller cancelled");
      const sentReq = written.find((f) => f["method"] === "HangUntilCancel");
      expect(sentReq?.["id"]).toBeTruthy();
      expect(written).toContainEqual({ id: sentReq?.["id"], cancel: true });

      const control = createSubstrateControl(call);
      expect(await control.getActor({ atespace: "ok-space", name: "missing-actor" })).toBeNull();
      expect(await control.getActor({ atespace: "ok-space", name: "ok-actor" })).toMatchObject({
        metadata: { name: "ok-actor", uid: "u1" },
      });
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
