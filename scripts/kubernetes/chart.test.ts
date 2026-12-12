import { expect, test } from "bun:test";
import { createPrivateKey, X509Certificate } from "node:crypto";
import { readFile } from "node:fs/promises";
import { parse, parseAllDocuments } from "yaml";
import imagePins from "../../deploy/helm/kabiro/image-pins.json";
import upstream from "../../upstream.json";
import { planSubstrateRouterAdmission } from "../runtime/substrate-profile";

const chart = "deploy/helm/kabiro";
const appImage = `registry.example/kabiro@sha256:${"a".repeat(64)}`;
const split = (s: string) => s.trim().split(/\s+/).filter(Boolean);
const set = (s: string) => split(s).flatMap((p) => ["--set", p]);
const setStr = (s: string) => split(s).flatMap((p) => ["--set-string", p]);
const localVals = set(
  `image=${appImage} publicURL=http://127.0.0.1:58000 forgejoPublicURL=https://git.example.com development=true`,
);
const edgeSpec =
  "development=false publicURL=https://kabiro.example.com forgejoPublicURL=https://git.example.com edge.enabled=true";
const edgeVals = set(edgeSpec);
const acmeSpec =
  "development=false publicURL= forgejoPublicURL= domain=factory.example.com tls.mode=acme tls.acme.email=ops@factory.example.com tls.acme.dnsProvider=azuredns tls.acme.credentialsSecret=dns-creds";
const nativeSecrets = set(
  "substrate.workspaceConfigurationSecret=native-workspaces substrate.provisionerTokenSecret=native-provisioner",
);
const extPgS3 = [
  ...set("postgres.enabled=false objectStorage.enabled=false"),
  ...setStr(
    "externalDatabase.existingSecret=ext-pg externalObjectStorage.endpoint=https://s3.example.com externalObjectStorage.bucket=kabiro-prod externalObjectStorage.existingSecret=ext-s3",
  ),
];
const ingressHosts = ["kabiro.example.com", "git.example.com", "*.runtime.kabiro.example.com"];

type Dict = Record<string, string>;
type Doc = Record<string, unknown>;
type Rule = {
  apiGroups?: string[];
  resources?: string[];
  resourceNames?: string[];
  verbs?: string[];
};
type PolicyPeer = {
  podSelector?: { matchLabels: Dict };
  namespaceSelector?: { matchLabels?: Dict };
  ipBlock?: { cidr: string };
};

const helmCache = new Map<string, Promise<{ stdout: string; stderr: string; exitCode: number }>>();
function helm(args: string[], nativeDefaults = true, cache = true) {
  const effective = [...args];
  if (effective[0] === "template" && nativeDefaults) {
    if (!effective.some((v) => v.startsWith("substrate.workspaceConfigurationSecret=")))
      effective.push("--set", "substrate.workspaceConfigurationSecret=native-workspaces");
    if (!effective.some((v) => v.startsWith("substrate.provisionerTokenSecret=")))
      effective.push("--set", "substrate.provisionerTokenSecret=native-provisioner");
  }
  const key = JSON.stringify(effective);
  let run = cache ? helmCache.get(key) : undefined;
  if (!run) {
    run = (async () => {
      const child = Bun.spawn(["helm", ...effective], { stdout: "pipe", stderr: "pipe" });
      const [stdout, stderr, exitCode] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ]);
      return { stdout, stderr, exitCode };
    })();
    if (cache) helmCache.set(key, run);
  }
  return run;
}

async function render(
  extra: string[] = [],
  opts: { release?: string; namespace?: string; base?: string[]; cache?: boolean } = {},
) {
  const ns = opts.namespace ? ["--namespace", opts.namespace] : [];
  const args = [
    "template",
    opts.release ?? "portable",
    chart,
    ...ns,
    ...(opts.base ?? localVals),
    ...extra,
  ];
  const res = await helm(args, true, opts.cache ?? true);
  if (res.exitCode !== 0) throw new Error(res.stderr);
  const all = parseAllDocuments(res.stdout).map((d) => {
    if (d.errors.length) throw d.errors[0];
    return d.toJSON() as Doc;
  });
  return { text: res.stdout, all };
}

const allOf = async (s = "", strS = "") => (await render([...set(s), ...setStr(strS)])).all;
let defaultRender: Promise<{ text: string; all: Doc[] }> | undefined;
async function defaultAll() {
  defaultRender ??= render([], { namespace: "kabiro-proof" });
  return (await defaultRender).all;
}

function at<T = unknown>(obj: unknown, path: string): T {
  let cur: unknown = obj;
  for (const key of path.split(".")) {
    if (cur == null || typeof cur !== "object") return undefined as T;
    cur = (cur as Record<string, unknown>)[key];
  }
  return cur as T;
}

const nameOf = (r: Doc | undefined) => at<string>(r, "metadata.name");
const annOf = (r: Doc | undefined, k: string) =>
  at<Dict | undefined>(r, "metadata.annotations")?.[k];
const find = (all: Doc[], kind: string, name?: string) =>
  all.find((r) => r["kind"] === kind && (!name || nameOf(r) === name));
const cfgOf = (all: Doc[], name = "portable-config") =>
  at<Dict>(find(all, "ConfigMap", name), "data");
const tplOf = (r: Doc | undefined) =>
  at<Doc | undefined>(
    r,
    r?.["kind"] === "CronJob" ? "spec.jobTemplate.spec.template" : "spec.template",
  );
const tplAnn = (r: Doc | undefined, k: string) =>
  at<Dict | undefined>(tplOf(r), "metadata.annotations")?.[k];
const podOf = (r: Doc | undefined) => at<Doc | undefined>(tplOf(r), "spec");
const c0 = (r: Doc | undefined) => at<Doc | undefined>(podOf(r), "containers.0");
const sts0 = (all: Doc[], role: string) => c0(find(all, "StatefulSet", `portable-${role}`));
const volOf = (r: Doc | undefined, name: string) =>
  at<Doc[] | undefined>(podOf(r), "volumes")?.find((v) => v["name"] === name);
const containersOf = (r: Doc | undefined) => [
  ...(at<Doc[] | undefined>(podOf(r), "initContainers") ?? []),
  ...(at<Doc[] | undefined>(podOf(r), "containers") ?? []),
];
const workloads = (all: Doc[]) =>
  all.filter((r) => ["Deployment", "StatefulSet", "Job", "CronJob"].includes(String(r["kind"])));
const policies = (all: Doc[]) => all.filter((r) => r["kind"] === "NetworkPolicy");
const b64 = (r: Doc | undefined, k: string) =>
  Buffer.from(at<Dict | undefined>(r, "data")?.[k] ?? "", "base64").toString();
const envMap = (c: Doc | undefined) =>
  Object.fromEntries(
    (
      at<Array<{ name: string; value?: string; valueFrom?: unknown }> | undefined>(c, "env") ?? []
    ).map((e) => [e.name, e.value ?? e.valueFrom]),
  );
const hasAll = (text: string, parts: string[]) => {
  for (const p of parts) expect(text).toContain(p);
};
const hasNone = (text: string, parts: string[]) => {
  for (const p of parts) expect(text).not.toContain(p);
};

