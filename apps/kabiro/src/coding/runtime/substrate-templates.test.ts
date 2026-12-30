import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { systemRuntimeSchema } from "#domain/system-contract";
import example from "../../../../../test/fixtures/native-project/actor-template.json";
import {
  nativeProjectBootstrap,
  nativeProjectDefinition,
} from "../../../../../test/fixtures/native-project";
import { nativeRuntimeArchitecture } from "./substrate-control";
import {
  renderSubstrateBrowserTemplate,
  renderSubstrateTemplate,
  substrateBootstrapCA,
  substrateProjectSource,
  substrateTemplateSHA256,
} from "./substrate-template";

const WORKLOAD_IMAGE = `registry.test/native@sha256:${"a".repeat(64)}`;
const BROWSER_IMAGE = `registry.test/browser@sha256:${"b".repeat(64)}`;

describe("native Actor & Browser template rendering", () => {
  test("renders control + Project containers, transport env, trust mounts, and deterministic SHA256", () => {
    const bootstrap = nativeProjectBootstrap();
    const t1 = renderSubstrateTemplate(
      "proj-1",
      { workloadImage: WORKLOAD_IMAGE, workerSelector: { pool: "owned" } },
      bootstrap,
      nativeProjectDefinition,
    );
    const t2 = renderSubstrateTemplate(
      "proj-1",
      { workloadImage: WORKLOAD_IMAGE, workerSelector: { pool: "owned" } },
      bootstrap,
      nativeProjectDefinition,
    );
    expect(substrateTemplateSHA256(t1)).toBe(substrateTemplateSHA256(t2));
    expect(t1.metadata.name).toMatch(/^tpl-[a-f0-9]{16}$/);
    expect(t1.containers.map((c) => c.name)).toEqual(["work", "database"]);
    expect(t1.containers[0]?.wakeupProbe).toEqual({
      httpGet: { path: "/readyz", port: 80 },
      timeoutSeconds: 300,
    });
    expect(t1.containers[0]?.volumeMounts.some((m) => m.name === "kabiro-skills")).toBe(true);
    expect(t1.containers[1]?.volumeMounts.some((m) => m.name === "kabiro-skills")).toBe(false);
    expect(t1.resources).toEqual({
      limits: { cpuMillicores: "1000", memoryBytes: String(1536 * 1024 ** 2) },
    });
  });

  test("fails closed on missing tokens, reserved volumes, shadowing mounts, and private CA keys", () => {
    const baseCfg = { workloadImage: WORKLOAD_IMAGE, workerSelector: { pool: "owned" } };
    expect(() =>
      renderSubstrateTemplate(
        "proj-1",
        baseCfg,
        { ...nativeProjectBootstrap(), entryTokens: {} },
        nativeProjectDefinition,
      ),
    ).toThrow(/entry token/);

    const badVol = structuredClone(nativeProjectDefinition);
    badVol.volumes.push({ name: "kabiro-skills", durableDir: {} });
    expect(() =>
      renderSubstrateTemplate("proj-1", baseCfg, nativeProjectBootstrap(), badVol),
    ).toThrow(/Kabiro control/);

    const shadow = structuredClone(nativeProjectDefinition);
    shadow.containers[0]?.volumeMounts?.push({
      name: "source",
      mountPath: "/opt/kabiro-tools/bin",
    });
    expect(() =>
      renderSubstrateTemplate("proj-1", baseCfg, nativeProjectBootstrap(), shadow),
    ).toThrow(/overlap/);

    const dir = mkdtempSync(join(tmpdir(), "kabiro-ca-test-"));
    try {
      const badPem = join(dir, "priv.pem");
      writeFileSync(
        badPem,
        "-----BEGIN CERTIFICATE-----\nX\n-----END CERTIFICATE-----\n-----BEGIN PRIVATE KEY-----\n",
      );
      expect(() => substrateBootstrapCA(badPem)).toThrow(/public certificates only/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("renders Browser Actor template and rejects unadmitted targets or duplicates", () => {
    const sessionId = crypto.randomUUID();
    const base = {
      atespace: "proj-1",
      image: BROWSER_IMAGE,
      workerSelector: { pool: "owned" },
      runtimeAttemptId: crypto.randomUUID(),
      sessionId,
      turnId: crypto.randomUUID(),
      agentSessionId: "ses_1",
      ownerId: "a".repeat(64),
      token: "b".repeat(64),
      appProxyUrl: `https://kabiro.internal/internal/browser-app/${sessionId}`,
      apps: [{ name: "app", kind: "app" as const, target: "http://127.0.0.1:3000/" }],
    };
    const rendered = renderSubstrateBrowserTemplate(base);
    expect(rendered.metadata.name).toBe(`browser-${sessionId.replaceAll("-", "")}`);
    expect(rendered.containers[0]?.wakeupProbe).toEqual({
      httpGet: { path: "/readyz", port: 80 },
      timeoutSeconds: 120,
    });
    expect(() => renderSubstrateBrowserTemplate({ ...base, image: "browser:latest" })).toThrow();
    expect(() =>
      renderSubstrateBrowserTemplate({
        ...base,
        apps: [{ name: "app", kind: "app", target: "http://evil.test:3000/" }],
      }),
    ).toThrow();
    expect(() =>
      renderSubstrateBrowserTemplate({
        ...base,
        apps: [
          { name: "app", kind: "app", target: "http://127.0.0.1:3000/" },
          { name: "app-2", kind: "app", target: "http://127.0.0.1:3000/" },
        ],
      }),
    ).toThrow(/unique/);
  });

  test("project ActorTemplate accepts valid containers/image volumes and rejects unsafe mutations", () => {
    const proj = () => structuredClone(example);
    const parse = (v: unknown) => systemRuntimeSchema.parse(v);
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
