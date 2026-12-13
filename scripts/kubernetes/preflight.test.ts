import { expect, test } from "bun:test";
import { access, chmod, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse as parseYAML } from "yaml";
import pins from "../../deploy/substrate/pins.json";
import { nativeInstallationFixture } from "../../test/fixtures/native-project";
import {
  formatPreflight,
  type Kubectl,
  preflightExitCode,
  preflightOptionsFromArguments,
  runPreflight,
} from "./preflight";
import { unsealOpenBao, verifyStateStorageWritable } from "./start";

const meta = (name: string, namespace?: string, labels: Record<string, string> = {}) => ({
  name,
  uid: crypto.randomUUID(),
  creationTimestamp: new Date().toISOString(),
  labels,
  annotations: {},
  ...(namespace ? { namespace } : {}),
});

function clusterFixture() {
  const configuration = nativeInstallationFixture();
  const nodeLabels: Record<string, string> = {
    "kubernetes.io/os": "linux",
    "kubernetes.io/arch": "amd64",
    "kubernetes.io/hostname": "owned-node",
  };
  const pool = {
    metadata: meta("native-base", "ate-workers", configuration.workerSelector),
    spec: {
      replicas: 1,
      workerImage: pins.substrate.microvmWorkerImage,
      sandboxClasses: [{ name: "microvm" as const }],
      template: {
        nodeSelector: { ...nodeLabels },
        tolerations: [] as Array<{
          key?: string;
          operator?: "Equal" | "Exists";
          value?: string;
          effect?: "NoSchedule" | "PreferNoSchedule" | "NoExecute";
        }>,
        resources: { requests: { cpu: "4", memory: "8Gi" }, limits: { cpu: "4", memory: "8Gi" } },
      },
    },
    status: {
      readyReplicas: 1,
      replicas: 1,
      sandboxClasses: [
        {
          name: "microvm",
          conditions: [{ type: "Resolved", status: "True" }],
        },
      ],
    },
  };
  const node = {
    metadata: meta("owned-node", undefined, { ...nodeLabels }),
    spec: {} as {
      unschedulable?: boolean;
      taints?: Array<{ key: string; value?: string; effect: string }>;
    },
    status: {
      nodeInfo: { bootID: crypto.randomUUID(), architecture: "amd64", operatingSystem: "linux" },
      conditions: [{ type: "Ready", status: "True" }],
    },
  };
  const worker = {
    metadata: meta("owned-worker", "ate-workers", { "ate.dev/worker-pool": pool.metadata.name }),
    spec: { nodeName: node.metadata.name, containers: [{ image: pool.spec.workerImage }] },
    status: { phase: "Running", conditions: [{ type: "Ready", status: "True" }] },
  };
  const namespace = {
    metadata: meta("kabiro", undefined, {
      "pod-security.kubernetes.io/enforce": "baseline",
      "ate.dev/api-access": "true",
    }),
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
    kind: "APIResourceList",
    apiVersion: "v1",
    groupVersion: "certificates.k8s.io/v1beta1",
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
    expect(args[0]).toBe("get");
    if (args[1] === "--raw") {
      if (args[2] === "/apis/certificates.k8s.io/v1beta1")
        return { exitCode: 0, stdout: JSON.stringify(podcertDiscovery), stderr: "" };
      return { exitCode: 1, stdout: "", stderr: "not found" };
    }
    const kind = args[1] ?? "";
    const val =
      kind === "pods"
        ? {
            items: [worker].filter((pod) => {
              const i = args.indexOf("-l");
              return (
                i < 0 ||
                Boolean(
                  args[i + 1]?.split(",").every((e) => {
                    const [k, v] = e.split("=");
                    return k && pod.metadata.labels[k] === v;
                  }),
                )
              );
            }),
          }
        : resources[kind as keyof typeof resources];
    if (!val) throw new Error("Unexpected preflight resource");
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

async function runReadOnly(f: Fixture) {
  const checks = await runPreflight(
    { configuration: f.configuration, releaseNamespace: "kabiro" },
    f.run,
  );
  expect(f.calls.every((a) => a[0] === "get")).toBe(true);
  return checks;
}

async function withTempDir<T>(prefix: string, fn: (dir: string) => Promise<T>) {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("native amd64 and ARM preflight pass only for matching ready pools, nodes, and workers without writes", async () => {
  const f = clusterFixture();
  const checks = await runReadOnly(f);
  expect(preflightExitCode(checks)).toBe(0);
  expect(checks.filter((c) => c.status === "PASS")).toHaveLength(4);
  expect(checks.find((c) => c.id === "native.assignment")?.status).toBe("WARN");
  expect(formatPreflight(checks)).toContain("4 passed, 1 warnings, 0 failed");
  expect(f.calls.some((a) => a.includes("secrets") || a.includes("pods/log"))).toBe(false);

  // ARM64 requires matching node & pool architecture
  const arm = clusterFixture();
  for (const attr of arm.configuration.runtime.version.attributes)
    if (attr.key === "architecture") attr.value = "arm64";
  arm.pool.spec.template.nodeSelector["kubernetes.io/arch"] = "arm64";
  arm.node.metadata.labels["kubernetes.io/arch"] = "arm64";
  arm.node.status.nodeInfo.architecture = "arm64";
  expect(preflightExitCode(await runReadOnly(arm))).toBe(0);
  arm.node.status.nodeInfo.architecture = "amd64";
  expect(preflightExitCode(await runReadOnly(arm))).toBe(1);
  arm.node.status.nodeInfo.architecture = "arm64";
  arm.pool.spec.template.nodeSelector["kubernetes.io/arch"] = "amd64";
  expect(preflightExitCode(await runReadOnly(arm))).toBe(1);

  // Unavailable native API observations fail closed
  const failed = await runPreflight(
    { configuration: nativeInstallationFixture(), releaseNamespace: "kabiro" },
    async () => ({ exitCode: 1, stdout: "", stderr: "forbidden" }),
  );
  expect(preflightExitCode(failed)).toBe(1);
  expect(failed.filter((c) => c.status === "FAIL")).toHaveLength(4);
});

test.each<[string, (f: Fixture) => void, string, number]>([
  [
    "missing PodCertificateRequest/ClusterTrustBundle API",
    (f) => {
      f.podcertDiscovery.resources = [];
    },
    "cluster.podcert",
    3,
  ],
  [
    "unresolved sandbox class on WorkerPool",
    (f) => {
      f.pool.status.sandboxClasses = [
        { name: "microvm", conditions: [{ type: "Resolved", status: "False" }] },
      ];
    },
    "native.capacity",
    -1,
  ],
  ["pool not ready", (f) => (f.pool.status.readyReplicas = 0), "", -1],
  ["architecture", (f) => (f.node.status.nodeInfo.architecture = "arm64"), "", -1],
  [
    "worker image",
    (f) => {
      const w = f.worker.spec.containers[0];
      if (!w) throw new Error("Missing worker");
      w.image = `registry.example/foreign@sha256:${"f".repeat(64)}`;
    },
    "",
    -1,
  ],
  ["capacity", (f) => (f.pool.spec.template.resources.limits.memory = "1Gi"), "", -1],
  ["storage", (f) => (f.storage.items = []), "", -1],
  [
    "release policy",
    (f) => (f.namespace.metadata.labels["pod-security.kubernetes.io/enforce"] = "restricted"),
    "",
    -1,
  ],
  [
    "other pool worker",
    (f) => (f.worker.metadata.labels["ate.dev/worker-pool"] = "another-pool"),
    "native.capacity",
    -1,
  ],
  [
    "missing API admission",
    (f) => delete f.namespace.metadata.labels["ate.dev/api-access"],
    "release.namespace",
    3,
  ],
  [
    "disabled API admission",
    (f) => (f.namespace.metadata.labels["ate.dev/api-access"] = "false"),
    "release.namespace",
    3,
  ],
])(
  "native preflight fails closed on %s without a privileged fallback",
  async (_name, mutate, failId, passCount) => {
    const f = clusterFixture();
    mutate(f);
    const checks = await runReadOnly(f);
    expect(preflightExitCode(checks)).toBe(1);
    expect(checks.some((c) => c.status === "FAIL")).toBe(true);
    if (failId) expect(checks.find((c) => c.id === failId)?.status).toBe("FAIL");
    if (passCount >= 0) expect(checks.filter((c) => c.status === "PASS")).toHaveLength(passCount);
  },
);

test("preflight CLI rejects obsolete switches and requires native configuration", () =>
  withTempDir("native-preflight-", async (dir) => {
    const file = join(dir, "configuration.json");
    const env = {
      KABIRO_SUBSTRATE_WORKSPACES_CONFIGURATION: file,
      KABIRO_PREFLIGHT_NAMESPACE: "kabiro",
      KABIRO_FORGEJO_PUBLIC_URL: "https://git.example",
      KABIRO_FORGEJO_API_URL: "http://forgejo.kabiro.svc:3000/api/v1/",
    };
    await writeFile(file, JSON.stringify(nativeInstallationFixture()));
    expect(preflightOptionsFromArguments(["--json"], env).json).toBe(true);
    expect(
      preflightOptionsFromArguments(
        ["--configuration", file, "--storage-class", "owned-posix"],
        env,
      ).storageClass,
    ).toBe("owned-posix");
    for (const args of [
      ["--read-only"],
      ["--architecture", "arm64"],
      ["--image", "legacy"],
      ["--probe-timeout-seconds", "10"],
    ])
      expect(() => preflightOptionsFromArguments(args, env)).toThrow();
    expect(() => preflightOptionsFromArguments([], {})).toThrow("KABIRO_SUBSTRATE");
  }));

test.each([
  [true, false],
  [true, true],
  [false, false],
])(
  "preflight CLI preserves operator selection or cleans projected connection, serviceAccount=%s, fails=%s",
  (serviceAccount, observationFails) =>
    withTempDir("native-preflight-client-", async (dir) => {
      const [configFile, operatorFile, traceFile] = [
        "configuration.json",
        "operator.json",
        "commands.jsonl",
      ].map((n) => join(dir, n)) as [string, string, string];
      const operatorConfig = '{"operator":"must remain unchanged"}';
      const f = clusterFixture();
      await writeFile(configFile, JSON.stringify(f.configuration));
      await writeFile(operatorFile, operatorConfig, { mode: 0o600 });
      await writeFile(
        join(dir, "kubectl"),
        `#!${process.execPath} --no-env-file
import assert from "node:assert/strict";
import { appendFileSync, readFileSync, statSync } from "node:fs";
import { dirname } from "node:path";
const args = process.argv.slice(2), file = process.env.KUBECONFIG;
appendFileSync(${JSON.stringify(traceFile)}, JSON.stringify({ args, file }) + "\\n");
if (${serviceAccount}) {
  assert.notEqual(file, ${JSON.stringify(operatorFile)});
  assert.deepEqual([statSync(file).mode & 0o777, statSync(dirname(file)).mode & 0o777], [0o600, 0o700]);
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), {
    apiVersion: "v1", kind: "Config", "current-context": "kabiro",
    clusters: [{ name: "kabiro", cluster: { server: "https://10.43.0.1:443", "certificate-authority": "/var/run/secrets/kubernetes.io/serviceaccount/ca.crt" } }],
    users: [{ name: "kabiro", user: { tokenFile: "/var/run/secrets/kubernetes.io/serviceaccount/token" } }],
    contexts: [{ name: "kabiro", context: { cluster: "kabiro", user: "kabiro" } }],
  });
  assert.deepEqual(args.slice(0, 4), ["--context", "kabiro", "--request-timeout=10s", "get"]);
  for (const k of ["KABIRO_AUTH_SECRET", "KABIRO_MODEL_API_KEY", "KABIRO_DATABASE_URL"]) assert.equal(process.env[k], undefined);
} else {
  assert.equal(file, ${JSON.stringify(operatorFile)});
  assert.equal(readFileSync(file, "utf8"), ${JSON.stringify(operatorConfig)});
  assert.deepEqual(args.slice(0, 4), ["--context", "operator", "--request-timeout=10s", "get"]);
}
const resources = ${JSON.stringify(f.resources)};
if (args[4] === "--raw") {
  if (args[5] === "/apis/certificates.k8s.io/v1beta1") {
    console.log(${JSON.stringify(JSON.stringify(f.podcertDiscovery))});
    process.exit(0);
  }
  process.exit(1);
}
if (${observationFails} && args[4] === "namespace") process.exit(1);
assert.ok(Object.hasOwn(resources, args[4]));
console.log(JSON.stringify(resources[args[4]]));
`,
        { mode: 0o700 },
      );
      const child = Bun.spawn(
        [
          process.execPath,
          "--no-env-file",
          "scripts/kubernetes/preflight.ts",
          ...(serviceAccount ? ["--service-account"] : []),
          "--json",
        ],
        {
          env: {
            ...process.env,
            PATH: `${dir}:${process.env["PATH"] ?? ""}`,
            KUBECONFIG: operatorFile,
            KABIRO_KUBERNETES_CONTEXT: "operator",
            KUBERNETES_SERVICE_HOST: "10.43.0.1",
            KUBERNETES_SERVICE_PORT: "443",
            KABIRO_SUBSTRATE_WORKSPACES_CONFIGURATION: configFile,
            KABIRO_PREFLIGHT_NAMESPACE: "kabiro",
            KABIRO_FORGEJO_PUBLIC_URL: "https://git.example",
            KABIRO_FORGEJO_API_URL: "http://forgejo.kabiro.svc:3000/api/v1/",
            KABIRO_AUTH_SECRET: "must-not-reach-kubectl",
            KABIRO_MODEL_API_KEY: "must-not-reach-kubectl",
            KABIRO_DATABASE_URL: "must-not-reach-kubectl",
          },
          stdin: "ignore",
          stdout: "pipe",
          stderr: "pipe",
        },
      );
      const [stdout, stderr, exitCode] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ]);
      expect(stderr).toBe("");
      const checks = JSON.parse(stdout) as Array<{ id: string; status: string }>;
      expect(checks.filter((c) => c.status === "PASS")).toHaveLength(observationFails ? 3 : 4);
      expect(
        checks.filter((c) => c.status === "FAIL").map(({ id, status }) => ({ id, status })),
      ).toEqual(observationFails ? [{ id: "release.namespace", status: "FAIL" }] : []);
      expect(exitCode).toBe(observationFails ? 1 : 0);
      const commands = (await readFile(traceFile, "utf8"))
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l) as { args: string[]; file: string });
      expect([
        commands.length,
        commands.every((c) => c.args[3] === "get"),
        new Set(commands.map((c) => c.file)).size,
      ]).toEqual([6, true, 1]);
      if (serviceAccount) for (const c of commands) await expect(access(c.file)).rejects.toThrow();
      expect(await readFile(operatorFile, "utf8")).toBe(operatorConfig);
    }),
);

