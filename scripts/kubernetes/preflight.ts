// Read-only native installation preflight. No Actors, worker probes or namespaces
// are created. Actual Actor assignment and runtime qualification remain separate.

import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual, parseArgs } from "node:util";
import { z } from "zod";
import { runCommand, runEnvironmentCommand } from "#runtime-kubernetes/command";
import { kubernetesCommand, kubernetesConnectionEnvironment } from "#runtime-kubernetes/config";
import { serviceAccountConfiguration } from "#runtime-kubernetes/kubernetes-api";
import {
  type NativeArchitecture,
  nativeArchitecture,
  nativeRuntimeArchitecture,
  pinnedNativeSandboxSpec,
} from "#runtime-kubernetes/substrate-profile";
import { substrateResourceReservation } from "../../apps/kabiro/src/coding/runtime/substrate-resources";
import pins from "../../deploy/substrate/pins.json";
import { requireNativeForgeOrigin, requireNativeInstallation } from "../kabiro/native-installation";

export type Kubectl = (
  args: readonly string[],
  input?: string,
) => Promise<{ exitCode: number; stdout: string; stderr: string }>;
export type PreflightCheck = {
  id: string;
  status: "PASS" | "FAIL" | "WARN";
  message: string;
  fix?: string;
};
export type PreflightOptions = {
  configuration: ReturnType<typeof requireNativeInstallation>;
  storageClass?: string | undefined;
  releaseNamespace: string;
};
export const kubectl: Kubectl = (args, input) =>
  runCommand(kubernetesCommand(["--request-timeout=10s", ...args]), input, {
    timeoutMS: 15_000,
    outputBytes: 8 * 1024 * 1024,
  });

