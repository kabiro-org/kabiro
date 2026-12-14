import { expect, test } from "bun:test";
import { access, chmod, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { parse as parseYAML } from "yaml";
import pins from "../../deploy/substrate/pins.json";
import { spawnText, withTempDir } from "../../test/fixtures/integration-helpers";
import { nativeInstallationFixture } from "../../test/fixtures/native-project";
import {
  formatPreflight,
  type Kubectl,
  preflightExitCode,
  preflightOptionsFromArguments,
  runPreflight,
} from "./preflight";
import { unsealOpenBao, verifyStateStorageWritable } from "./start";

function clusterFixture() {
  const configuration = nativeInstallationFixture();
  const nodeLabels: Record<string, string> = {
    "kubernetes.io/os": "linux",
    "kubernetes.io/arch": "amd64",
    "kubernetes.io/hostname": "owned-node",
  };
  const pool = {
    metadata: {
      name: "native-base",
      namespace: "ate-workers",
      labels: { ...configuration.workerSelector },
    },
    spec: {
      replicas: 1,
      workerImage: pins.substrate.microvmWorkerImage,
      template: {
        nodeSelector: { ...nodeLabels },
        tolerations: [] as Array<{
          key?: string;
          operator?: "Equal" | "Exists";
          value?: string;
          effect?: "NoSchedule" | "PreferNoSchedule" | "NoExecute";
        }>,
        resources: { limits: { cpu: "4", memory: "8Gi" } },
      },
    },
    status: {
      readyReplicas: 1,
      sandboxClasses: [{ name: "microvm", conditions: [{ type: "Resolved", status: "True" }] }],
    },
  };
  const node = {
    metadata: { name: "owned-node", labels: { ...nodeLabels } },
    spec: {} as {
      unschedulable?: boolean;
      taints?: Array<{ key: string; value?: string; effect: string }>;
    },
    status: {
      nodeInfo: { bootID: "boot-1", architecture: "amd64", operatingSystem: "linux" },
      conditions: [{ type: "Ready", status: "True" }],
    },
  };
  const worker = {
    metadata: {
      namespace: "ate-workers",
      labels: { "ate.dev/worker-pool": "native-base" } as Record<string, string>,
    },
    spec: { nodeName: "owned-node", containers: [{ image: pool.spec.workerImage }] },
    status: { phase: "Running", conditions: [{ type: "Ready", status: "True" }] },
  };
  const namespace = {
    metadata: {
      name: "kabiro",
      labels: {
        "pod-security.kubernetes.io/enforce": "baseline",
        "ate.dev/api-access": "true",
      } as Record<string, string>,
    },
  };
  const storage = {
    items: [
      {
        metadata: {
          name: "owned-posix",
          annotations: { "storageclass.kubernetes.io/is-default-class": "true" },
        },
        provisioner: "owned.csi.example",
      },
    ],
  };
  const podcertDiscovery = {
    resources: [{ kind: "ClusterTrustBundle" }, { kind: "PodCertificateRequest" }],
  };
  const resources = {
    workerpools: { items: [pool] },
    nodes: { items: [node] },
    pods: { items: [worker] },
    namespace,
    storageclasses: storage,
  };
  const calls: string[][] = [];
  const run: Kubectl = async (args) => {
    calls.push([...args]);
    if (args[1] === "--raw")
      return args[2] === "/apis/certificates.k8s.io/v1beta1"
        ? { exitCode: 0, stdout: JSON.stringify(podcertDiscovery), stderr: "" }
        : { exitCode: 1, stdout: "", stderr: "not found" };
    const val = resources[args[1] as keyof typeof resources];
    if (!val) throw new Error(`Unexpected resource ${args[1]}`);
    return { exitCode: 0, stdout: JSON.stringify(val), stderr: "" };
  };
  return {
    configuration,
    pool,
    node,
    worker,
    namespace,
    storage,
    podcertDiscovery,
    resources,
    run,
    calls,
  };
}
type Fixture = ReturnType<typeof clusterFixture>;
const runReadOnly = async (f: Fixture) => {
  const checks = await runPreflight(
    { configuration: f.configuration, releaseNamespace: "kabiro" },
    f.run,
  );
  expect(f.calls.every((a) => a[0] === "get")).toBe(true);
  return checks;
};

test("native amd64 and ARM preflight pass for matching pools/nodes/workers and fail closed on API errors", async () => {
  const f = clusterFixture();
  const checks = await runReadOnly(f);
  expect(preflightExitCode(checks)).toBe(0);
  expect(formatPreflight(checks)).toContain("4 passed, 1 warnings, 0 failed");

  const arm = clusterFixture();
  for (const attr of arm.configuration.runtime.version.attributes)
    if (attr.key === "architecture") attr.value = "arm64";
  arm.pool.spec.template.nodeSelector["kubernetes.io/arch"] = "arm64";
  arm.node.metadata.labels["kubernetes.io/arch"] = "arm64";
  arm.node.status.nodeInfo.architecture = "arm64";
  expect(preflightExitCode(await runReadOnly(arm))).toBe(0);
  arm.node.status.nodeInfo.architecture = "amd64";
  expect(preflightExitCode(await runReadOnly(arm))).toBe(1);

  const failed = await runPreflight(
    { configuration: nativeInstallationFixture(), releaseNamespace: "kabiro" },
    async () => ({
      exitCode: 1,
      stdout: "",
      stderr: "forbidden",
    }),
  );
  expect(failed.filter((c) => c.status === "FAIL")).toHaveLength(4);
});

test.each<[string, (f: Fixture) => void, string]>([
  [
    "missing podcert API",
    (f) => {
      f.podcertDiscovery.resources = [];
    },
    "cluster.podcert",
  ],
  [
    "unresolved sandboxClass",
    (f) => {
      f.pool.status.sandboxClasses = [
        { name: "microvm", conditions: [{ type: "Resolved", status: "False" }] },
      ];
    },
    "native.capacity",
  ],
  [
    "pool not ready",
    (f) => {
      f.pool.status.readyReplicas = 0;
    },
    "native.capacity",
  ],
  [
    "arch mismatch",
    (f) => {
      f.node.status.nodeInfo.architecture = "arm64";
    },
    "native.capacity",
  ],
  [
    "worker image mismatch",
    (f) => {
      f.worker.spec.containers = [{ image: `reg/other@sha256:${"f".repeat(64)}` }];
    },
    "native.capacity",
  ],
  [
    "insufficient memory",
    (f) => {
      f.pool.spec.template.resources.limits.memory = "1Gi";
    },
    "native.capacity",
  ],
  [
    "other pool worker",
    (f) => {
      f.worker.metadata.labels["ate.dev/worker-pool"] = "other";
    },
    "native.capacity",
  ],
  [
    "no storage class",
    (f) => {
      f.storage.items = [];
    },
    "storage.class",
  ],
  [
    "restricted PSA",
    (f) => {
      f.namespace.metadata.labels["pod-security.kubernetes.io/enforce"] = "restricted";
    },
    "release.namespace",
  ],
  [
    "missing ate.dev/api-access",
    (f) => {
      delete f.namespace.metadata.labels["ate.dev/api-access"];
    },
    "release.namespace",
  ],
])("preflight fails closed on %s", async (_label, mutate, failId) => {
  const f = clusterFixture();
  mutate(f);
  const checks = await runReadOnly(f);
  expect(preflightExitCode(checks)).toBe(1);
  expect(checks.find((c) => c.id === failId)?.status).toBe("FAIL");
});

test.each([
  [
    "documented runtime taint",
    [{ key: "kabiro.dev/role", value: "runtime", effect: "NoSchedule" }],
    [],
    0,
  ],
  [
    "Equal toleration",
    [{ key: "dedicated", value: "sandbox", effect: "NoSchedule" }],
    [
      {
        key: "dedicated",
        operator: "Equal" as const,
        value: "sandbox",
        effect: "NoSchedule" as const,
      },
    ],
    0,
  ],
  [
    "Exists toleration",
    [{ key: "dedicated", value: "any", effect: "NoExecute" }],
    [{ key: "dedicated", operator: "Exists" as const }],
    0,
  ],
  ["PreferNoSchedule taint", [{ key: "spot", value: "true", effect: "PreferNoSchedule" }], [], 0],
  ["untolerated taint", [{ key: "dedicated", value: "gpu", effect: "NoSchedule" }], [], 1],
])("node taint admission handles %s", async (_label, taints, tolerations, expected) => {
  const f = clusterFixture();
  f.node.spec.taints = taints;
  f.pool.spec.template.tolerations = tolerations;
  expect(preflightExitCode(await runReadOnly(f))).toBe(expected);
});

test("CLI argument parsing, service-account kubeconfig isolation, and worker-pool.yaml match", async () => {
  await withTempDir("native-preflight-", async (dir) => {
    const configFile = join(dir, "configuration.json");
    const opFile = join(dir, "operator.json");
    const traceFile = join(dir, "trace.jsonl");
    const f = clusterFixture();
    await writeFile(configFile, JSON.stringify(f.configuration));
    await writeFile(opFile, '{"operator":true}', { mode: 0o600 });
    const baseEnv = {
      KABIRO_SUBSTRATE_WORKSPACES_CONFIGURATION: configFile,
      KABIRO_PREFLIGHT_NAMESPACE: "kabiro",
      KABIRO_FORGEJO_PUBLIC_URL: "https://git.example",
      KABIRO_FORGEJO_API_URL: "http://forgejo.kabiro.svc:3000/api/v1/",
    };
    expect(
      preflightOptionsFromArguments(["--json", "--storage-class", "fast"], baseEnv),
    ).toMatchObject({
      json: true,
      storageClass: "fast",
    });
    expect(() => preflightOptionsFromArguments(["--read-only"], baseEnv)).toThrow();
    expect(() => preflightOptionsFromArguments([], {})).toThrow("KABIRO_SUBSTRATE");

    await writeFile(
      join(dir, "kubectl"),
      `#!${process.execPath} --no-env-file
import assert from "node:assert/strict";
import { appendFileSync } from "node:fs";
const args = process.argv.slice(2);
appendFileSync(${JSON.stringify(traceFile)}, JSON.stringify({ args, file: process.env.KUBECONFIG }) + "\\n");
assert.equal(process.env.KABIRO_AUTH_SECRET, undefined);
const resources = ${JSON.stringify(f.resources)};
if (args[4] === "--raw") {
  if (args[5] === "/apis/certificates.k8s.io/v1beta1") { console.log(${JSON.stringify(JSON.stringify(f.podcertDiscovery))}); process.exit(0); }
  process.exit(1);
}
console.log(JSON.stringify(resources[args[4]]));`,
      { mode: 0o700 },
    );
    const { stdout, stderr, exitCode } = await spawnText(
      [
        process.execPath,
        "--no-env-file",
        "scripts/kubernetes/preflight.ts",
        "--service-account",
        "--json",
      ],
      {
        env: {
          ...process.env,
          PATH: `${dir}:${process.env["PATH"] ?? ""}`,
          KUBECONFIG: opFile,
          KABIRO_KUBERNETES_CONTEXT: "operator",
          KUBERNETES_SERVICE_HOST: "10.43.0.1",
          KUBERNETES_SERVICE_PORT: "443",
          KABIRO_AUTH_SECRET: "must-not-leak",
          ...baseEnv,
        },
      },
    );
    expect([exitCode, stderr]).toEqual([0, ""]);
    expect(
      (JSON.parse(stdout) as Array<{ status: string }>).filter((c) => c.status === "PASS"),
    ).toHaveLength(4);
    const cmds = (await readFile(traceFile, "utf8"))
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as { file: string });
    for (const c of cmds) await expect(access(c.file)).rejects.toThrow();
  });

  const manifest = parseYAML(await readFile("deploy/substrate/worker-pool.yaml", "utf8")) as {
    apiVersion: string;
    kind: string;
    spec: typeof clusterFixture extends () => infer R
      ? R extends { pool: { spec: infer S } }
        ? S
        : never
      : never;
  };
  expect([manifest.apiVersion, manifest.kind, manifest.spec.workerImage]).toEqual([
    "ate.dev/v1",
    "WorkerPool",
    pins.substrate.microvmWorkerImage,
  ]);
  const f = clusterFixture();
  f.pool.spec = { ...manifest.spec };
  f.worker.spec.containers = [{ image: manifest.spec.workerImage }];
  f.node.metadata.labels["kabiro.dev/role"] = "runtime";
  f.node.spec.taints = [{ key: "kabiro.dev/role", value: "runtime", effect: "NoSchedule" }];
  expect(preflightExitCode(await runReadOnly(f))).toBe(0);
});