test.each([
  ["writable directory", "writable", false],
  ["missing directory", "missing", true],
  ["read-only directory", "readonly", true],
] as const)(
  "verifyStateStorageWritable checks POSIX write/fsync/read/unlink for %s",
  async (_label, mode, shouldFail) =>
    withTempDir("kabiro-state-probe-", async (dir) => {
      const target = mode === "missing" ? join(dir, "absent") : dir;
      if (mode === "readonly") await chmod(dir, 0o500);
      try {
        if (shouldFail) {
          await expect(verifyStateStorageWritable(target)).rejects.toThrow();
        } else {
          await verifyStateStorageWritable(target);
          expect(await readdir(target)).toEqual([]);
        }
      } finally {
        if (mode === "readonly") await chmod(dir, 0o700);
      }
    }),
);

test.each([
  [
    "documented runtime taint",
    [{ key: "kabiro.dev/role", value: "runtime", effect: "NoSchedule" }],
    [],
    0,
  ],
  [
    "pool Equal toleration",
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
    "pool Exists toleration",
    [{ key: "dedicated", value: "anything", effect: "NoExecute" }],
    [{ key: "dedicated", operator: "Exists" as const }],
    0,
  ],
  [
    "PreferNoSchedule soft taint",
    [{ key: "spot", value: "true", effect: "PreferNoSchedule" }],
    [],
    0,
  ],
  [
    "untolerated NoSchedule taint",
    [{ key: "dedicated", value: "gpu", effect: "NoSchedule" }],
    [],
    1,
  ],
])(
  "preflight node taint admission handles %s",
  async (_label, taints, tolerations, expectedExit) => {
    const f = clusterFixture();
    f.node.spec.taints = taints;
    f.pool.spec.template.tolerations = tolerations;
    const checks = await runReadOnly(f);
    expect(preflightExitCode(checks)).toBe(expectedExit);
  },
);

