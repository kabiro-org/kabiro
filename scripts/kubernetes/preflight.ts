// Read-only native installation preflight. No Actors, worker probes or namespaces are created.
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { z } from "zod";
import {
  type NativeArchitecture,
  nativeArchitecture,
  nativeRuntimeArchitecture,
} from "#runtime-kubernetes/substrate-profile";
import { substrateResourceReservation } from "../../apps/kabiro/src/coding/runtime/substrate-resources";
import { requireNativeForgeOrigin, requireNativeInstallation } from "../kabiro/native-installation";
import { runCommand, runEnvironmentCommand } from "./command";
import { kubernetesCommand, kubernetesConnectionEnvironment } from "./config";
import { serviceAccountConfiguration } from "./kubernetes-api";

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

const labelsSchema = z.record(z.string(), z.string());
const conditionSchema = z.object({ type: z.string(), status: z.string() });
const tolerationSchema = z.object({
  key: z.string().optional(),
  operator: z.enum(["Equal", "Exists"]).default("Equal"),
  value: z.string().optional(),
  effect: z.enum(["NoSchedule", "PreferNoSchedule", "NoExecute"]).optional(),
});
const taintSchema = z.object({ key: z.string(), value: z.string().optional(), effect: z.string() });
const workerPoolSchema = z.object({
  metadata: z.object({
    name: z.string(),
    namespace: z.string().optional(),
    deletionTimestamp: z.string().optional(),
    labels: labelsSchema.default({}),
  }),
  spec: z.object({
    replicas: z.number().int().min(0),
    workerImage: z.string().regex(/^[a-zA-Z0-9.:/_-]+@sha256:[a-f0-9]{64}$/),
    template: z.object({
      nodeSelector: labelsSchema.default({}),
      tolerations: z.array(tolerationSchema).default([]),
      resources: z.object({ limits: labelsSchema }),
    }),
  }),
  status: z
    .object({
      readyReplicas: z.number().int().optional(),
      sandboxClasses: z
        .array(z.object({ name: z.string(), conditions: z.array(conditionSchema).optional() }))
        .optional(),
    })
    .optional(),
});
const nodeSchema = z.object({
  metadata: z.object({
    name: z.string(),
    deletionTimestamp: z.string().optional(),
    labels: labelsSchema,
  }),
  spec: z
    .object({ unschedulable: z.boolean().optional(), taints: z.array(taintSchema).optional() })
    .optional(),
  status: z.object({
    nodeInfo: z.object({
      bootID: z.string(),
      architecture: z.string(),
      operatingSystem: z.string(),
    }),
    conditions: z.array(conditionSchema),
  }),
});
const podSchema = z.object({
  metadata: z.object({
    namespace: z.string(),
    deletionTimestamp: z.string().optional(),
    labels: labelsSchema,
  }),
  spec: z.object({
    nodeName: z.string().optional(),
    containers: z.array(z.object({ image: z.string() })),
  }),
  status: z.object({
    phase: z.string().optional(),
    conditions: z.array(conditionSchema).optional(),
  }),
});
const listOf = <T extends z.ZodTypeAny>(item: T) => z.object({ items: z.array(item) });