async function runConfiguredPreflight(options: PreflightOptions, serviceAccount: boolean) {
  if (!serviceAccount) return runPreflight(options);
  const directory = await mkdtemp(join(tmpdir(), "kabiro-preflight-"));
  try {
    const kubeconfig = join(directory, "config.json");
    await writeFile(kubeconfig, JSON.stringify(serviceAccountConfiguration()), {
      flag: "wx",
      mode: 0o600,
    });
    const environment = kubernetesConnectionEnvironment({
      ...process.env,
      KUBECONFIG: kubeconfig,
      KABIRO_KUBERNETES_CONTEXT: "kabiro",
    });
    return await runPreflight(options, (args, input) =>
      runEnvironmentCommand(
        kubernetesCommand(["--request-timeout=10s", ...args], environment),
        environment,
        { timeoutMS: 15_000, outputBytes: 8 * 1024 * 1024 },
        input,
      ),
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

const kubernetesMetadataSchema = z.object({
  name: z.string(),
  namespace: z.string().optional(),
  uid: z.uuid(),
  creationTimestamp: z.iso.datetime(),
  deletionTimestamp: z.string().optional(),
  labels: z.record(z.string(), z.string()).default({}),
  annotations: z.record(z.string(), z.string()).default({}),
});
const pinnedImageSchema = z.string().regex(/^[a-zA-Z0-9.:/_-]+@sha256:[a-f0-9]{64}$/);
const tolerationSchema = z.object({
  key: z.string().optional(),
  operator: z.enum(["Equal", "Exists"]).default("Equal"),
  value: z.string().optional(),
  effect: z.enum(["NoSchedule", "PreferNoSchedule", "NoExecute"]).optional(),
});
const taintSchema = z.object({
  key: z.string(),
  value: z.string().optional(),
  effect: z.string(),
});
const workerPoolSchema = z.object({
  metadata: kubernetesMetadataSchema,
  spec: z
    .object({
      replicas: z.number().int().min(0),
      workerImage: pinnedImageSchema,
      sandboxClasses: z.tuple([
        z
          .object({
            name: z.enum(["gvisor", "microvm"]),
            configRef: z
              .object({ name: z.string().min(1) })
              .loose()
              .optional(),
          })
          .loose(),
      ]),
      template: z
        .object({
          nodeSelector: z.record(z.string(), z.string()).default({}),
          tolerations: z.array(tolerationSchema).default([]),
          resources: z.object({
            requests: z.record(z.string(), z.string()),
            limits: z.record(z.string(), z.string()),
          }),
        })
        .loose(),
    })
    .loose(),
  status: z
    .object({ readyReplicas: z.number().int().optional(), replicas: z.number().int().optional() })
    .optional(),
});
const nodeSchema = z.object({
  metadata: z.object({
    name: z.string(),
    uid: z.string(),
    deletionTimestamp: z.string().optional(),
    labels: z.record(z.string(), z.string()),
  }),
  spec: z
    .object({
      unschedulable: z.boolean().optional(),
      taints: z.array(taintSchema).optional(),
    })
    .optional(),
  status: z.object({
    nodeInfo: z.object({
      bootID: z.string(),
      architecture: z.string(),
      operatingSystem: z.string(),
    }),
    conditions: z.array(z.object({ type: z.string(), status: z.string() })),
  }),
});
const podSchema = z.object({
  metadata: z.object({
    namespace: z.string(),
    deletionTimestamp: z.string().optional(),
    labels: z.record(z.string(), z.string()),
  }),
  spec: z.object({
    nodeName: z.string().optional(),
    containers: z.array(z.object({ image: z.string() })),
  }),
  status: z.object({
    phase: z.string().optional(),
    conditions: z.array(z.object({ type: z.string(), status: z.string() })).optional(),
  }),
});

function kubernetesResourceQuantity(
  value: string | number | undefined,
  resource: "cpu" | "memory",
) {
  if (value === undefined) return 0;
  if (String(value).length > 128)
    throw new Error("Kubernetes resource quantity exceeds preflight input bounds");
  const match = /^(\d+(?:\.\d*)?|\.\d+)([eE][+-]?\d+|[numkMGTPE]|[KMGTPE]i)?$/.exec(String(value));
  if (!match) throw new Error(`Invalid Kubernetes ${resource} resource quantity`);
  const suffix = match[2] ?? "";
  const exponents: Record<string, number> = {
    "": 0,
    n: -9,
    u: -6,
    m: -3,
    k: 3,
    M: 6,
    G: 9,
    T: 12,
    P: 15,
    E: 18,
  };
  const binary = suffix.endsWith("i") ? "KMGTPE".indexOf(suffix[0] ?? "") + 1 : 0;
  const exponent = binary
    ? 0
    : /^[eE][+-]?\d+$/.test(suffix)
      ? Number(suffix.slice(1))
      : exponents[suffix];
  if (exponent === undefined || Math.abs(exponent) > 1024)
    throw new Error("Kubernetes resource exponent exceeds preflight input bounds");
  const [whole = "", fraction = ""] = (match[1] ?? "").split(".");
  let numerator = BigInt(whole + fraction) * 1024n ** BigInt(binary);
  let denominator = 10n ** BigInt(fraction.length);
  if (exponent >= 0) numerator *= 10n ** BigInt(exponent);
  else denominator *= 10n ** BigInt(-exponent);
  if (resource === "cpu") numerator *= 1000n;
  const result = (numerator + denominator - 1n) / denominator;
  if (result > BigInt(Number.MAX_SAFE_INTEGER))
    throw new Error(`Kubernetes ${resource} quantity exceeds safe accounting`);
  return Number(result);
}

function requirePreflightSandbox(value: unknown) {
  const config = z
    .object({ metadata: kubernetesMetadataSchema.omit({ namespace: true }), spec: z.unknown() })
    .parse(value);
  if (
    config.metadata.name !== pins.gvisor.version ||
    config.metadata.deletionTimestamp ||
    !isDeepStrictEqual(config.spec, pinnedNativeSandboxSpec())
  )
    throw new Error("Native SandboxConfig differs from the admitted pinned profile");
}

function requirePreflightBasePool(
  poolsInput: unknown,
  selector: Record<string, string>,
  architecture: NativeArchitecture,
) {
  const selectorEntries = Object.entries(selector);
  if (selectorEntries.length === 0)
    throw new Error("Native preflight requires a non-empty WorkerPool selector");
  const pools = z
    .object({ items: z.array(z.unknown()) })
    .parse(poolsInput)
    .items.map((value) => workerPoolSchema.parse(value));
  const matching = pools.filter(
    (pool) =>
      !pool.metadata.labels["kabiro.dev/native-capacity"] &&
      selectorEntries.every(([key, value]) => pool.metadata.labels[key] === value),
  );
  const base = matching.length > 1 ? matching.filter((pool) => pool.spec.replicas > 0) : matching;
  if (base.length !== 1 || !base[0]?.metadata.namespace || base[0].metadata.deletionTimestamp)
    throw new Error("Native preflight requires its one original admitted WorkerPool");
  if (
    base[0].spec.template.nodeSelector["kubernetes.io/arch"] !==
      nativeArchitecture.parse(architecture) ||
    base[0].spec.template.nodeSelector["kubernetes.io/os"] !== "linux"
  )
    throw new Error("Original native WorkerPool differs from the installation architecture");
  return base[0];
}

function taintToleratedByPool(
  taint: z.infer<typeof taintSchema>,
  tolerations: readonly z.infer<typeof tolerationSchema>[],
): boolean {
  // PreferNoSchedule is a soft scheduling preference and does not prevent scheduling.
  if (taint.effect === "PreferNoSchedule") return true;
  // Documented runtime worker node pool taint is always accepted for runtime worker nodes.
  if (
    taint.key === "kabiro.dev/role" &&
    taint.value === "runtime" &&
    taint.effect === "NoSchedule"
  ) {
    return true;
  }
  return tolerations.some((toleration) => {
    if (toleration.effect && toleration.effect !== taint.effect) return false;
    if (toleration.operator === "Exists") {
      return !toleration.key || toleration.key === taint.key;
    }
    return toleration.key === taint.key && (toleration.value ?? "") === (taint.value ?? "");
  });
}

function preflightNodeReady(
  node: z.infer<typeof nodeSchema>,
  architecture: NativeArchitecture,
  tolerations: readonly z.infer<typeof tolerationSchema>[] = [],
) {
  const taints = node.spec?.taints ?? [];
  const taintsAccepted = taints.every((taint) => taintToleratedByPool(taint, tolerations));
  return Boolean(
    !node.metadata.deletionTimestamp &&
      node.metadata.labels["kubernetes.io/hostname"] !== undefined &&
      node.metadata.labels["kubernetes.io/arch"] === architecture &&
      node.metadata.labels["kubernetes.io/os"] === "linux" &&
      node.status.nodeInfo.bootID &&
      node.status.nodeInfo.architecture === architecture &&
      nativeArchitecture.safeParse(architecture).success &&
      node.status.nodeInfo.operatingSystem === "linux" &&
      !node.spec?.unschedulable &&
      taintsAccepted &&
      node.status.conditions.some((c) => c.type === "Ready" && c.status === "True") &&
      !node.status.conditions.some(
        (c) =>
          ["MemoryPressure", "DiskPressure", "PIDPressure"].includes(c.type) &&
          c.status !== "False",
      ),
  );
}

export async function runPreflight(
  options: PreflightOptions,
  run: Kubectl = kubectl,
): Promise<PreflightCheck[]> {
  const checks: PreflightCheck[] = [];
  const config = options.configuration;
  const architecture = nativeRuntimeArchitecture(config.runtime);
  const selector = Object.entries(config.workerSelector)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, value]) => `${key}=${value}`)
    .join(",");
  async function observe(id: string, operation: () => Promise<string>, fix: string) {
    try {
      checks.push({ id, status: "PASS", message: await operation() });
    } catch (cause) {
      checks.push({
        id,
        status: "FAIL",
        message: cause instanceof Error ? cause.message : "Native observation is unavailable",
        fix,
      });
    }
  }
  async function json(args: string[]) {
    const result = await run([...args, "-o", "json"]);
    if (result.exitCode !== 0) throw new Error("Kubernetes observation is unavailable");
    return JSON.parse(result.stdout) as unknown;
  }
  await observe(
    "cluster.podcert",
    async () => {
      const apiResourceListSchema = z.object({
        resources: z.array(z.object({ kind: z.string() })),
      });
      const found = new Set<string>();
      for (const path of ["/apis/certificates.k8s.io/v1beta1", "/apis/certificates.k8s.io/v1"]) {
        if (found.has("PodCertificateRequest") && found.has("ClusterTrustBundle")) break;
        const res = await run(["get", "--raw", path]);
        if (res.exitCode !== 0) continue;
        try {
          const parsed = apiResourceListSchema.parse(JSON.parse(res.stdout));
          for (const entry of parsed.resources) found.add(entry.kind);
        } catch {
          // Ignore malformed/unsupported discovery version and continue checking.
        }
      }
      if (!found.has("PodCertificateRequest") || !found.has("ClusterTrustBundle"))
        throw new Error(
          "Cluster is missing PodCertificateRequest and/or ClusterTrustBundle APIs required by Substrate v1.0.1 (on AKS, Kubernetes >= 1.37 is required)",
        );
      return "Cluster exposes PodCertificateRequest and ClusterTrustBundle APIs for Substrate mTLS identities";
    },
    "Use Kubernetes >= 1.37 (AKS 1.37+ enables both APIs natively) or enable PodCertificateRequest, ClusterTrustBundle, and ClusterTrustBundleProjection feature gates",
  );
  await observe(
    "native.sandbox",
    async () => {
      requirePreflightSandbox(await json(["get", "sandboxconfig", config.profile]));
      return "The SandboxConfig matches the exact pinned native ROOTFS profile";
    },
    "Install the pinned Substrate SandboxConfig; do not change its identity to hide a mismatch",
  );
  await observe(
    "native.capacity",
    async () => {
      const base = requirePreflightBasePool(
        await json(["get", "workerpools", "-A", "-l", selector]),
        config.workerSelector,
        architecture,
      );
      const reservation = substrateResourceReservation(config);
      const cpu = kubernetesResourceQuantity(base.spec.template.resources.limits["cpu"], "cpu");
      const memory = Math.floor(
        kubernetesResourceQuantity(base.spec.template.resources.limits["memory"], "memory") /
          1024 ** 2,
      );
      if (
        !Number.isFinite(cpu) ||
        !Number.isFinite(memory) ||
        cpu < reservation.cpuMilli ||
        memory < reservation.memoryMiB
      )
        throw new Error("The original native WorkerPool cannot admit the configured Actor limits");
      if (!base.status?.readyReplicas || base.status.readyReplicas < 1)
        throw new Error("The original native WorkerPool has no confirmed Ready replica");
      const nodesInput = await json(["get", "nodes"]);
      const nodes = z.object({ items: z.array(nodeSchema) }).parse(nodesInput).items;
      const readyNodes = nodes.filter(
        (node) =>
          Object.entries(base.spec.template.nodeSelector).every(
            ([key, value]) => node.metadata.labels[key] === value,
          ) && preflightNodeReady(node, architecture, base.spec.template.tolerations),
      );
      if (!readyNodes.length)
        throw new Error(
          `The original native WorkerPool has no suitable Ready linux/${architecture} node`,
        );
      const pods = z
        .object({ items: z.array(podSchema) })
        .parse(
          await json([
            "get",
            "pods",
            "-n",
            base.metadata.namespace ?? "",
            "-l",
            `ate.dev/worker-pool=${base.metadata.name}`,
          ]),
        ).items;
      if (
        !pods.some(
          (pod) =>
            pod.metadata.namespace === base.metadata.namespace &&
            pod.metadata.labels["ate.dev/worker-pool"] === base.metadata.name &&
            !pod.metadata.deletionTimestamp &&
            readyNodes.some((node) => node.metadata.name === pod.spec.nodeName) &&
            pod.spec.containers.some((container) => container.image === base.spec.workerImage) &&
            pod.status.phase === "Running" &&
            pod.status.conditions?.some(
              (condition) => condition.type === "Ready" && condition.status === "True",
            ),
        )
      )
        throw new Error(
          "The original native WorkerPool has no observed Ready worker Pod at its pinned image",
        );
      return `The original pinned WorkerPool has a Ready ${architecture} worker and finite Actor capacity`;
    },
    `Install and qualify the original native WorkerPool on a suitable joined ${architecture} node`,
  );
  await observe(
    "storage.class",
    async () => {
      const classes = z
        .object({
          items: z.array(
            z.object({
              metadata: z.object({
                name: z.string(),
                deletionTimestamp: z.string().optional(),
                annotations: z.record(z.string(), z.string()).optional(),
              }),
              provisioner: z.string(),
            }),
          ),
        })
        .parse(await json(["get", "storageclasses"])).items;
      const selected = classes.filter((value) =>
        options.storageClass
          ? value.metadata.name === options.storageClass
          : value.metadata.annotations?.["storageclass.kubernetes.io/is-default-class"] ===
              "true" ||
            value.metadata.annotations?.["storageclass.beta.kubernetes.io/is-default-class"] ===
              "true",
      );
      if (
        selected.length !== 1 ||
        !selected[0] ||
        selected[0].metadata.deletionTimestamp ||
        selected[0].provisioner === "kubernetes.io/no-provisioner"
      )
        throw new Error("Kabiro requires one explicit or default dynamic StorageClass");
      return `StorageClass ${selected[0].metadata.name} is selected; actual POSIX write/read is checked at bootstrap`;
    },
    "Select a dynamic RWO StorageClass that passes Kabiro's owned write/read check",
  );
  await observe(
    "release.namespace",
    async () => {
      const namespace = z
        .object({
          metadata: z.object({
            name: z.string(),
            labels: z.record(z.string(), z.string()).optional(),
          }),
        })
        .parse(await json(["get", "namespace", options.releaseNamespace]));
      if (namespace.metadata.name !== options.releaseNamespace)
        throw new Error("Release Namespace identity differs");
      if (namespace.metadata.labels?.["ate.dev/api-access"] !== "true")
        throw new Error(
          "The trusted Kabiro Namespace needs ate.dev/api-access=true for Substrate's official API NetworkPolicy",
        );
      if (namespace.metadata.labels?.["pod-security.kubernetes.io/enforce"] === "restricted")
        throw new Error(
          "The release's volume-ownership init containers require baseline Pod Security admission",
        );
      return "The selected release Namespace admits native API clients and the chart's bounded ownership init containers";
    },
    "Label only the trusted Kabiro Namespace ate.dev/api-access=true and use baseline Pod Security for this release",
  );
  checks.push({
    id: "native.assignment",
    status: "WARN",
    message:
      "No Actor was created. Runtime asset synchronization, TLS/egress and the actual assigned runtime still require the native live lane",
  });
  return checks;
}