test("reference deploy/substrate/worker-pool.yaml matches Vanilla Substrate v1.0.1 microvm WorkerPool and preflight", async () => {
  const manifest = parseYAML(await readFile("deploy/substrate/worker-pool.yaml", "utf8")) as {
    apiVersion: string;
    kind: string;
    metadata: { name: string; namespace: string; labels: Record<string, string> };
    spec: {
      replicas: number;
      workerImage: string;
      sandboxClasses: Array<{ name: "microvm" | "gvisor"; configRef?: { name: string } }>;
      template: {
        nodeSelector: Record<string, string>;
        tolerations: Array<{
          key?: string;
          operator?: "Equal" | "Exists";
          value?: string;
          effect?: "NoSchedule" | "PreferNoSchedule" | "NoExecute";
        }>;
        resources: {
          requests: { cpu: string; memory: string };
          limits: { cpu: string; memory: string };
        };
      };
    };
  };
  expect(manifest.apiVersion).toBe("ate.dev/v1");
  expect(manifest.kind).toBe("WorkerPool");
  expect(manifest.spec.workerImage).toBe(pins.substrate.microvmWorkerImage);
  expect(manifest.spec.sandboxClasses).toEqual([{ name: "microvm" }]);
  expect(manifest.spec.template.nodeSelector).toMatchObject({
    "kubernetes.io/os": "linux",
    "kabiro.dev/role": "runtime",
  });
  expect(manifest.spec.template.tolerations).toContainEqual({
    key: "kabiro.dev/role",
    operator: "Equal",
    value: "runtime",
    effect: "NoSchedule",
  });
  expect(manifest.spec.template.resources.requests).toEqual(
    manifest.spec.template.resources.limits,
  );
  const f = clusterFixture();
  f.pool.spec = { ...manifest.spec } as typeof f.pool.spec;
  const workerContainer = f.worker.spec.containers[0];
  if (!workerContainer) throw new Error("Missing worker container");
  workerContainer.image = manifest.spec.workerImage;
  f.node.metadata.labels["kabiro.dev/role"] = "runtime";
  f.node.spec.taints = [{ key: "kabiro.dev/role", value: "runtime", effect: "NoSchedule" }];
  expect(preflightExitCode(await runReadOnly(f))).toBe(0);
});