const EXPONENTS: Record<string, number> = {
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
function kubernetesResourceQuantity(
  value: string | number | undefined,
  resource: "cpu" | "memory",
) {
  if (value === undefined) return 0;
  const raw = String(value);
  const match =
    raw.length <= 128 && /^(\d+(?:\.\d*)?|\.\d+)([eE][+-]?\d+|[numkMGTPE]|[KMGTPE]i)?$/.exec(raw);
  if (!match) throw new Error(`Invalid Kubernetes ${resource} resource quantity`);
  const suffix = match[2] ?? "";
  const binary = suffix.endsWith("i") ? "KMGTPE".indexOf(suffix[0] ?? "") + 1 : 0;
  const exp = binary
    ? 0
    : /^[eE][+-]?\d+$/.test(suffix)
      ? Number(suffix.slice(1))
      : EXPONENTS[suffix];
  if (exp === undefined || Math.abs(exp) > 1024)
    throw new Error("Kubernetes resource exponent exceeds bounds");
  const [whole = "", frac = ""] = (match[1] ?? "").split(".");
  let num = BigInt(whole + frac) * 1024n ** BigInt(binary);
  let den = 10n ** BigInt(frac.length);
  if (exp >= 0) num *= 10n ** BigInt(exp);
  else den *= 10n ** BigInt(-exp);
  if (resource === "cpu") num *= 1000n;
  const result = (num + den - 1n) / den;
  if (result > BigInt(Number.MAX_SAFE_INTEGER))
    throw new Error(`Kubernetes ${resource} quantity exceeds safe bounds`);
  return Number(result);
}

function requirePreflightBasePool(
  poolsInput: unknown,
  selector: Record<string, string>,
  architecture: NativeArchitecture,
) {
  const entries = Object.entries(selector);
  if (!entries.length) throw new Error("Native preflight requires a non-empty WorkerPool selector");
  const matching = listOf(workerPoolSchema)
    .parse(poolsInput)
    .items.filter(
      (p) =>
        !p.metadata.labels["kabiro.dev/native-capacity"] &&
        entries.every(([k, v]) => p.metadata.labels[k] === v),
    );
  const base = matching.length > 1 ? matching.filter((p) => p.spec.replicas > 0) : matching;
  if (base.length !== 1 || !base[0]?.metadata.namespace || base[0].metadata.deletionTimestamp)
    throw new Error("Native preflight requires its one original admitted WorkerPool");
  if (
    base[0].spec.template.nodeSelector["kubernetes.io/arch"] !==
      nativeArchitecture.parse(architecture) ||
    base[0].spec.template.nodeSelector["kubernetes.io/os"] !== "linux"
  )
    throw new Error("Original native WorkerPool differs from the installation architecture");
  const unresolved = base[0].status?.sandboxClasses?.find((sc) =>
    sc.conditions?.some((c) => c.type === "Resolved" && c.status !== "True"),
  );
  if (unresolved)
    throw new Error(
      `WorkerPool sandboxClass "${unresolved.name}" failed to resolve its SandboxConfig`,
    );
  return base[0];
}

function taintTolerated(
  taint: z.infer<typeof taintSchema>,
  tolerations: readonly z.infer<typeof tolerationSchema>[],
) {
  if (taint.effect === "PreferNoSchedule") return true;
  if (taint.key === "kabiro.dev/role" && taint.value === "runtime" && taint.effect === "NoSchedule")
    return true;
  return tolerations.some((t) => {
    if (t.effect && t.effect !== taint.effect) return false;
    return t.operator === "Exists"
      ? !t.key || t.key === taint.key
      : t.key === taint.key && (t.value ?? "") === (taint.value ?? "");
  });
}

function preflightNodeReady(
  node: z.infer<typeof nodeSchema>,
  arch: NativeArchitecture,
  tolerations: readonly z.infer<typeof tolerationSchema>[] = [],
) {
  return Boolean(
    !node.metadata.deletionTimestamp &&
      node.metadata.labels["kubernetes.io/hostname"] !== undefined &&
      node.metadata.labels["kubernetes.io/arch"] === arch &&
      node.metadata.labels["kubernetes.io/os"] === "linux" &&
      node.status.nodeInfo.bootID &&
      node.status.nodeInfo.architecture === arch &&
      nativeArchitecture.safeParse(arch).success &&
      node.status.nodeInfo.operatingSystem === "linux" &&
      !node.spec?.unschedulable &&
      (node.spec?.taints ?? []).every((t) => taintTolerated(t, tolerations)) &&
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
  const arch = nativeRuntimeArchitecture(config.runtime);
  const selector = Object.entries(config.workerSelector)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${k}=${v}`)
    .join(",");
  const observe = async (id: string, op: () => Promise<string>, fix: string) => {
    try {
      checks.push({ id, status: "PASS", message: await op() });
    } catch (cause) {
      checks.push({
        id,
        status: "FAIL",
        message: cause instanceof Error ? cause.message : "Native observation is unavailable",
        fix,
      });
    }
  };
  const json = async (args: string[]) => {
    const res = await run([...args, "-o", "json"]);
    if (res.exitCode !== 0) throw new Error("Kubernetes observation is unavailable");
    return JSON.parse(res.stdout) as unknown;
  };

  await observe(
    "cluster.podcert",
    async () => {
      const apiSchema = z.object({ resources: z.array(z.object({ kind: z.string() })) });
      const found = new Set<string>();
      for (const path of ["/apis/certificates.k8s.io/v1beta1", "/apis/certificates.k8s.io/v1"]) {
        if (found.has("PodCertificateRequest") && found.has("ClusterTrustBundle")) break;
        const res = await run(["get", "--raw", path]);
        if (res.exitCode !== 0) continue;
        try {
          for (const e of apiSchema.parse(JSON.parse(res.stdout)).resources) found.add(e.kind);
        } catch {}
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
    "native.capacity",
    async () => {
      const base = requirePreflightBasePool(
        await json(["get", "workerpools", "-A", "-l", selector]),
        config.workerSelector,
        arch,
      );
      const reservation = substrateResourceReservation(config);
      const cpu = kubernetesResourceQuantity(base.spec.template.resources.limits["cpu"], "cpu");
      const mem = Math.floor(
        kubernetesResourceQuantity(base.spec.template.resources.limits["memory"], "memory") /
          1024 ** 2,
      );
      if (cpu < reservation.cpuMilli || mem < reservation.memoryMiB)
        throw new Error("The original native WorkerPool cannot admit the configured Actor limits");
      if (!base.status?.readyReplicas || base.status.readyReplicas < 1)
        throw new Error("The original native WorkerPool has no confirmed Ready replica");
      const readyNodes = listOf(nodeSchema)
        .parse(await json(["get", "nodes"]))
        .items.filter(
          (n) =>
            Object.entries(base.spec.template.nodeSelector).every(
              ([k, v]) => n.metadata.labels[k] === v,
            ) && preflightNodeReady(n, arch, base.spec.template.tolerations),
        );
      if (!readyNodes.length)
        throw new Error(`The original native WorkerPool has no suitable Ready linux/${arch} node`);
      const pods = listOf(podSchema).parse(
        await json([
          "get",
          "pods",
          "-n",
          base.metadata.namespace ?? "",
          "-l",
          `ate.dev/worker-pool=${base.metadata.name}`,
        ]),
      ).items;
      const hasReadyPod = pods.some(
        (p) =>
          p.metadata.namespace === base.metadata.namespace &&
          p.metadata.labels["ate.dev/worker-pool"] === base.metadata.name &&
          !p.metadata.deletionTimestamp &&
          readyNodes.some((n) => n.metadata.name === p.spec.nodeName) &&
          p.spec.containers.some((c) => c.image === base.spec.workerImage) &&
          p.status.phase === "Running" &&
          p.status.conditions?.some((c) => c.type === "Ready" && c.status === "True"),
      );
      if (!hasReadyPod)
        throw new Error(
          "The original native WorkerPool has no observed Ready worker Pod at its pinned image",
        );
      return `The original pinned WorkerPool has a Ready ${arch} worker and finite Actor capacity`;
    },
    `Install and qualify the original native WorkerPool on a suitable joined ${arch} node`,
  );

  await observe(
    "storage.class",
    async () => {
      const classes = listOf(
        z.object({
          metadata: z.object({
            name: z.string(),
            deletionTimestamp: z.string().optional(),
            annotations: labelsSchema.optional(),
          }),
          provisioner: z.string(),
        }),
      ).parse(await json(["get", "storageclasses"])).items;
      const selected = classes.filter((sc) =>
        options.storageClass
          ? sc.metadata.name === options.storageClass
          : sc.metadata.annotations?.["storageclass.kubernetes.io/is-default-class"] === "true" ||
            sc.metadata.annotations?.["storageclass.beta.kubernetes.io/is-default-class"] ===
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
      const ns = z
        .object({ metadata: z.object({ name: z.string(), labels: labelsSchema.optional() }) })
        .parse(await json(["get", "namespace", options.releaseNamespace]));
      if (ns.metadata.name !== options.releaseNamespace)
        throw new Error("Release Namespace identity differs");
      if (ns.metadata.labels?.["ate.dev/api-access"] !== "true")
        throw new Error(
          "The trusted Kabiro Namespace needs ate.dev/api-access=true for Substrate's official API NetworkPolicy",
        );
      if (ns.metadata.labels?.["pod-security.kubernetes.io/enforce"] === "restricted")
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
  const lines = checks.flatMap((c) => [
    `${c.status.padEnd(4)}  ${c.id}  ${c.message}`,
    ...(c.fix && c.status !== "PASS" ? [`      fix: ${c.fix}`] : []),
  ]);
  const n = (s: string) => checks.filter((c) => c.status === s).length;
  return [...lines, "", `${n("PASS")} passed, ${n("WARN")} warnings, ${n("FAIL")} failed`].join(
    "\n",
  );
}

export const preflightExitCode = (checks: readonly PreflightCheck[]) =>
  checks.some((c) => c.status === "FAIL") ? 1 : 0;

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
    let checks: PreflightCheck[];
    if (!serviceAccount) {
      checks = await runPreflight(options);
    } else {
      const dir = await mkdtemp(join(tmpdir(), "kabiro-preflight-"));
      try {
        const kubeconfig = join(dir, "config.json");
        await writeFile(kubeconfig, JSON.stringify(serviceAccountConfiguration()), {
          flag: "wx",
          mode: 0o600,
        });
        const env = kubernetesConnectionEnvironment({
          ...process.env,
          KUBECONFIG: kubeconfig,
          KABIRO_KUBERNETES_CONTEXT: "kabiro",
        });
        checks = await runPreflight(options, (args, input) =>
          runEnvironmentCommand(
            kubernetesCommand(["--request-timeout=10s", ...args], env),
            env,
            { timeoutMS: 15_000, outputBytes: 8 * 1024 * 1024 },
            input,
          ),
        );
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    }
    console.log(json ? JSON.stringify(checks, null, 2) : formatPreflight(checks));
    process.exitCode = preflightExitCode(checks);
  } catch {
    console.error(
      "Native preflight could not start; verify the installation configuration and credentials",
    );
    process.exitCode = 2;
  }
}