test.concurrent("default local chart configuration, security, images, probes, and object storage invariants", async () => {
  const all = await defaultAll();
  const cfg = cfgOf(all);
  expect(cfg).toMatchObject({
    KABIRO_GIT_IMPORT_ORIGINS: "https://github.com,https://gitlab.com,https://codeberg.org",
    KABIRO_OBJECT_S3_ENDPOINT: "http://portable-objects.kabiro-proof.svc:3900",
    KABIRO_OBJECT_S3_BUCKET: "kabiro",
    KABIRO_OBJECT_S3_REGION: "garage",
    KABIRO_OPENBAO_URL: "https://portable-openbao.kabiro-proof.svc:8200",
    KABIRO_OPENBAO_CA_FILE: "/run/kabiro/openbao/ca.crt",
    KABIRO_BASE_URL: "http://127.0.0.1:58000",
    KABIRO_FORGEJO_PUBLIC_URL: "https://git.example.com",
    KABIRO_INTERNAL_URL: "http://portable-internal.kabiro-proof.svc:3000",
    KABIRO_FORGEJO_API_URL: "http://portable-forgejo.kabiro-proof.svc:3000/api/v1/",
    KABIRO_DEVELOPER_IDE_URL: "http://portable-developer-ide.kabiro-proof.svc:3000",
    KUBECONFIG: "/tmp/kabiro-kubernetes/config.json",
    KABIRO_KUBERNETES_CONTEXT: "kabiro",
  });
  expect(cfg["KABIRO_PULUMI_RUNNER_IMAGE"]).toBeUndefined();
  expect(cfg["KABIRO_ZERO_CACHE_URL"]).toBeUndefined();
  expect(cfg["KABIRO_ZERO_CACHE_PUBLIC_URL"]).toBeUndefined();
  expect(cfg["KABIRO_STARTER_IMAGES"]).toBeUndefined();
  expect(cfg["KABIRO_AUTH_COOKIE_PREFIX"]).toMatch(/^kabiro-[a-f0-9]{16}$/);
  expect(
    Object.keys(cfg).some(
      (k) => k.startsWith("KABIRO_KABIROBOX") || k === "KABIRO_EXECUTION_RESERVE_TARGET",
    ),
  ).toBe(false);
  expect(imagePins.deployRunner).toMatch(/@sha256:[a-f0-9]{64}$/);
  expect(imagePins).not.toHaveProperty("zero");
  hasNone(JSON.stringify(all), ["8210", "atenet-client"]);
  expect(find(all, "StatefulSet", "portable-zero")).toBeUndefined();
  expect(find(all, "Service", "portable-zero")).toBeUndefined();
  expect(find(all, "Service", "portable-openbao-recovery")).toBeUndefined();
  expect(find(all, "Job", "portable-maintenance")).toBeUndefined();
  expect(find(all, "PodDisruptionBudget")).toBeUndefined();

  const values = parse(await readFile(`${chart}/values.yaml`, "utf8"));
  expect(values).not.toHaveProperty("kabirobox");
  expect(values).not.toHaveProperty("executionReserveTarget");
  expect(values).not.toHaveProperty("zero");
  expect(values).not.toHaveProperty("zeroSize");
  expect(values).not.toHaveProperty("zeroSyncWorkers");
  expect(values).not.toHaveProperty("developmentZeroURL");
  expect(values.stateSize).toBe("8Gi");
  expect(values.openbao).not.toHaveProperty("recovery");
  expect(values.deployRunner.enabled).toBe(false);
  expect(values.backup.openbao.excludeUnsealKey).toBe(false);

  expect(at(find(all, "Service", "portable-internal"), "spec.publishNotReadyAddresses")).toBe(true);
  expect(at(find(all, "Service", "portable-kabiro"), "spec.publishNotReadyAddresses")).not.toBe(
    true,
  );
  expect(at(find(all, "Service", "portable-objects"), "spec.type")).toBe("ClusterIP");
  expect(at(find(all, "Service", "portable-developer-ide"), "spec")).toMatchObject({
    type: "ClusterIP",
    ports: [{ name: "http", port: 3000, targetPort: "http" }],
  });
  const ide = find(all, "Deployment", "portable-developer-ide");
  expect(at(podOf(ide), "automountServiceAccountToken")).toBe(false);
  expect(at(podOf(ide), "enableServiceLinks")).toBe(false);
  expect(c0(ide)).toMatchObject({
    name: "developer-ide",
    securityContext: {
      runAsUser: 1000,
      runAsGroup: 1000,
      runAsNonRoot: true,
      readOnlyRootFilesystem: true,
      allowPrivilegeEscalation: false,
      capabilities: { drop: ["ALL"] },
      seccompProfile: { type: "RuntimeDefault" },
    },
    readinessProbe: { httpGet: { path: "/", port: "http" } },
    livenessProbe: { httpGet: { path: "/", port: "http" } },
  });

  // Application Deployment: Recreate, unprivileged, own-state, probes, secrets, Router mTLS
  const app = find(all, "Deployment", "portable");
  const appPod = podOf(app);
  const appMain = c0(app);
  expect(at(app, "spec.strategy")).toEqual({ type: "Recreate" });
  expect(at(app, "spec.progressDeadlineSeconds")).toBe(1_200);
  expect(tplAnn(app, "kabiro.dev/upgrade-revision")).toBeUndefined();
  expect(at(appPod, "serviceAccountName")).toBe("portable");
  expect(at(appPod, "terminationGracePeriodSeconds")).toBe(120);
  expect(at(appPod, "securityContext.fsGroup")).toBeUndefined();
  const readyHttp = { path: "/health/ready?installation=complete", port: 3000 };
  expect(appMain).toMatchObject({
    command: ["bun", "scripts/kubernetes/start.ts"],
    securityContext: {
      runAsUser: 1000,
      runAsNonRoot: true,
      readOnlyRootFilesystem: true,
      allowPrivilegeEscalation: false,
      capabilities: { drop: ["ALL"] },
    },
    startupProbe: { httpGet: readyHttp },
    readinessProbe: { httpGet: readyHttp },
  });
  expect(at(appMain, "startupProbe.exec")).toBeUndefined();
  expect(at(appMain, "readinessProbe.exec")).toBeUndefined();
  const sp = at<{ periodSeconds: number; failureThreshold: number }>(appMain, "startupProbe");
  expect(sp.periodSeconds * sp.failureThreshold).toBeGreaterThanOrEqual(1_200);
  expect(envMap(appMain)).toMatchObject({
    KABIRO_SUBSTRATE_WORKSPACES_CONFIGURATION:
      "/run/kabiro/substrate-configuration/configuration.json",
    KABIRO_OBJECT_S3_ACCESS_KEY_ID: {
      secretKeyRef: { name: "portable-objects", key: "access-key-id" },
    },
    KABIRO_OBJECT_S3_SECRET_ACCESS_KEY: {
      secretKeyRef: { name: "portable-objects", key: "secret-access-key" },
    },
  });

  const ownState = at<Doc>(appPod, "initContainers.0");
  expect(ownState).toMatchObject({
    name: "own-state",
    image: at(appMain, "image"),
    securityContext: { runAsUser: 0, capabilities: { add: ["CHOWN", "DAC_OVERRIDE", "FOWNER"] } },
    volumeMounts: [{ name: "state", mountPath: "/var/lib/kabiro" }],
  });
  const ownScript = at<string[]>(ownState, "command").at(-1) ?? "";
  expect(ownScript).toContain('test -e "$marker" && exit 0');
  expect(ownScript.indexOf("chown -R 1000:1000 /var/lib/kabiro")).toBeLessThan(
    ownScript.indexOf(': > "$marker"'),
  );
  for (const wf of [".github/workflows/checks.yaml", ".github/workflows/images.yaml"])
    expect(await readFile(wf, "utf8")).toContain("--user 1000:1000");

  expect(JSON.stringify(at(appPod, "volumes"))).toContain('"secretName":"native-provisioner"');
  expect(volOf(app, "substrate-control")).toEqual({
    name: "substrate-control",
    projected: {
      defaultMode: 0o444,
      sources: [
        {
          podCertificate: {
            signerName: "podidentity.podcert.ate.dev/identity",
            keyType: "ECDSAP256",
            credentialBundlePath: "credential-bundle.pem",
          },
        },
        {
          serviceAccountToken: {
            audience: "api.ate-system.svc",
            expirationSeconds: 600,
            path: "token",
          },
        },
        {
          clusterTrustBundle: {
            signerName: "servicedns.podcert.ate.dev/identity",
            labelSelector: { matchLabels: { "podcert.ate.dev/canarying": "live" } },
            path: "ca.pem",
          },
        },
      ],
    },
  });
  expect(at(appMain, "volumeMounts")).toContainEqual({
    name: "substrate-control",
    mountPath: "/run/kabiro/substrate-control",
    readOnly: true,
  });
  for (const c of at<Doc[]>(appPod, "containers"))
    for (const m of at<Doc[] | undefined>(c, "volumeMounts") ?? [])
      if (m["name"] === "substrate-control") {
        expect(c["name"]).toBe("kabiro");
        expect(m["subPath"]).toBeUndefined();
        expect(m["readOnly"]).toBe(true);
      }
  for (const c of at<Doc[]>(appPod, "initContainers"))
    expect(
      (at<Doc[] | undefined>(c, "volumeMounts") ?? []).some(
        (m) => m["name"] === "substrate-control",
      ),
    ).toBe(false);
  for (const r of all.filter((r) => r !== app))
    expect(JSON.stringify(r)).not.toContain("podidentity.podcert.ate.dev/identity");
  expect(all.some((r) => nameOf(r) === "atenet-router")).toBe(false);

  // No Docker/hostPath/hostNetwork; 5 StatefulSets automount=false; replicas=1; pinned digests
  const forbiddenHost = split(
    "docker.sock hostPath host.orb.internal host.docker.internal orbstack hostNetwork",
  );
  for (const r of all.filter((r) => at(r, "spec.template")))
    hasNone(JSON.stringify(r["spec"]), forbiddenHost);
  const statefulSets = all.filter((r) => r["kind"] === "StatefulSet");
  expect(statefulSets).toHaveLength(5);
  for (const s of statefulSets) expect(at(podOf(s), "automountServiceAccountToken")).toBe(false);
  for (const w of workloads(all))
    if (w["kind"] === "Deployment" || w["kind"] === "StatefulSet")
      expect(at(w, "spec.replicas")).toBe(1);
  const pinnedRoles: Dict = {
    postgres: imagePins.postgres,
    forgejo: imagePins.forgejo,
    openbao: imagePins.openbao,
    objects: imagePins.garage,
  };
  for (const [role, img] of Object.entries(pinnedRoles)) {
    expect(at(sts0(all, role), "image")).toBe(img);
    expect(img).toMatch(/@sha256:[a-f0-9]{64}$/);
  }
  const pinnedWorkloads = workloads(all).filter(
    (w) => nameOf(w) !== "portable" && !["Job", "CronJob"].includes(String(w["kind"])),
  );
  for (const w of pinnedWorkloads)
    for (const c of containersOf(w)) expect(c["image"]).toMatch(/@sha256:[a-f0-9]{64}$/);

  // Object storage Secret & PVC retained; OpenBao TLS CA/leaf
  const objSecret = find(all, "Secret", "portable-objects");
  expect(b64(objSecret, "access-key-id")).toMatch(/^GK[a-f0-9]{32}$/);
  for (const k of ["secret-access-key", "rpc-secret"])
    expect(b64(objSecret, k)).toMatch(/^[a-f0-9]{64}$/);
  for (const kept of [objSecret, find(all, "PersistentVolumeClaim", "portable-objects")])
    expect(annOf(kept, "helm.sh/resource-policy")).toBe("keep");
  hasAll(await readFile(`${chart}/templates/objects.yaml`, "utf8"), [
    'lookup "v1" "Secret"',
    "Refusing to replace access to existing file data",
  ]);
  const baoTls = find(all, "Secret", "portable-openbao-tls");
  const baoCa = new X509Certificate(b64(baoTls, "ca.crt"));
  const baoLeaf = new X509Certificate(b64(baoTls, "tls.crt"));
  expect(baoCa.ca).toBe(true);
  expect(baoLeaf.ca).toBe(false);
  expect(baoLeaf.verify(baoCa.publicKey)).toBe(true);
  expect(baoLeaf.issuer).toBe(baoCa.subject);
  expect(baoLeaf.subject).not.toBe(baoCa.subject);
  expect(baoLeaf.checkIP("127.0.0.1")).toBe("127.0.0.1");

  // Postgres & OpenBao probes, Postgres args, long-running probe invariants
  const pg = sts0(all, "postgres");
  expect(pg).toMatchObject({
    startupProbe: { exec: { command: split("pg_isready -U kabiro -d kabiro -t 3") } },
    readinessProbe: { tcpSocket: { port: 5432 } },
    livenessProbe: {
      tcpSocket: { port: 5432 },
      timeoutSeconds: 10,
      periodSeconds: 20,
      failureThreshold: 6,
    },
  });
  expect(at(pg, "readinessProbe.exec")).toBeUndefined();
  expect(at<number>(pg, "startupProbe.timeoutSeconds")).toBeGreaterThanOrEqual(5);
  const pgArgs = at<string[]>(pg, "args");
  expect(pgArgs[0]).toBe("postgres");
  const pgCfg = Object.fromEntries(
    pgArgs.flatMap((a, i) => (pgArgs[i - 1] === "-c" ? [a.split("=", 2)] : [])),
  );
  expect(pgCfg["wal_level"]).toBeUndefined();
  expect(pgCfg).toMatchObject({
    tcp_keepalives_idle: "30",
    tcp_keepalives_interval: "10",
    tcp_keepalives_count: "3",
    tcp_user_timeout: "60000",
    client_connection_check_interval: "1000",
    idle_session_timeout: "0",
  });
  const bao = sts0(all, "openbao");
  expect(at(bao, "livenessProbe")).toEqual({
    tcpSocket: { port: 8200 },
    periodSeconds: 20,
    timeoutSeconds: 10,
    failureThreshold: 6,
  });
  hasAll(at<string[]>(bao, "startupProbe.exec.command").join(" "), [
    "bao status -address=https://",
    "-ca-cert=/bao/tls/ca.crt",
    'test "$result" -eq 0 -o "$result" -eq 2',
  ]);
  const baoReadyCmd = at<string[]>(bao, "readinessProbe.exec.command").join(" ");
  hasAll(baoReadyCmd, ["bao status -address=https://", "-ca-cert=/bao/tls/ca.crt"]);
  expect(baoReadyCmd).not.toContain("-eq 2");
  expect(
    tplAnn(find(all, "StatefulSet", "portable-objects"), "kabiro.dev/upgrade-revision"),
  ).toBeUndefined();
  const longRunning = workloads(all).filter(
    (w) => !["Job", "CronJob"].includes(String(w["kind"])) && nameOf(w) !== "portable-backup-store",
  );
  for (const w of longRunning) {
    const c = c0(w);
    const live = at<{ periodSeconds: number; failureThreshold: number; timeoutSeconds: number }>(
      c,
      "livenessProbe",
    );
    expect(live).toBeDefined();
    expect(at(c, "readinessProbe")).toBeDefined();
    expect(live).not.toEqual(at(c, "readinessProbe"));
    expect(live.timeoutSeconds).toBeGreaterThanOrEqual(10);
    expect(live.periodSeconds * live.failureThreshold).toBeGreaterThanOrEqual(120);
  }
  for (const n of split("portable portable-forgejo portable-openbao"))
    expect(at(c0(workloads(all).find((w) => nameOf(w) === n)), "startupProbe")).toBeDefined();
});