test.each([
  ["sealed OpenBao is unsealed", { initialized: true, sealed: true }, "unsealed", 1],
  ["unsealed OpenBao is no-op", { initialized: true, sealed: false }, "already-unsealed", 0],
  ["uninitialized OpenBao is skipped", { initialized: false, sealed: true }, "uninitialized", 0],
] as const)(
  "unsealOpenBao periodic seal recovery: %s",
  async (_label, sealStatus, expectedOutcome, expectedUnsealCalls) =>
    withTempDir("kabiro-unseal-", async (dir) => {
      const caFile = join(dir, "ca.crt");
      await writeFile(caFile, "fixture-ca");
      await writeFile(
        join(dir, "bootstrap.json"),
        JSON.stringify({ keys_base64: ["fixture-unseal-key"], root_token: "" }),
      );
      const unsealBodies: unknown[] = [];
      const outcome = await unsealOpenBao({
        directory: dir,
        address: "https://kabiro-openbao.kabiro.svc:8200",
        caFile,
        fetch: async (url, options) => {
          if (url.pathname === "/v1/sys/seal-status") return Response.json(sealStatus);
          if (url.pathname === "/v1/sys/unseal") {
            unsealBodies.push(JSON.parse(String(options.body ?? "null")));
            return Response.json({ sealed: false });
          }
          return new Response("not found", { status: 404 });
        },
      });
      expect(outcome).toBe(expectedOutcome);
      expect(unsealBodies).toHaveLength(expectedUnsealCalls);
      if (expectedUnsealCalls > 0) expect(unsealBodies[0]).toEqual({ key: "fixture-unseal-key" });
    }),
);
