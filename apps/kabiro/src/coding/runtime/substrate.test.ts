import { describe, expect, test } from "bun:test";
import example from "../../../../../test/fixtures/native-project/actor-template.json";
import { nativeRuntimeArchitecture } from "./substrate-control";
import {
  parseSubstrateProjectTemplate,
  substrateProjectSource,
} from "./substrate-project-template";

describe("Substrate project template and architecture parsing", () => {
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

    const badMutations: Array<(v: ReturnType<typeof proj>) => void> = [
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
    for (const m of badMutations) {
      const p = proj();
      m(p);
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