test.concurrent("workload security contexts, root init allowlist, and non-root image UIDs", async () => {
  const found = workloads(await allOf("maintenance.fenceOnUpgrade=true"));
  const expectedNames = split(
    "portable portable-backup portable-backup-store portable-developer-ide portable-forgejo portable-maintenance portable-objects portable-openbao portable-postgres portable-preflight portable-voice",
  );
  expect(found.map(nameOf).sort()).toEqual(expectedNames);
  const roots: string[] = [];
  const addedCaps: string[] = [];
  for (const w of found) {
    expect(at(podOf(w), "securityContext.seccompProfile.type")).toBe("RuntimeDefault");
    for (const c of containersOf(w)) {
      expect(c["securityContext"]).toMatchObject({
        allowPrivilegeEscalation: false,
        capabilities: { drop: ["ALL"] },
        readOnlyRootFilesystem: true,
        seccompProfile: { type: "RuntimeDefault" },
      });
      if (at(c, "securityContext.runAsNonRoot") !== true) roots.push(`${nameOf(w)}/${c["name"]}`);
    }
    for (const init of at<Doc[] | undefined>(podOf(w), "initContainers") ?? [])
      addedCaps.push(...(at<string[] | undefined>(init, "securityContext.capabilities.add") ?? []));
  }
  expect(roots.sort()).toEqual(
    split("portable-backup/own-backup portable-openbao/own-data portable/own-state"),
  );
  expect(new Set(addedCaps)).toEqual(new Set(["CHOWN", "DAC_OVERRIDE", "FOWNER"]));
  const uids: Record<string, number> = {
    "portable-postgres": 999,
    "portable-forgejo": 1000,
    "portable-openbao": 100,
    "portable-objects": 1000,
    "portable-backup": 1000,
  };
  for (const [name, uid] of Object.entries(uids))
    expect(at(podOf(found.find((w) => nameOf(w) === name)), "securityContext.runAsUser")).toBe(uid);
});

test.concurrent("RBAC grants for application, preflight test hook, and backup are strictly least-privilege", async () => {
  const all = await defaultAll();
  const bindingFor = (sa: string) =>
    all.find(
      (r) =>
        r["kind"] === "ClusterRoleBinding" &&
        (at<Array<{ kind: string; name: string }> | undefined>(r, "subjects") ?? []).some(
          (s) => s.kind === "ServiceAccount" && s.name === sa,
        ),
    );
  const appSa = at<string>(podOf(find(all, "Deployment", "portable")), "serviceAccountName");
  // By default (deployRunner.enabled=false), Kabiro receives ZERO ClusterRole / ClusterRoleBinding —
  // only a pure least-privilege namespace-scoped Role inside the release Namespace.
  expect(bindingFor(appSa)).toBeUndefined();
  expect(find(all, "ClusterRole", "kabiro-proof-portable")).toBeUndefined();
  expect(find(all, "ClusterRoleBinding", "kabiro-proof-portable")).toBeUndefined();
  const appRoleBinding = find(all, "RoleBinding", "portable");
  expect(at(appRoleBinding, "subjects")).toEqual([
    { kind: "ServiceAccount", name: appSa, namespace: "kabiro-proof" },
  ]);
  const role = find(all, "Role", at<string>(appRoleBinding, "roleRef.name"));
  expect(nameOf(role)).toBe("portable");
  const rules = at<Rule[]>(role, "rules");
  expect(rules.length).toBeGreaterThan(0);
  const granted = (g: string, res: string) =>
    rules
      .filter((r) => r.apiGroups?.includes(g) && r.resources?.includes(res))
      .flatMap((r) => r.verbs ?? [])
      .sort();
  expect(rules.filter((r) => r.apiGroups?.includes("ate.dev"))).toEqual([]);
  expect(granted("", "namespaces")).toEqual([]);
  expect(granted("", "namespaces/finalize")).toEqual([]);
  expect(granted("", "pods")).toEqual(["delete", "get"]);
  expect(granted("", "secrets")).toEqual(["create", "get", "patch"]);
  expect(granted("", "pods/exec")).toEqual(["create", "get"]);
  expect(granted("", "pods/portforward")).toEqual([]);
  expect(granted("", "pods/log")).toEqual([]);
  expect(granted("", "serviceaccounts")).toEqual(["get"]);
  expect(granted("", "nodes")).toEqual([]);
  expect(granted("ate.dev", "workerpools")).toEqual([]);
  expect(granted("ate.dev", "sandboxconfigs")).toEqual([]);
  expect(granted("metrics.k8s.io", "pods")).toEqual([]);
  expect(granted("", "events")).toEqual([]);
  expect(granted("storage.k8s.io", "storageclasses")).toEqual([]);
  for (const [group, resource] of [
    ["", "persistentvolumeclaims"],
    ["", "persistentvolumes"],
    ["", "services"],
    ["", "configmaps"],
    ["", "replicationcontrollers"],
    ["apps", "deployments"],
    ["apps", "replicasets"],
    ["apps", "daemonsets"],
    ["apps", "statefulsets"],
    ["batch", "jobs"],
    ["batch", "cronjobs"],
    ["networking.k8s.io", "networkpolicies"],
  ] as const) {
    expect(granted(group, resource)).toEqual([]);
  }
  for (const r of rules) {
    for (const v of split("* list update watch deletecollection escalate impersonate"))
      expect(r.verbs).not.toContain(v);
    for (const bad of split("* clusterroles clusterrolebindings roles rolebindings"))
      expect(r.resources).not.toContain(bad);
    expect(r.apiGroups).not.toContain("*");
  }

  const hooks = all.filter((r) => annOf(r, "helm.sh/hook") === "test");
  expect(hooks.map((r) => r["kind"])).toEqual(["Job"]);
  const pfJob = hooks[0];
  hasNone(JSON.stringify(pfJob?.["spec"]), ['privileged":true', "hostPath"]);
  expect(at(c0(pfJob), "command")).toEqual(
    split("bun scripts/kubernetes/preflight.ts --service-account"),
  );
  expect(annOf(pfJob, "helm.sh/hook-delete-policy")?.split(",")).toContain("hook-succeeded");
  const pfSa = at<string>(podOf(pfJob), "serviceAccountName");
  const pfBind = bindingFor(pfSa);
  const pfRole = find(all, "ClusterRole", at<string>(pfBind, "roleRef.name"));
  for (const r of at<Rule[]>(pfRole, "rules")) {
    expect(r.verbs).not.toContain("update");
    expect(r.verbs).not.toContain("patch");
  }
  const pfDeps = [find(all, "ServiceAccount", pfSa), pfBind, pfRole].filter((r): r is Doc =>
    Boolean(r),
  );
  expect(pfDeps).toHaveLength(3);
  for (const dep of pfDeps) {
    expect(annOf(dep, "helm.sh/hook")).toBeUndefined();
    expect(annOf(dep, "helm.sh/hook-delete-policy")?.split(",") ?? []).not.toContain(
      "hook-succeeded",
    );
  }

  expect(at(find(all, "Role", "portable-backup"), "rules")).toEqual([
    {
      apiGroups: [""],
      resources: ["pods"],
      resourceNames: ["portable-postgres-0", "portable-forgejo-0"],
      verbs: ["get"],
    },
    {
      apiGroups: [""],
      resources: ["pods/exec"],
      resourceNames: ["portable-postgres-0", "portable-forgejo-0"],
      verbs: ["get", "create"],
    },
  ]);
  expect(at(find(all, "RoleBinding", "portable-backup"), "subjects")).toEqual([
    { kind: "ServiceAccount", name: "portable-backup" },
  ]);
  expect(JSON.stringify(find(all, "ClusterRoleBinding"))).not.toContain("portable-backup");
});