export function formatPreflight(checks: readonly PreflightCheck[]) {
  const lines = checks.flatMap((check) => [
    `${check.status.padEnd(4)}  ${check.id}  ${check.message}`,
    ...(check.fix && check.status !== "PASS" ? [`      fix: ${check.fix}`] : []),
  ]);
  const count = (status: string) => checks.filter((check) => check.status === status).length;
  return [
    ...lines,
    "",
    `${count("PASS")} passed, ${count("WARN")} warnings, ${count("FAIL")} failed`,
  ].join("\n");
}
export function preflightExitCode(checks: readonly PreflightCheck[]) {
  return checks.some((check) => check.status === "FAIL") ? 1 : 0;
}
export function preflightOptionsFromArguments(
  argv: string[],
  environment: Record<string, string | undefined>,
) {
  const { values } = parseArgs({
    args: argv,
    options: {
      configuration: { type: "string" },
      "storage-class": { type: "string" },
      namespace: { type: "string" },
      "service-account": { type: "boolean" },
      json: { type: "boolean" },
    },
  });
  const env: Record<string, string | undefined> = {
    ...environment,
    KABIRO_SUBSTRATE_WORKSPACES_CONFIGURATION:
      values.configuration ?? environment["KABIRO_SUBSTRATE_WORKSPACES_CONFIGURATION"],
  };
  const configuration = requireNativeInstallation(env);
  requireNativeForgeOrigin(env, configuration);
  const releaseNamespace =
    values.namespace ?? env["KABIRO_PREFLIGHT_NAMESPACE"] ?? env["KABIRO_NAMESPACE"];
  if (!releaseNamespace || !/^[a-z0-9][a-z0-9-]{0,62}$/.test(releaseNamespace))
    throw new Error("Native preflight requires the exact Kabiro release Namespace");
  return {
    configuration,
    releaseNamespace,
    storageClass: values["storage-class"] ?? env["KABIRO_STORAGE_CLASS"],
    json: values.json ?? false,
    serviceAccount: values["service-account"] ?? false,
  };
}

if (import.meta.main) {
  try {
    const { json, serviceAccount, ...options } = preflightOptionsFromArguments(
      process.argv.slice(2),
      process.env,
    );
    const checks = await runConfiguredPreflight(options, serviceAccount);
    console.log(json ? JSON.stringify(checks, null, 2) : formatPreflight(checks));
    process.exitCode = preflightExitCode(checks);
  } catch {
    console.error(
      "Native preflight could not start; verify the installation configuration and credentials",
    );
    process.exitCode = 2;
  }
}