test.each([
  ["writable", false],
  ["missing", true],
  ["readonly", true],
] as const)("verifyStateStorageWritable handles %s directory", (mode, shouldFail) =>
  withTempDir("kabiro-state-", async (dir) => {
    const target = mode === "missing" ? join(dir, "absent") : dir;
    if (mode === "readonly") await chmod(dir, 0o500);
    try {
      if (shouldFail) await expect(verifyStateStorageWritable(target)).rejects.toThrow();
      else {
        await verifyStateStorageWritable(target);
        expect(await readdir(target)).toEqual([]);
      }
    } finally {
      if (mode === "readonly") await chmod(dir, 0o700);
    }
  }),
);

test.each([
  [{ initialized: true, sealed: true }, "unsealed", 1],
  [{ initialized: true, sealed: false }, "already-unsealed", 0],
  [{ initialized: false, sealed: true }, "uninitialized", 0],
] as const)("unsealOpenBao recovery returns %s", (sealStatus, expectedOutcome, calls) =>
  withTempDir("kabiro-unseal-", async (dir) => {
    const caFile = join(dir, "ca.crt");
    await writeFile(caFile, "fixture-ca");
    await writeFile(
      join(dir, "bootstrap.json"),
      JSON.stringify({ keys_base64: ["k"], root_token: "" }),
    );
    let unseals = 0;
    const outcome = await unsealOpenBao({
      directory: dir,
      address: "https://kabiro-openbao.kabiro.svc:8200",
      caFile,
      fetch: async (url) => {
        if (url.pathname === "/v1/sys/seal-status") return Response.json(sealStatus);
        if (url.pathname === "/v1/sys/unseal") {
          unseals++;
          return Response.json({ sealed: false });
        }
        return new Response(null, { status: 404 });
      },
    });
    expect([outcome, unseals]).toEqual([expectedOutcome, calls]);
  }),
);