test.concurrent("default backup schedule, store, scripts, image pins, AppRole login, remote override, and disable", async () => {
  const all = await defaultAll();
  expect(find(all, "PersistentVolumeClaim", "portable-backup")).toBeUndefined();
  expect(at(find(all, "StatefulSet", "portable-backup-store"), "spec")).toMatchObject({
    persistentVolumeClaimRetentionPolicy: { whenDeleted: "Retain" },
    volumeClaimTemplates: [
      { metadata: { name: "store" }, spec: { resources: { requests: { storage: "40Gi" } } } },
    ],
  });
  const cron = find(all, "CronJob");
  expect(at(cron, "spec")).toMatchObject({ schedule: "17 2 * * *", concurrencyPolicy: "Forbid" });
  const pod = podOf(cron);
  const runner = c0(cron);
  const inits = at<Doc[]>(pod, "initContainers");
  expect(inits.map((c) => c["name"])).toEqual(["own-backup", "stage-kubectl", "stage-bao"]);
  expect(at<Doc[]>(pod, "containers").map((c) => c["name"])).toEqual(["backup"]);
  expect(at(runner, "command")).toEqual(["sh", "/scripts/run.sh"]);
  expect(at(inits[1], "command")).toEqual(split("cp /usr/local/bin/kubectl /tools/kubectl"));
  expect(at(inits[2], "command")).toEqual(split("cp /usr/bin/bao /tools/bao"));
  for (const c of inits.slice(1))
    expect(c["volumeMounts"]).toEqual([{ name: "tools", mountPath: "/tools" }]);
  const allC = containersOf(cron);
  const mounting = (vol: string) =>
    allC
      .filter((c) =>
        (at<Doc[] | undefined>(c, "volumeMounts") ?? []).some((m) => m["name"] === vol),
      )
      .map((c) => c["name"]);
  expect(mounting("backup")).toEqual(["own-backup", "backup"]);
  expect(mounting("state")).toEqual(["backup"]);
  expect(mounting("openbao-login")).toEqual(["backup"]);
  const rMounts = at<Doc[]>(runner, "volumeMounts");
  expect(rMounts).toEqual(
    expect.arrayContaining([
      { name: "tools", mountPath: "/tools", readOnly: true },
      { name: "openbao-login", mountPath: "/openbao-login", readOnly: true },
    ]),
  );
  expect(rMounts.find((m) => m["name"] === "state")?.["readOnly"]).toBe(true);
  expect(rMounts.some((m) => m["name"] === "openbao-token")).toBe(false);
  expect(
    at<Doc[]>(pod, "volumes").flatMap((v) =>
      v["persistentVolumeClaim"] ? [v["persistentVolumeClaim"]] : [],
    ),
  ).toEqual([
    { claimName: "store-portable-backup-store-0" },
    { claimName: "portable-state", readOnly: true },
  ]);
  expect(volOf(cron, "openbao-login")).toEqual({
    name: "openbao-login",
    secret: {
      secretName: "portable-backup-openbao",
      optional: true,
      items: [
        { key: "role-id", path: "role-id" },
        { key: "secret-id", path: "secret-id" },
      ],
    },
  });
  expect(all.some((r) => nameOf(r) === "portable-backup-openbao")).toBe(false);
  expect(
    at(
      podOf(find(all, "StatefulSet", "portable-backup-store")),
      "affinity.podAffinity.requiredDuringSchedulingIgnoredDuringExecution",
    ),
  ).toBeUndefined();
  expect(
    JSON.stringify(
      at(
        podOf(find(all, "StatefulSet", "portable-backup-store")),
        "affinity.podAffinity.preferredDuringSchedulingIgnoredDuringExecution",
      ),
    ),
  ).toContain('"app.kubernetes.io/component":"kabiro"');
  expect(
    at(pod, "affinity.podAffinity.requiredDuringSchedulingIgnoredDuringExecution"),
  ).toBeUndefined();
  expect(
    JSON.stringify(at(pod, "affinity.podAffinity.preferredDuringSchedulingIgnoredDuringExecution")),
  ).toContain('"app.kubernetes.io/component":"kabiro"');
  expect(
    JSON.stringify(at(pod, "affinity.podAffinity.preferredDuringSchedulingIgnoredDuringExecution")),
  ).toContain('"app.kubernetes.io/component":"backup-store"');
  expect(envMap(runner)).toMatchObject({
    BACKUP_RETENTION: "7",
    POSTGRES_POD: "portable-postgres-0",
    FORGEJO_POD: "portable-forgejo-0",
    BACKUP_POD_UID: { fieldRef: { fieldPath: "metadata.uid" } },
  });
  expect(envMap(runner)["BACKUP_REMOTE"]).toBeUndefined();
  expect(envMap(runner)["PGPASSWORD"]).toBeUndefined();

  const imgs = Object.fromEntries(allC.map((c) => [c["name"], c["image"]]));
  expect(imgs).toEqual({
    "stage-bao": imagePins.openbao,
    "own-backup": imagePins.rclone,
    backup: imagePins.rclone,
    "stage-kubectl": appImage,
  });
  for (const [n, img] of Object.entries(imgs))
    if (n !== "stage-kubectl") expect(img).toMatch(/@sha256:[a-f0-9]{64}$/);
  expect(imagePins.rclone).toContain(`:${upstream.rclone.version}@sha256:`);

  const scripts = cfgOf(all, "portable-backup");
  expect(Object.keys(scripts).sort()).toEqual(
    split(
      "common.sh finalize.sh foreign-keys.sql forgejo.sh objects.sh openbao.sh postgres.sh prepare.sh run.sh",
    ),
  );
  const snippets: Record<string, string[]> = {
    "run.sh": [
      'exec 9>>"$BACKUP/.lock"',
      "flock -n 9",
      "prepare postgres forgejo objects openbao finalize",
    ],
    "common.sh": ["retry()"],
    "postgres.sh": [
      "pg_dump --format=custom",
      "pg_restore --list",
      "/scripts/foreign-keys.sql",
      "postgres.orphans",
    ],
    "foreign-keys.sql": ["contype = 'f'"],
    "forgejo.sh": [
      "forgejo dump",
      "pg_dump --format=custom",
      "--dbname=forgejo",
      "pg_restore --list",
    ],
    "openbao.sh": [
      "bao operator raft snapshot save",
      "auth/approle/login",
      "role_id=@/openbao-login/role-id",
      "secret_id=@/openbao-login/secret-id",
      "openbao.failed",
      "BACKUP_EXCLUDE_OPENBAO_KEY",
    ],
    "finalize.sh": ["exit 1"],
  };
  for (const [file, parts] of Object.entries(snippets)) hasAll(scripts[file] ?? "", parts);
  hasNone(scripts["forgejo.sh"] ?? "", ["kabiro-sqlite", "dd if="]);
  for (const step of split("postgres forgejo objects openbao"))
    expect(scripts[`${step}.sh`]).toMatch(/step \w+ retry \d+/);

  const remoteAll = await allOf(
    "backup.remote.existingSecret=backup-remote backup.remote.path=offsite:bucket/kabiro backup.openbao.tokenSecret=bao-snapshot backup.retention=14",
  );
  const remoteCron = find(remoteAll, "CronJob");
  const remoteRunner = c0(remoteCron);
  expect(envMap(remoteRunner)).toMatchObject({
    BACKUP_REMOTE: "offsite:bucket/kabiro",
    BACKUP_RETENTION: "14",
  });
  expect(at(remoteRunner, "volumeMounts")).toEqual(
    expect.arrayContaining([
      { name: "remote", mountPath: "/rclone", readOnly: true },
      { name: "openbao-token", mountPath: "/openbao-token", readOnly: true },
    ]),
  );
  expect(at<Doc[]>(remoteRunner, "volumeMounts").some((m) => m["name"] === "openbao-login")).toBe(
    false,
  );
  expect(volOf(remoteCron, "openbao-login")).toBeUndefined();
  expect(
    at<Doc[]>(podOf(remoteCron), "volumes").some(
      (v) => at(v, "secret.secretName") === "backup-remote",
    ),
  ).toBe(true);
  expect(JSON.stringify(await allOf("backup.enabled=false"))).not.toContain("portable-backup");
});

test.concurrent("chart overrides: starterImages, maintenance fence, CPU right-sizing, gitAllowedOrigins, external services, local preset, and existingSecrets", async () => {
  const images = {
    platform: "linux/arm64",
    development: `registry.example/starter-work@sha256:${"b".repeat(64)}`,
    postgres: `registry.example/starter-postgres@sha256:${"c".repeat(64)}`,
  };
  const starterAll = (await render(["--set-json", `starterImages=${JSON.stringify(images)}`])).all;
  expect(JSON.parse(cfgOf(starterAll)["KABIRO_STARTER_IMAGES"] ?? "null")).toEqual(images);

  const fenceDef = await allOf("maintenance.fenceOnUpgrade=true");
  expect(at(c0(find(fenceDef, "Job", "portable-maintenance")), "resources")).toEqual({
    requests: { cpu: "50m", memory: "64Mi" },
    limits: { cpu: "1", memory: "256Mi" },
  });
  expect(tplAnn(find(fenceDef, "Deployment", "portable"), "kabiro.dev/upgrade-revision")).toBe("1");
  expect(await readFile(`${chart}/templates/kabiro.yaml`, "utf8")).toContain(
    "kabiro.dev/upgrade-revision: {{ .Release.Revision | quote }}",
  );
  const fenceCustom = await allOf(
    "maintenance.fenceOnUpgrade=true",
    "maintenance.resources.requests.cpu=10m maintenance.resources.requests.memory=48Mi resources.requests.cpu=200m",
  );
  const fenceJob = find(fenceCustom, "Job", "portable-maintenance");
  expect(c0(fenceJob)).toMatchObject({
    command: ["bun", "scripts/kubernetes/maintenance.ts"],
    resources: { requests: { cpu: "10m", memory: "48Mi" }, limits: { cpu: "1", memory: "256Mi" } },
  });
  expect(annOf(fenceJob, "helm.sh/hook")).toBe("pre-upgrade");
  expect(at(podOf(fenceJob), "automountServiceAccountToken")).toBe(false);
  expect(at(c0(find(fenceCustom, "Deployment", "portable")), "resources.requests.cpu")).toBe(
    "200m",
  );

  const cpuSpec = split("postgres forgejo openbao objectStorage")
    .map((n) => `${n}.resources.requests.cpu=25m`)
    .join(" ");
  const sized = await allOf(cpuSpec);
  for (const [comp, lim] of Object.entries({
    postgres: "1",
    forgejo: "2",
    openbao: "1",
    objects: "1",
  })) {
    const res = at<{ requests: Dict; limits: Dict }>(sts0(sized, comp), "resources");
    expect(res.requests["cpu"]).toBe("25m");
    expect(res.limits["cpu"]).toBe(lim);
  }

  const mirror = await allOf("gitAllowedOrigins[0]=https://git.example.com");
  expect(cfgOf(mirror)["KABIRO_GIT_IMPORT_ORIGINS"]).toBe(
    "https://github.com,https://gitlab.com,https://codeberg.org,https://git.example.com",
  );
  const forgeEnv = envMap(sts0(mirror, "forgejo"));
  expect(forgeEnv).toMatchObject({
    FORGEJO__database__DB_TYPE: "postgres",
    FORGEJO__database__HOST: "portable-postgres.default.svc:5432",
    FORGEJO__database__NAME: "forgejo",
    FORGEJO__database__USER: "kabiro",
    FORGEJO__database__PASSWD: {
      secretKeyRef: { name: "portable-credentials", key: "database-password" },
    },
    FORGEJO__database__SSL_MODE: "disable",
    FORGEJO__migrations__ALLOWED_DOMAINS: "github.com,gitlab.com,codeberg.org,git.example.com",
    FORGEJO__migrations__ALLOW_UNENCRYPTED: "false",
    FORGEJO__repository__DISABLED_REPO_UNITS:
      "repo.issues,repo.ext_issues,repo.wiki,repo.ext_wiki,repo.projects,repo.packages",
    FORGEJO__packages__ENABLED: "false",
    FORGEJO__repository__DISABLE_STARS: "true",
    FORGEJO__repository__DISABLE_FORKS: "true",
    FORGEJO__server__LFS_START_SERVER: "false",
  });
  const forgeInit = at<Doc[] | undefined>(
    podOf(find(mirror, "StatefulSet", "portable-forgejo")),
    "initContainers",
  );
  expect(forgeInit?.map((c) => c["name"])).toEqual(["ensure-database"]);
  expect(forgeInit?.[0]?.["image"]).toBe(imagePins.postgres);
  const blocked = String(forgeEnv["FORGEJO__migrations__BLOCKED_DOMAINS"] ?? "");
  hasAll(blocked, ["169.254.*", "172.1[6-9].*", "fe[89ab]*:*"]);
  expect(blocked).not.toContain("/");

  const ext = (
    await render([
      ...extPgS3,
      ...set(
        `${edgeSpec} podDisruptionBudget.enabled=true metrics.serviceMonitor.enabled=true maintenance.fenceOnUpgrade=true`,
      ),
      ...setStr("tls.mode=secret tls.secretName=prod-tls"),
    ])
  ).all;
  expect(find(ext, "StatefulSet", "portable-postgres")).toBeUndefined();
  expect(find(ext, "StatefulSet", "portable-objects")).toBeUndefined();
  expect(envMap(sts0(ext, "forgejo"))).toMatchObject({
    FORGEJO__database__DB_TYPE: "sqlite3",
    FORGEJO__database__PATH: "/var/lib/gitea/data/forgejo.db",
  });
  expect(
    at<Doc[] | undefined>(podOf(find(ext, "StatefulSet", "portable-forgejo")), "initContainers"),
  ).toBeUndefined();
  // Single-replica workloads must never get minAvailable: 1 PDBs (blocks kubectl drain).
  expect(find(ext, "PodDisruptionBudget")).toBeUndefined();
  expect(find(ext, "ServiceMonitor")).toBeDefined();
  expect(find(ext, "Deployment", "portable-edge")).toBeDefined();
  expect(find(ext, "Ingress")).toBeUndefined();
  // Maintenance fence honors external PostgreSQL when postgres.enabled=false.
  const extMaint = find(ext, "Job", "portable-maintenance");
  expect(envMap(c0(extMaint))["DATABASE_URL"]).toEqual({
    secretKeyRef: { name: "ext-pg", key: "url" },
  });
  expect(envMap(c0(extMaint))["KABIRO_DATABASE_PASSWORD"]).toBeUndefined();
  // Prometheus ServiceMonitor NetworkPolicy opens port 3000 on kabiro from monitoring namespace.
  const metricsPol = find(ext, "NetworkPolicy", "portable-allow-kabiro-metrics");
  expect(at(metricsPol, "spec.podSelector.matchLabels")).toEqual({
    "app.kubernetes.io/instance": "portable",
    "app.kubernetes.io/component": "kabiro",
  });
  expect(at(metricsPol, "spec.ingress")).toEqual([
    {
      from: [
        { namespaceSelector: { matchLabels: { "kubernetes.io/metadata.name": "monitoring" } } },
      ],
      ports: [{ protocol: "TCP", port: 3000 }],
    },
  ]);

  // Multi-replica edge and developer-ide receive PDBs when replicas > 1, while single-replica services still do not.
  const multiEdge = (
    await render([
      ...extPgS3,
      ...set(
        `${edgeSpec} edge.replicas=2 developerIDE.replicas=2 podDisruptionBudget.enabled=true`,
      ),
      ...setStr("tls.mode=secret tls.secretName=prod-tls"),
    ])
  ).all;
  expect(find(multiEdge, "PodDisruptionBudget", "portable-edge")).toBeDefined();
  expect(find(multiEdge, "PodDisruptionBudget", "portable-developer-ide")).toBeDefined();
  expect(at(find(multiEdge, "Deployment", "portable-developer-ide"), "spec.replicas")).toBe(2);
  expect(find(multiEdge, "PodDisruptionBudget", "portable-kabiro")).toBeUndefined();
  expect(find(multiEdge, "PodDisruptionBudget", "portable-openbao")).toBeUndefined();

  // Changing Kabiro-only settings in config.yaml does not change OpenBao or Forgejo config checksums.
  const changedApp = await allOf("adminEmail=ops-changed@kabiro.local");
  const baselineApp = await allOf();
  expect(tplAnn(find(changedApp, "Deployment", "portable"), "checksum/config")).not.toBe(
    tplAnn(find(baselineApp, "Deployment", "portable"), "checksum/config"),
  );
  expect(
    tplAnn(find(changedApp, "StatefulSet", "portable-openbao"), "checksum/openbao-config"),
  ).toBe(tplAnn(find(baselineApp, "StatefulSet", "portable-openbao"), "checksum/openbao-config"));
  expect(
    tplAnn(find(changedApp, "StatefulSet", "portable-forgejo"), "checksum/forgejo-config"),
  ).toBe(tplAnn(find(baselineApp, "StatefulSet", "portable-forgejo"), "checksum/forgejo-config"));

  const localPreset = (
    await render(
      ["--values", `${chart}/values.local.yaml`, ...setStr("image=owned-kabiro-proof:unit")],
      { release: "kabiro", base: [] },
    )
  ).all;
  expect(cfgOf(localPreset, "kabiro-config")).toMatchObject({
    NODE_ENV: "development",
    KABIRO_BASE_URL: "http://127.0.0.1:58000",
    KABIRO_FORGEJO_PUBLIC_URL: "https://git.kabiro.example",
  });
  expect(cfgOf(localPreset, "kabiro-config")["KABIRO_ZERO_CACHE_PUBLIC_URL"]).toBeUndefined();
  expect(find(localPreset, "Deployment", "kabiro-edge")).toBeUndefined();
  expect(find(localPreset, "Ingress")).toBeUndefined();

  const genAll = await allOf();
  expect(
    genAll
      .filter((r) => r["kind"] === "Secret")
      .map(nameOf)
      .sort(),
  ).toEqual(split("portable-credentials portable-objects portable-openbao-tls"));
  const checksumOf = (docs: Doc[], name: string) =>
    tplAnn(
      workloads(docs).find((w) => nameOf(w) === name),
      "checksum/existing-secrets",
    );
  for (const w of workloads(genAll).filter((w) => nameOf(w) !== "portable"))
    expect(tplAnn(w, "checksum/existing-secrets")).toBeUndefined();
  const owned = await allOf(
    "existingSecrets.credentials=owned-credentials existingSecrets.objects=owned-objects existingSecrets.openbaoTLS=owned-tls existingSecrets.revision=7",
  );
  expect(owned.filter((r) => r["kind"] === "Secret")).toEqual([]);
  const refs = new Set(
    workloads(owned).flatMap((w) =>
      containersOf(w).flatMap((c) =>
        (at<Doc[] | undefined>(c, "env") ?? []).flatMap((e) => {
          const n = at<string | undefined>(e, "valueFrom.secretKeyRef.name");
          return n ? [n] : [];
        }),
      ),
    ),
  );
  expect(refs).toEqual(new Set(["owned-credentials", "owned-objects"]));
  for (const n of split("portable portable-objects portable-openbao"))
    expect(checksumOf(owned, n)).toMatch(/^[a-f0-9]{64}$/);
  expect(checksumOf(owned, "portable-postgres")).toBeUndefined();
  expect(
    at(volOf(find(owned, "StatefulSet", "portable-openbao"), "tls"), "secret.secretName"),
  ).toBe("owned-tls");
  const rev7 = await allOf(
    "existingSecrets.credentials=owned-credentials existingSecrets.revision=7",
  );
  const rev8 = await allOf(
    "existingSecrets.credentials=owned-credentials existingSecrets.revision=8",
  );
  expect(checksumOf(rev8, "portable")).not.toBe(checksumOf(rev7, "portable"));
});

const starterBase = {
  platform: "linux/arm64",
  development: `registry.example/starter-work@sha256:${"b".repeat(64)}`,
  postgres: `registry.example/starter-postgres@sha256:${"c".repeat(64)}`,
};
const tplArgs = (extra: string[], base = localVals, native = true) => [
  "template",
  "portable",
  chart,
  ...base,
  ...(native ? nativeSecrets : []),
  ...extra,
];
const starterCase = (name: string, obj: Dict): [string, string[], string] => [
  `starterImages ${name}`,
  tplArgs(["--set-json", `starterImages=${JSON.stringify(obj)}`]),
  "starterImages",
];

test.concurrent.each<[string, string[], string]>([
  starterCase("untagged", { ...starterBase, development: "node:latest" }),
  starterCase("bad platform", { ...starterBase, platform: "linux/riscv64" }),
  starterCase("missing postgres", {
    platform: starterBase.platform,
    development: starterBase.development,
  }),
  starterCase("extra key", { ...starterBase, support: starterBase.postgres }),
  [
    "missing workspaceConfigurationSecret",
    tplArgs([], localVals, false),
    "substrate.workspaceConfigurationSecret",
  ],
  [
    "missing provisionerTokenSecret",
    tplArgs(set("substrate.workspaceConfigurationSecret=native-workspaces"), localVals, false),
    "substrate.provisionerTokenSecret",
  ],
  ...split(
    "http://git.example.com https://*.example.com https://user:token@git.example.com https://git.example.com/path https://git.example.com:8443",
  ).map((o): [string, string[], string] => [
    `gitAllowedOrigins ${o}`,
    tplArgs(setStr(`gitAllowedOrigins[0]=${o}`)),
    "gitAllowedOrigins",
  ]),
  [
    "legacy attachments.endpoint",
    tplArgs(set("attachments.endpoint=https://previous.example")),
    "Transfer retained external attachments",
  ],
  ["offline upgrade", tplArgs(["--is-upgrade"]), "retained Kabiro credentials are missing"],
  ["missing publicURL", tplArgs(set(`image=${appImage}`), []), "publicURL"],
  ["development=false HTTP", tplArgs(set("development=false")), "HTTPS"],
  ["non-loopback HTTP", tplArgs(set("publicURL=http://public.example")), "loopback"],
  ["empty image", tplArgs(setStr("image=")), "image is required"],
  ["backup.retention=0", tplArgs(set("backup.retention=0")), "backup.retention"],
  ["backup.retention=1.5", tplArgs(set("backup.retention=1.5")), "backup.retention"],
  ["backup.remote.path alone", tplArgs(set("backup.remote.path=offsite:bucket")), "set together"],
  [
    "backup.remote.existingSecret alone",
    tplArgs(set("backup.remote.existingSecret=backup-remote")),
    "set together",
  ],
  ["empty backup.schedule", tplArgs(set("backup.schedule=")), "backup.schedule"],
  [
    "Edge colliding hosts",
    tplArgs([...edgeVals, ...set("publicURL=https://git.example.com:444")]),
    "distinct Kabiro and Forgejo DNS hostnames",
  ],
  [
    "invalid domain",
    tplArgs(set(`image=${appImage} development=false domain=https://bad.example`), []),
    "domain",
  ],
  ["invalid tls.mode", tplArgs([...edgeVals, ...set("tls.mode=bogus")]), "tls.mode"],
  [
    "acme missing email",
    tplArgs([...edgeVals, ...set("tls.mode=acme tls.acme.dnsProvider=azuredns")]),
    "tls.acme.email",
  ],
  [
    "acme missing dnsProvider",
    tplArgs([...edgeVals, ...set("tls.mode=acme tls.acme.email=ops@example.com")]),
    "tls.acme.dnsProvider",
  ],
  [
    "secret missing secretName",
    tplArgs([...edgeVals, ...set("tls.mode=secret")]),
    "tls.secretName",
  ],
  [
    "offline upgrade missing actor edge TLS",
    tplArgs([
      "--is-upgrade",
      ...set(
        "development=false publicURL= forgejoPublicURL= domain=kabiro.localhost tls.mode=secret tls.secretName=mkcert-tls existingSecrets.credentials=ext-cred existingSecrets.objects=ext-obj existingSecrets.openbaoTLS=ext-bao",
      ),
    ]),
    "retained actor edge TLS identity is missing",
  ],
])("chart validation rejects %s", async (_label, args, expectedError) => {
  const res = await helm(args, false);
  expect(res.exitCode).not.toBe(0);
  expect(res.stderr).toContain(expectedError);
});

test.concurrent("NetworkPolicies enforce default-deny, exact component flows, built-in edge, backup access, and disable flag", async () => {
  const defPols = policies(await allOf());
  const byName = new Map(defPols.map((p) => [nameOf(p), p]));
  expect(at(byName.get("portable-default-deny-ingress"), "spec")).toMatchObject({
    podSelector: { matchLabels: { "app.kubernetes.io/instance": "portable" } },
    policyTypes: ["Ingress"],
  });
  const peersOf = (p: Doc | undefined) =>
    (at<Array<{ from?: PolicyPeer[] }> | undefined>(p, "spec.ingress") ?? []).flatMap(
      (r) => r.from ?? [],
    );
  const sources = (name: string) =>
    peersOf(byName.get(`portable-allow-${name}`)).map(
      (peer) =>
        peer.podSelector?.matchLabels["app.kubernetes.io/component"] ??
        `namespace:${peer.namespaceSelector?.matchLabels?.["app.kubernetes.io/managed-by"]}`,
    );
  expect(sources("kabiro")).toEqual(["kabiro", "forgejo"]);
  expect(sources("developer-ide")).toEqual(["kabiro"]);
  expect(sources("forgejo")).toEqual(["kabiro"]);
  expect(byName.get("portable-allow-zero")).toBeUndefined();
  expect(byName.get("portable-restrict-developer-ide-egress")).toBeDefined();
  expect(sources("postgres")).toEqual(["kabiro", "forgejo", "maintenance", "backup"]);
  expect(sources("openbao")).toEqual(["kabiro", "openbao", "backup"]);
  expect(sources("objects")).toEqual(["kabiro", "backup"]);
  const selfPeer = peersOf(byName.get("portable-allow-kabiro")).find(
    (p) => p.podSelector?.matchLabels["app.kubernetes.io/component"] === "kabiro",
  );
  expect(selfPeer).toEqual({
    podSelector: {
      matchLabels: {
        "app.kubernetes.io/instance": "portable",
        "app.kubernetes.io/component": "kabiro",
      },
    },
  });
  for (const b of split("postgres openbao objects"))
    expect(sources(b).some((s) => s.startsWith("namespace:"))).toBe(false);
  expect(split("postgres openbao objects").map((n) => sources(n).includes("backup"))).toEqual([
    true,
    true,
    true,
  ]);
  expect(split("kabiro forgejo").map((n) => sources(n).includes("backup"))).toEqual([false, false]);
  const egress = byName.get("portable-restrict-backend-egress");
  expect(at(egress, "spec.policyTypes")).toEqual(["Egress"]);
  expect(at(egress, "spec.egress.0.to")).toBeUndefined();
  expect(at(egress, "spec.egress.0.ports")).toEqual([
    { protocol: "UDP", port: 53 },
    { protocol: "TCP", port: 53 },
  ]);

  const edgePols = policies(await allOf(edgeSpec));
  const edgeByName = new Map(edgePols.map((p) => [nameOf(p), p]));
  for (const target of ["kabiro", "forgejo", "kabiro-ssh"])
    expect(peersOf(edgeByName.get(`portable-allow-${target}`))).toContainEqual({
      podSelector: {
        matchLabels: {
          "app.kubernetes.io/instance": "portable",
          "app.kubernetes.io/component": "edge",
        },
      },
    });
  expect(edgeByName.get("portable-allow-edge")).toBeDefined();
  expect(JSON.stringify(edgeByName.get("portable-restrict-edge-egress"))).not.toContain(
    '"port":443',
  );
  const acmePols = policies(await allOf(acmeSpec));
  expect(
    JSON.stringify(acmePols.find((p) => nameOf(p) === "portable-restrict-edge-egress")),
  ).toContain('"port":443');
  expect(policies(await allOf("networkPolicy.enabled=false"))).toHaveLength(0);
  const noBackup = policies(await allOf("backup.enabled=false"));
  expect(JSON.stringify(noBackup)).not.toContain('"backup"');
  expect(
    at<unknown[]>(
      noBackup.find((p) => nameOf(p) === "portable-allow-postgres"),
      "spec.ingress",
    ),
  ).toHaveLength(1);

  // Opt-in deployRunner grants ClusterRole RBAC and opens forgejo:3000 & objects:3900 to pulumi runners only.
  const runnerAll = await allOf("deployRunner.enabled=true");
  expect(cfgOf(runnerAll)["KABIRO_PULUMI_RUNNER_IMAGE"]).toBe(imagePins.deployRunner);
  const runnerRole = find(runnerAll, "ClusterRole", "default-portable");
  expect(runnerRole).toBeDefined();
  expect(find(runnerAll, "ClusterRoleBinding", "default-portable")).toBeDefined();
  expect(at<Rule[]>(runnerRole, "rules")).toContainEqual({
    apiGroups: ["networking.k8s.io"],
    resources: ["networkpolicies"],
    verbs: ["get", "create", "delete"],
  });
  expect(JSON.stringify(at<Rule[]>(runnerRole, "rules"))).not.toContain("pods/portforward");
  const runnerPols = new Map(policies(runnerAll).map((p) => [nameOf(p), p]));
  const runnerPeer: PolicyPeer = {
    namespaceSelector: { matchLabels: { "kabiro.dev/ephemeral-runner": "pulumi" } },
  };
  for (const allowed of ["forgejo", "objects"])
    expect(peersOf(runnerPols.get(`portable-allow-${allowed}`))).toContainEqual(runnerPeer);
  for (const denied of ["kabiro", "developer-ide", "postgres", "openbao", "voice"])
    expect(peersOf(runnerPols.get(`portable-allow-${denied}`))).not.toContainEqual(runnerPeer);
});

test.each<[string, string[]]>([
  ["default local preset", []],
  [
    "operator-owned secrets",
    set(
      "existingSecrets.credentials=owned-credentials existingSecrets.objects=owned-objects existingSecrets.openbaoTLS=owned-tls",
    ),
  ],
  ["built-in edge with local TLS and SSH", set(edgeSpec)],
  ["built-in edge with ACME DNS-01 public TLS", set(acmeSpec)],
  [
    "built-in edge with operator TLS secret and hostPorts",
    set(
      `${edgeSpec} tls.mode=secret tls.secretName=mkcert-tls edge.serviceType=ClusterIP edge.hostPorts=true`,
    ),
  ],
  ["policies disabled", set("networkPolicy.enabled=false")],
  ["backups disabled", set("backup.enabled=false")],
  [
    "backups with remote & OpenBao token",
    set(
      "backup.remote.existingSecret=backup-remote backup.remote.path=offsite:bucket/kabiro backup.openbao.tokenSecret=bao-snapshot",
    ),
  ],
  ["external PostgreSQL & S3 with backups", extPgS3],
  ["opt-in deploy runner enabled", set("deployRunner.enabled=true")],
  [
    "SSH LoadBalancer with edge disabled",
    set(
      "development=false publicURL= forgejoPublicURL= domain=factory.example.com edge.enabled=false ssh.enabled=true ssh.serviceType=LoadBalancer",
    ),
  ],
])(
  "the %s renders valid Kubernetes objects",
  async (_name, extra) => {
    const { text } = await render(extra);
    const checker = Bun.spawn(
      split("kubeconform -strict -summary -ignore-missing-schemas -kubernetes-version 1.35.0"),
      {
        stdin: new Response(text),
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(checker.stdout).text(),
      new Response(checker.stderr).text(),
      checker.exited,
    ]);
    expect(`${stdout}${stderr}`).toContain("Invalid: 0, Errors: 0");
    expect(exitCode).toBe(0);
  },
  60_000,
);

test.each([
  ["kabiro", "kabiro", "kabiro"],
  ["team-native", "kabiro-prod", "team-native"],
  [`${"x".repeat(39)}-longer`, "kabiro-proof", "x".repeat(39)],
])(
  "Router commissioning uses rendered installation identity for release %s",
  async (release, namespace, account) => {
    const { all } = await render([], { release, namespace });
    const sa = at<string>(podOf(find(all, "Deployment", account)), "serviceAccountName");
    expect(sa).toBe(account);
    expect(find(all, "ServiceAccount", sa)).toBeDefined();
    const routerArgs = split(
      "router --mode=ingress --envoy-cert-path=/run/servicedns.podcert.ate.dev/credential-bundle.pem --ingress-client-ca-file=/run/podidentity.podcert.ate.dev/trust-bundle.pem --ingress-allowed-spiffe-ids=spiffe://cluster.local/ns/ate-system/sa/atenet-client",
    );
    const router = {
      apiVersion: "apps/v1",
      kind: "Deployment",
      metadata: {
        namespace: "ate-system",
        name: "atenet-router",
        uid: "original-router",
        resourceVersion: "42",
      },
      spec: { template: { spec: { containers: [{ name: "atenet-router", args: routerArgs }] } } },
    };
    const plan = planSubstrateRouterAdmission(router, namespace, sa);
    expect(plan.spiffeID).toBe(`spiffe://cluster.local/ns/${namespace}/sa/${account}`);
    expect(plan.allowedSPIFFEIDs).toEqual([
      "spiffe://cluster.local/ns/ate-system/sa/atenet-client",
    ]);
    expect(plan.patch.at(-1)?.value).toBe(`--ingress-allowed-spiffe-ids=${plan.spiffeID}`);
  },
);

const allTcp: PolicyPeer[] = [{ ipBlock: { cidr: "0.0.0.0/0" } }, { ipBlock: { cidr: "::/0" } }];
const edgePodPeer: PolicyPeer = {
  podSelector: {
    matchLabels: {
      "app.kubernetes.io/instance": "portable",
      "app.kubernetes.io/component": "edge",
    },
  },
};
const bastionFrom: PolicyPeer[] = [{ namespaceSelector: { matchLabels: { role: "bastion" } } }];
const cidr10: PolicyPeer[] = [{ ipBlock: { cidr: "10.20.0.0/16" } }];
const cidr203: PolicyPeer[] = [{ ipBlock: { cidr: "203.0.113.0/24" } }];

test.each<[string, boolean, boolean, string, string, PolicyPeer[] | undefined]>([
  ["ssh disabled without edge", false, false, "ClusterIP", "", undefined],
  ["ssh disabled with edge", false, true, "ClusterIP", "", undefined],
  ["ssh ClusterIP without edge", true, false, "ClusterIP", "", undefined],
  [
    "ssh ClusterIP allowedCIDRs",
    true,
    false,
    "ClusterIP",
    "ssh.allowedCIDRs[0]=10.20.0.0/16",
    cidr10,
  ],
  [
    "ssh ClusterIP networkPolicyFrom",
    true,
    false,
    "ClusterIP",
    "ssh.networkPolicyFrom[0].namespaceSelector.matchLabels.role=bastion",
    bastionFrom,
  ],
  ["ssh ClusterIP with edge", true, true, "ClusterIP", "", [edgePodPeer]],
  ["ssh LoadBalancer without edge", true, false, "LoadBalancer", "", allTcp],
  ["ssh LoadBalancer with edge", true, true, "LoadBalancer", "", [edgePodPeer, ...allTcp]],
  [
    "ssh LoadBalancer allowedCIDRs with edge",
    true,
    true,
    "LoadBalancer",
    "ssh.allowedCIDRs[0]=203.0.113.0/24",
    [edgePodPeer, ...cidr203],
  ],
  ["ssh NodePort without edge", true, false, "NodePort", "", allTcp],
  ["ssh NodePort with edge", true, true, "NodePort", "", [edgePodPeer, ...allTcp]],
])("SSH NetworkPolicy handles %s", async (_name, sshOn, edgeOn, svcType, extra, expectedFrom) => {
  const edgeArgs = edgeOn ? edgeSpec : "edge.enabled=false";
  const allPols = policies(
    await allOf(`${edgeArgs} ssh.enabled=${sshOn} ssh.serviceType=${svcType} ${extra}`),
  );
  for (const p of allPols)
    for (const r of at<Array<{ from?: unknown[] }> | undefined>(p, "spec.ingress") ?? []) {
      expect(Array.isArray(r.from)).toBe(true);
      expect(r.from?.length ?? 0).toBeGreaterThan(0);
    }
  const sshPol = allPols.find((p) => nameOf(p) === "portable-allow-kabiro-ssh");
  if (!expectedFrom) expect(sshPol).toBeUndefined();
  else {
    expect(at(sshPol, "spec.podSelector.matchLabels")).toEqual({
      "app.kubernetes.io/instance": "portable",
      "app.kubernetes.io/component": "kabiro",
    });
    expect(at(sshPol, "spec.ingress")).toEqual([
      { from: expectedFrom, ports: [{ protocol: "TCP", port: 2222 }] },
    ]);
  }
});

test.each([
  [true, true],
  [false, true],
  [true, false],
  [false, false],
])(
  "backup RBAC and environment adapt cleanly for postgres=%s objectStorage=%s",
  async (pgOn, s3On) => {
    const extStr = [
      pgOn ? "" : "externalDatabase.existingSecret=ext-pg",
      s3On
        ? ""
        : "externalObjectStorage.endpoint=https://s3.example.com externalObjectStorage.bucket=kabiro-prod externalObjectStorage.region=eu-central-1 externalObjectStorage.existingSecret=ext-s3",
    ].join(" ");
    const all = await allOf(`postgres.enabled=${pgOn} objectStorage.enabled=${s3On}`, extStr);
    const pods = pgOn ? ["portable-postgres-0", "portable-forgejo-0"] : ["portable-forgejo-0"];
    expect(at(find(all, "Role", "portable-backup"), "rules")).toEqual([
      { apiGroups: [""], resources: ["pods"], resourceNames: pods, verbs: ["get"] },
      { apiGroups: [""], resources: ["pods/exec"], resourceNames: pods, verbs: ["get", "create"] },
    ]);
    const env = envMap(c0(find(all, "CronJob")));
    expect(env["POSTGRES_POD"]).toBe(pgOn ? "portable-postgres-0" : undefined);
    expect(env).toMatchObject(
      s3On
        ? {
            OBJECTS_BUCKET: "kabiro",
            RCLONE_CONFIG_OBJECTS_ENDPOINT: "http://portable-objects.default.svc:3900",
            RCLONE_CONFIG_OBJECTS_REGION: "garage",
          }
        : {
            OBJECTS_BUCKET: "kabiro-prod",
            RCLONE_CONFIG_OBJECTS_ENDPOINT: "https://s3.example.com",
            RCLONE_CONFIG_OBJECTS_REGION: "eu-central-1",
            RCLONE_CONFIG_OBJECTS_ACCESS_KEY_ID: {
              secretKeyRef: { name: "ext-s3", key: "access-key-id" },
            },
          },
    );
  },
);

test("propagates nodeSelector and tolerations to every Helm workload including edge, backups and jobs", async () => {
  const found = workloads(
    await allOf(
      `${edgeSpec} nodeSelector.kabiro\\.dev/pool=control-plane tolerations[0].key=kabiro.dev/pool tolerations[0].operator=Equal tolerations[0].value=control-plane tolerations[0].effect=NoSchedule backup.enabled=true voice.enabled=true maintenance.enabled=true`,
    ),
  );
  expect(found.length).toBeGreaterThanOrEqual(10);
  expect(found.some((w) => nameOf(w) === "portable-edge")).toBe(true);
  for (const w of found)
    expect(podOf(w)).toMatchObject({
      nodeSelector: { "kubernetes.io/os": "linux", "kabiro.dev/pool": "control-plane" },
      tolerations: [
        { key: "kabiro.dev/pool", operator: "Equal", value: "control-plane", effect: "NoSchedule" },
      ],
    });
});

// --- Built-in Traefik v3 Edge & TLS (local CA, public ACME DNS-01, operator secret) ---

const projectedTrustSources = [
  {
    secret: {
      name: "native-workspaces",
      items: [{ key: "configuration.json", path: "configuration.json" }],
    },
  },
  { secret: { name: "portable-ingress-ca", items: [{ key: "ca.crt", path: "kabiro-ca.pem" }] } },
];
const renderEdge = (extra: string[] = [], cache = true) =>
  render(
    [
      ...setStr(`image=${appImage}`),
      ...set(
        "publicURL=https://kabiro.example.com forgejoPublicURL=https://git.example.com edge.enabled=true",
      ),
      ...extra,
    ],
    { namespace: "kabiro-proof", base: [], cache },
  );

test.concurrent("Built-in Edge supports domain derivation, local CA, public ACME DNS-01, operator secret, SSH TCP passthrough, and upgrade fence", async () => {
  const { all } = await renderEdge();
  const root = find(all, "Secret", "portable-ingress-ca");
  const leaf = find(all, "Secret", "portable-ingress-tls");
  expect(root?.["kind"]).toBe("Secret");
  expect(leaf?.["type"]).toBe("kubernetes.io/tls");
  const ca = new X509Certificate(b64(root, "ca.crt"));
  const cert = new X509Certificate(b64(leaf, "tls.crt"));
  expect(ca.ca).toBe(true);
  expect(ca.verify(ca.publicKey)).toBe(true);
  expect(ca.checkPrivateKey(createPrivateKey(b64(root, "ca.key")))).toBe(true);
  expect(cert.ca).toBe(false);
  expect(cert.verify(ca.publicKey)).toBe(true);
  expect(cert.checkPrivateKey(createPrivateKey(b64(leaf, "tls.key")))).toBe(true);
  expect(cert.checkHost("kabiro.example.com")).toBe("kabiro.example.com");
  expect(cert.checkHost("git.example.com")).toBe("git.example.com");
  expect(cert.checkHost("qa.runtime.kabiro.example.com")).toBe("*.runtime.kabiro.example.com");
  expect(cert.checkHost("other.example.com")).toBeUndefined();
  expect(b64(leaf, "ca.crt")).toBe(b64(root, "ca.crt"));
  for (const r of [root, leaf])
    expect(at(r, "metadata.annotations")).toMatchObject({
      "helm.sh/resource-policy": "keep",
      "kabiro.dev/tls-hosts": JSON.stringify(ingressHosts),
    });

  // Built-in Traefik v3 edgeDeployment, ConfigMap, and single LoadBalancer Service (80, 443, 2222)
  expect(find(all, "Ingress")).toBeUndefined();
  const edgeDep = find(all, "Deployment", "portable-edge");
  expect(at(c0(edgeDep), "image")).toBe(imagePins.edge);
  expect(at(c0(edgeDep), "securityContext")).toMatchObject({
    runAsUser: 65532,
    runAsNonRoot: true,
    readOnlyRootFilesystem: true,
    allowPrivilegeEscalation: false,
    capabilities: { drop: ["ALL"] },
  });
  expect(at(podOf(edgeDep), "automountServiceAccountToken")).toBe(false);
  const edgeSvc = find(all, "Service", "portable-edge");
  expect(at(edgeSvc, "spec.type")).toBe("LoadBalancer");
  expect(at<Array<{ port: number }>>(edgeSvc, "spec.ports").map((p) => p.port)).toEqual([
    80, 443, 2222,
  ]);
  const edgeCfg = cfgOf(all, "portable-edge-config");
  const traefikStatic = parse(edgeCfg["traefik.yaml"] ?? "") as Doc;
  const traefikDynamic = parse(edgeCfg["routes.yaml"] ?? "") as Doc;
  expect(at(traefikStatic, "entryPoints.websecure.address")).toBe(":8443");
  expect(at(traefikStatic, "entryPoints.ssh.address")).toBe(":2222");
  expect(at(traefikStatic, "providers.file")).toEqual({
    directory: "/etc/traefik/dynamic",
    watch: true,
  });
  expect(at(find(all, "Role", "portable-edge-reload"), "rules")).toEqual([
    {
      apiGroups: ["apps"],
      resources: ["deployments"],
      resourceNames: ["portable-edge"],
      verbs: ["get", "patch"],
    },
  ]);
  expect(at<string>(traefikDynamic, "http.routers.kabiro.rule")).toContain("kabiro.example.com");
  expect(at<string>(traefikDynamic, "http.routers.kabiro.rule")).toContain(
    "\\.runtime\\.kabiro\\.example\\.com$",
  );
  expect(at(traefikDynamic, "tcp.services.ssh.loadBalancer.servers.0.address")).toBe(
    "portable-ssh.kabiro-proof.svc:2222",
  );
  expect(at(traefikDynamic, "tls.certificates.0.certFile")).toBe("/run/traefik/tls/tls.crt");
  expect(cfgOf(all)["KABIRO_ZERO_CACHE_PUBLIC_URL"]).toBeUndefined();

  const tlsCron = all.find((r) => r["kind"] === "CronJob" && nameOf(r).endsWith("-ingress-tls"));
  expect(at(tlsCron, "spec")).toMatchObject({
    schedule: "43 3 * * *",
    concurrencyPolicy: "Forbid",
  });
  expect(at(podOf(tlsCron), "serviceAccountName")).toBe("portable-ingress-tls");
  expect(at(c0(tlsCron), "command")).toEqual(["bun", "scripts/kubernetes/ingress-tls.ts"]);
  expect(JSON.stringify(podOf(tlsCron))).toContain('"key":"ca.key"');
  expect(
    at(
      all.find((r) => r["kind"] === "Role" && nameOf(r).endsWith("-ingress-tls")),
      "rules",
    ),
  ).toEqual([
    {
      apiGroups: [""],
      resources: ["secrets"],
      resourceNames: ["portable-ingress-tls"],
      verbs: ["get", "patch"],
    },
  ]);

  const app = find(all, "Deployment", "portable");
  const appInits = at<Doc[]>(podOf(app), "initContainers");
  const ownScript = at<string[]>(
    appInits.find((c) => c["name"] === "own-state"),
    "command",
  ).join("\n");
  expect(ownScript).toContain("chmod 0700 /var/lib/kabiro");
  expect(ownScript.indexOf("chmod 0700")).toBeLessThan(ownScript.indexOf('test -e "$marker"'));
  expect(at<Doc[]>(c0(app), "volumeMounts").map((m) => m["name"])).not.toContain("ingress-ca");
  expect(
    at<Doc[]>(
      appInits.find((c) => c["name"] === "ensure-ingress-tls"),
      "volumeMounts",
    ).map((m) => m["name"]),
  ).toContain("ingress-ca");
  const pfJob = find(all, "Job", "portable-preflight");
  expect(pfJob).toBeDefined();
  for (const r of [app, pfJob]) {
    const vol = volOf(r, "substrate-configuration");
    expect(at(vol, "projected.sources")).toEqual(projectedTrustSources);
    expect(vol?.["secret"]).toBeUndefined();
  }

  // Domain single-source-of-truth + Public ACME DNS-01 mode (zero cert-manager, zero kabiro-ca.pem)
  const acmeAll = (
    await render(
      [
        ...setStr(`image=${appImage}`),
        ...set(acmeSpec),
        ...set("edge.serviceAccountAnnotations.azure\\.workload\\.identity/client-id=client-123"),
      ],
      { namespace: "kabiro-prod", base: [] },
    )
  ).all;
  expect(cfgOf(acmeAll)).toMatchObject({
    KABIRO_BASE_URL: "https://factory.example.com",
    KABIRO_FORGEJO_PUBLIC_URL: "https://git.factory.example.com",
    KABIRO_SSH_PORT: "2222",
  });
  expect(
    acmeAll.some(
      (r) => nameOf(r) === "portable-ingress-ca" || nameOf(r) === "portable-ingress-tls",
    ),
  ).toBe(false);
  const acmeEdge = find(acmeAll, "Deployment", "portable-edge");
  expect(at(acmeEdge, "spec.strategy")).toEqual({ type: "Recreate" });
  expect(at(podOf(acmeEdge), "automountServiceAccountToken")).toBe(true);
  expect(at(c0(acmeEdge), "envFrom")).toEqual([{ secretRef: { name: "dns-creds" } }]);
  expect(find(acmeAll, "PersistentVolumeClaim", "portable-edge-acme")).toBeDefined();
  const acmeStatic = parse(cfgOf(acmeAll, "portable-edge-config")["traefik.yaml"] ?? "") as Doc;
  const acmeDynamic = parse(cfgOf(acmeAll, "portable-edge-config")["routes.yaml"] ?? "") as Doc;
  expect(at(acmeStatic, "certificatesResolvers.letsencrypt.acme")).toMatchObject({
    email: "ops@factory.example.com",
    storage: "/var/lib/traefik/acme.json",
    dnsChallenge: { provider: "azuredns" },
  });
  expect(at(acmeDynamic, "http.routers.kabiro.tls")).toEqual({
    certResolver: "letsencrypt",
    domains: [
      {
        main: "factory.example.com",
        sans: ["git.factory.example.com", "*.runtime.factory.example.com"],
      },
    ],
  });
  // Public WebPKI mode requires only configuration.json — no kabiro-ca.pem!
  expect(
    volOf(find(acmeAll, "Deployment", "portable"), "substrate-configuration")?.["secret"],
  ).toEqual({
    secretName: "native-workspaces",
    items: [{ key: "configuration.json", path: "configuration.json" }],
  });

  // Operator-owned TLS Secret mode (e.g. local mkcert or enterprise PKI)
  const opAll = (await renderEdge(set("tls.mode=secret tls.secretName=enterprise-certificate")))
    .all;
  expect(
    opAll.some((r) => nameOf(r) === "portable-ingress-ca" || nameOf(r) === "portable-ingress-tls"),
  ).toBe(false);
  expect(at(volOf(find(opAll, "Deployment", "portable-edge"), "tls"), "secret.secretName")).toBe(
    "enterprise-certificate",
  );
  expect(
    at(
      volOf(find(opAll, "Deployment", "portable"), "substrate-configuration"),
      "projected.sources",
    ),
  ).toEqual([
    {
      secret: {
        name: "native-workspaces",
        items: [{ key: "configuration.json", path: "configuration.json" }],
      },
    },
    {
      secret: {
        name: "native-workspaces",
        items: [{ key: "kabiro-ca.pem", path: "kabiro-ca.pem" }],
        optional: true,
      },
    },
  ]);

  const maintJob = find(
    (await renderEdge(set("maintenance.fenceOnUpgrade=true"))).all,
    "Job",
    "portable-maintenance",
  );
  const maintPod = podOf(maintJob);
  expect(at(maintPod, "serviceAccountName")).toBe("portable");
  expect(at<Doc[]>(maintPod, "volumes").map((v) => v["name"])).toEqual([
    "substrate-configuration",
    "substrate-control",
  ]);
  expect(at(maintPod, "volumes.0.projected.sources")).toEqual(projectedTrustSources);
  const maintJson = JSON.stringify(maintPod);
  hasAll(maintJson, [
    '"audience":"api.ate-system.svc"',
    '"expirationSeconds":600',
    '"signerName":"servicedns.podcert.ate.dev/identity"',
  ]);
  hasNone(maintJson, ["substrate-provisioner", "persistentVolumeClaim", '"key":"ca.key"']);
});

test("online upgrades retain renewed leaves and refuse lost or changed CA ownership", async () => {
  const generated = (await renderEdge()).all.filter(
    (r) => r["kind"] === "Secret" && nameOf(r).startsWith("portable-ingress-"),
  );
  const saved = new Map(generated.map((r) => [nameOf(r), r]));
  const discovery: Record<string, string[]> = {
    v1: split(
      "Secret:secrets ServiceAccount:serviceaccounts ConfigMap:configmaps Service:services PersistentVolumeClaim:persistentvolumeclaims",
    ),
    "apps/v1": split("Deployment:deployments StatefulSet:statefulsets"),
    "batch/v1": split("Job:jobs CronJob:cronjobs"),
    "networking.k8s.io/v1": split("Ingress:ingresses NetworkPolicy:networkpolicies"),
    "rbac.authorization.k8s.io/v1": split(
      "Role:roles RoleBinding:rolebindings ClusterRole:clusterroles! ClusterRoleBinding:clusterrolebindings!",
    ),
  };
  const api = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      const path = new URL(req.url).pathname;
      if (req.method !== "GET") return new Response("Unexpected write", { status: 405 });
      if (path === "/api")
        return Response.json({ kind: "APIVersions", apiVersion: "v1", versions: ["v1"] });
      if (path === "/version")
        return Response.json({ major: "1", minor: "35", gitVersion: "v1.35.0" });
      if (path === "/apis")
        return Response.json({
          kind: "APIGroupList",
          apiVersion: "v1",
          groups: Object.keys(discovery)
            .filter((v) => v !== "v1")
            .map((gv) => ({
              name: gv.split("/")[0],
              versions: [{ groupVersion: gv, version: "v1" }],
              preferredVersion: { groupVersion: gv, version: "v1" },
            })),
        });
      const ver = path === "/api/v1" ? "v1" : path.slice("/apis/".length);
      if (discovery[ver])
        return Response.json({
          kind: "APIResourceList",
          apiVersion: "v1",
          groupVersion: ver,
          resources: discovery[ver].map((entry) => {
            const [kind, plural] = entry.replace("!", "").split(":") as [string, string];
            return {
              name: plural,
              singularName: kind.toLowerCase(),
              namespaced: !entry.endsWith("!"),
              kind,
              verbs: ["get"],
            };
          }),
        });
      const name = path.match(/^\/api\/v1\/namespaces\/kabiro-proof\/secrets\/([^/]+)$/)?.[1];
      const resource = name ? saved.get(name) : undefined;
      return resource
        ? Response.json({ apiVersion: "v1", ...resource })
        : Response.json(
            { kind: "Status", apiVersion: "v1", status: "Failure", reason: "NotFound", code: 404 },
            { status: 404 },
          );
    },
  });
  const extra = [
    ...split(
      `--is-upgrade --dry-run=server --disable-openapi-validation --kube-apiserver ${api.url.origin} --kubeconfig /dev/null --kube-token isolated-test-token`,
    ),
    ...set(
      "existingSecrets.credentials=external-credentials existingSecrets.objects=external-objects existingSecrets.openbaoTLS=external-openbao",
    ),
  ];
  try {
    const upgraded = (await renderEdge(extra, false)).all.filter(
      (r) => r["kind"] === "Secret" && saved.has(nameOf(r)),
    );
    expect(upgraded).toHaveLength(2);
    for (const r of upgraded) expect(r["data"]).toEqual(saved.get(nameOf(r))?.["data"]);
    const ca = saved.get("portable-ingress-ca");
    if (!ca) throw new Error("Missing test CA");
    saved.delete("portable-ingress-ca");
    await expect(renderEdge(extra, false)).rejects.toThrow(
      "retained managed Ingress TLS identity is missing",
    );
    saved.set("portable-ingress-ca", ca);
    const meta = ca["metadata"] as Doc;
    meta["labels"] = { ...(meta["labels"] as Dict), "app.kubernetes.io/instance": "another-owner" };
    await expect(renderEdge(extra, false)).rejects.toThrow("owner or hostnames changed");
    meta["labels"] = { ...(meta["labels"] as Dict), "app.kubernetes.io/instance": "portable" };

    const actorExtra = [...extra, ...set("edge.internalActorTLS=true")];
    const generatedActor = find(
      (await renderEdge(set("edge.internalActorTLS=true"))).all,
      "Secret",
      "portable-actor-edge-tls",
    );
    if (!generatedActor) throw new Error("Missing test actor TLS secret");
    await expect(renderEdge(actorExtra, false)).rejects.toThrow(
      "retained actor edge TLS identity is missing",
    );
    saved.set("portable-actor-edge-tls", generatedActor);
    const upgradedActor = find(
      (await renderEdge(actorExtra, false)).all,
      "Secret",
      "portable-actor-edge-tls",
    );
    expect(upgradedActor?.["data"]).toEqual(generatedActor["data"]);
    const actorMeta = generatedActor["metadata"] as Doc;
    actorMeta["annotations"] = {
      ...(actorMeta["annotations"] as Dict),
      "kabiro.dev/tls-hosts": '["other.example"]',
    };
    await expect(renderEdge(actorExtra, false)).rejects.toThrow(
      "retained actor edge TLS owner or hostnames changed",
    );
  } finally {
    await api.stop(true);
  }
}, 15_000);

test.each([
  {
    label: "auto-enabled for *.localhost with secret TLS",
    args: "domain=kabiro.localhost tls.mode=secret tls.secretName=mkcert-tls substrate.workspaceConfigurationSecret=native-workspaces substrate.provisionerTokenSecret=native-provisioner",
    expectDualBrowserCert: true,
    expectAcme: false,
  },
  {
    label: "auto-enabled for *.localhost with local managed TLS",
    args: "domain=kabiro.localhost tls.mode=local substrate.workspaceConfigurationSecret=native-workspaces substrate.provisionerTokenSecret=native-provisioner",
    expectDualBrowserCert: true,
    expectAcme: false,
  },
  {
    label: "explicitly opted in for prod ACME",
    args: `${acmeSpec} edge.internalActorTLS=true`,
    expectDualBrowserCert: false,
    expectAcme: true,
  },
])(
  "chart configures cluster-internal Actor TLS edge automatically ($label)",
  async ({ args, expectDualBrowserCert, expectAcme }) => {
    const all = (
      await render([...setStr(`image=${appImage}`), ...set(args)], {
        namespace: "default",
        base: [],
      })
    ).all;
    const actorSecret = find(all, "Secret", "portable-actor-edge-tls");
    expect(actorSecret).toBeDefined();
    expect(actorSecret?.["immutable"]).toBe(true);
    expect(at(actorSecret, "metadata.annotations")).toMatchObject({
      "helm.sh/resource-policy": "keep",
      "kabiro.dev/tls-hosts": JSON.stringify([
        "portable-edge.default.svc.cluster.local",
        "portable-git-edge.default.svc.cluster.local",
      ]),
    });
    const actorLeaf = new X509Certificate(b64(actorSecret, "tls.crt"));
    const actorCA = new X509Certificate(b64(actorSecret, "ca.crt"));
    expect(actorLeaf.verify(actorCA.publicKey)).toBe(true);
    expect(actorLeaf.subjectAltName).toContain("DNS:portable-edge.default.svc.cluster.local");
    expect(actorLeaf.subjectAltName).toContain("DNS:portable-git-edge.default.svc.cluster.local");

    expect(find(all, "Service", "portable-git-edge")).toBeDefined();
    const cfg = cfgOf(all);
    expect(cfg["KABIRO_ACTOR_CONNECTOR_URL"]).toBe(
      "wss://portable-edge.default.svc.cluster.local/internal/runtime-connect",
    );
    expect(cfg["KABIRO_FORGEJO_ACTOR_URL"]).toBe(
      "https://portable-git-edge.default.svc.cluster.local",
    );
    expect(cfg["KABIRO_ACTOR_CA_FILE"]).toBe(
      "/run/kabiro/substrate-configuration/kabiro-actor-ca.pem",
    );

    const dynamic = parse(cfgOf(all, "portable-edge-config")["routes.yaml"] ?? "") as Doc;
    expect(at(dynamic, "http.routers.kabiro-actor.rule")).toBe(
      "Host(`portable-edge.default.svc.cluster.local`)",
    );
    expect(at(dynamic, "http.routers.forgejo-actor.rule")).toBe(
      "Host(`portable-git-edge.default.svc.cluster.local`)",
    );
    const certs = at<Array<{ certFile: string }>>(dynamic, "tls.certificates");
    expect(certs.some((entry) => entry.certFile === "/run/traefik/actor-tls/tls.crt")).toBe(true);
    expect(certs.some((entry) => entry.certFile === "/run/traefik/tls/tls.crt")).toBe(
      expectDualBrowserCert,
    );
    if (expectAcme) {
      expect(at(dynamic, "http.routers.kabiro.tls.certResolver")).toBe("letsencrypt");
      expect(at(dynamic, "http.routers.kabiro-actor.tls")).toEqual({});
    }
    const sources = at<Array<{ secret?: { name?: string } }>>(
      volOf(find(all, "Deployment", "portable"), "substrate-configuration"),
      "projected.sources",
    );
    expect(sources.some((s) => s.secret?.name === "portable-actor-edge-tls")).toBe(true);
  },
);
