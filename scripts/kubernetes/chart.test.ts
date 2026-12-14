import { expect, test } from "bun:test";
import { createPrivateKey, X509Certificate } from "node:crypto";
import { parse, parseAllDocuments } from "yaml";
import imagePins from "../../deploy/helm/kabiro/image-pins.json";
import { spawnText } from "../../test/fixtures/integration-helpers";

const chart = "deploy/helm/kabiro";
const appImg = `registry.example/kabiro@sha256:${"a".repeat(64)}`;
const ideImg = `registry.example/developer-ide@sha256:${"d".repeat(64)}`;
const digestRe = /@sha256:[a-f0-9]{64}$/;
const split = (s: string) => s.trim().split(/\s+/).filter(Boolean);
const set = (s: string) => split(s).flatMap((p) => ["--set", p]);
const setStr = (s: string) => split(s).flatMap((p) => ["--set-string", p]);
const imgArgs = setStr(`image=${appImg} developerIDE.image=${ideImg}`);
const nativeSpec =
  "substrate.workspaceConfigurationSecret=native-ws substrate.provisionerTokenSecret=native-prov";
const localVals = set(
  `image=${appImg} developerIDE.image=${ideImg} publicURL=http://127.0.0.1:58000 forgejoPublicURL=https://git.example.com development=true`,
);
const edgeSpec =
  "development=false publicURL=https://kabiro.example.com forgejoPublicURL=https://git.example.com edge.enabled=true";
const acmeSpec =
  "development=false publicURL= forgejoPublicURL= domain=factory.example.com tls.mode=acme tls.acme.email=ops@factory.example.com tls.acme.dnsProvider=azuredns tls.acme.credentialsSecret=dns-creds";
const extPgS3 = [
  ...set("postgres.enabled=false objectStorage.enabled=false"),
  ...setStr(
    "externalDatabase.existingSecret=ext-pg externalObjectStorage.endpoint=https://s3.example.com externalObjectStorage.bucket=kabiro-prod externalObjectStorage.existingSecret=ext-s3",
  ),
];

type Dict = Record<string, string>;
type Doc = Record<string, unknown>;
type Rule = {
  apiGroups?: string[];
  resources?: string[];
  resourceNames?: string[];
  verbs?: string[];
};
type Peer = { podSelector?: { matchLabels: Dict }; ipBlock?: { cidr: string } };

const cache = new Map<string, Promise<{ stdout: string; stderr: string; exitCode: number }>>();
const exec = (cmd: string[], stdin?: string) =>
  spawnText(cmd, stdin !== undefined ? { stdin } : undefined);

function helm(args: string[], addNative = true, useCache = true) {
  const eff = [...args];
  if (eff[0] === "template" && addNative) {
    for (const pair of split(nativeSpec)) {
      const prefix = pair.slice(0, pair.indexOf("=") + 1);
      if (!eff.some((v) => v.startsWith(prefix))) eff.push("--set", pair);
    }
  }
  const key = JSON.stringify(eff);
  let p = useCache ? cache.get(key) : undefined;
  if (!p) {
    p = exec(["helm", ...eff]);
    if (useCache) cache.set(key, p);
  }
  return p;
}

async function render(
  extra: string[] = [],
  opts: { release?: string; namespace?: string; base?: string[]; cache?: boolean } = {},
) {
  const ns = opts.namespace ? ["--namespace", opts.namespace] : [];
  const res = await helm(
    ["template", opts.release ?? "portable", chart, ...ns, ...(opts.base ?? localVals), ...extra],
    true,
    opts.cache ?? true,
  );
  if (res.exitCode !== 0) throw new Error(res.stderr);
  const all = parseAllDocuments(res.stdout).map((d) => {
    if (d.errors.length) throw d.errors[0];
    return d.toJSON() as Doc;
  });
  return { text: res.stdout, all };
}

const allOf = async (s = "", strS = "") => (await render([...set(s), ...setStr(strS)])).all;
const at = <T = unknown>(obj: unknown, path: string): T =>
  path
    .split(".")
    .reduce<unknown>((c, k) => (c && typeof c === "object" ? (c as Doc)[k] : undefined), obj) as T;
const nameOf = (r: Doc | undefined) => at<string>(r, "metadata.name");
const annOf = (r: Doc | undefined, k: string) =>
  at<Dict | undefined>(r, "metadata.annotations")?.[k];
const byKind = (all: Doc[], kind: string) => all.filter((r) => r["kind"] === kind);
const find = (all: Doc[], kind: string, name?: string) =>
  all.find((r) => r["kind"] === kind && (!name || nameOf(r) === name));
const podOf = (r: Doc | undefined) =>
  at<Doc | undefined>(
    r,
    r?.["kind"] === "CronJob" ? "spec.jobTemplate.spec.template.spec" : "spec.template.spec",
  );
const initsOf = (r: Doc | undefined) => at<Doc[] | undefined>(podOf(r), "initContainers") ?? [];
const c0 = (r: Doc | undefined) => at<Doc | undefined>(podOf(r), "containers.0");
const containersOf = (r: Doc | undefined) => [
  ...initsOf(r),
  ...(at<Doc[] | undefined>(podOf(r), "containers") ?? []),
];
const workloads = (all: Doc[]) =>
  all.filter((r) => ["Deployment", "StatefulSet", "Job", "CronJob"].includes(String(r["kind"])));
const b64 = (r: Doc | undefined, k: string) =>
  Buffer.from(at<Dict | undefined>(r, "data")?.[k] ?? "", "base64").toString();
const verifyCert = (leafPem: string, caPem: string, keyPem?: string) => {
  const ca = new X509Certificate(caPem);
  const leaf = new X509Certificate(leafPem);
  expect(leaf.verify(ca.publicKey)).toBe(true);
  if (keyPem) expect(leaf.checkPrivateKey(createPrivateKey(keyPem))).toBe(true);
  return { ca, leaf };
};
const parseEdgeCfg = (all: Doc[]) => {
  const data = at<Dict>(find(all, "ConfigMap", "portable-edge-config"), "data");
  return {
    staticCfg: parse(data["traefik.yaml"] ?? "") as Doc,
    dynamicCfg: parse(data["routes.yaml"] ?? "") as Doc,
  };
};

test.concurrent("helm lint and workload security, digest pins, probes, and scheduling", async () => {
  expect((await helm(["lint", chart, ...localVals, ...set(nativeSpec)], false)).exitCode).toBe(0);
  const all = await allOf(
    `${edgeSpec} maintenance.fenceOnUpgrade=true nodeSelector.kabiro\\.dev/pool=ctrl tolerations[0].key=kabiro.dev/pool tolerations[0].operator=Equal tolerations[0].value=ctrl tolerations[0].effect=NoSchedule`,
  );
  const found = workloads(all);
  expect(found.map(nameOf).sort()).toEqual(
    split(
      "portable portable-backup portable-backup-store portable-developer-ide portable-edge portable-forgejo portable-maintenance portable-objects portable-openbao portable-postgres portable-preflight portable-voice",
    ),
  );
  const roots: string[] = [];
  const caps: string[] = [];
  for (const w of found) {
    expect(podOf(w)).toMatchObject({
      securityContext: { seccompProfile: { type: "RuntimeDefault" } },
      nodeSelector: { "kubernetes.io/os": "linux", "kabiro.dev/pool": "ctrl" },
      tolerations: [
        { key: "kabiro.dev/pool", operator: "Equal", value: "ctrl", effect: "NoSchedule" },
      ],
    });
    for (const bad of split(
      "docker.sock hostPath host.orb.internal host.docker.internal hostNetwork",
    ))
      expect(JSON.stringify(w["spec"])).not.toContain(bad);
    for (const c of containersOf(w)) {
      expect(c["securityContext"]).toMatchObject({
        allowPrivilegeEscalation: false,
        readOnlyRootFilesystem: true,
        capabilities: { drop: ["ALL"] },
        seccompProfile: { type: "RuntimeDefault" },
      });
      expect(c["image"]).toMatch(digestRe);
      if (at(c, "securityContext.runAsNonRoot") !== true) roots.push(`${nameOf(w)}/${c["name"]}`);
    }
    for (const init of initsOf(w))
      caps.push(...(at<string[] | undefined>(init, "securityContext.capabilities.add") ?? []));
    if (!["Job", "CronJob"].includes(String(w["kind"])) && nameOf(w) !== "portable-backup-store") {
      expect(at(c0(w), "livenessProbe")).toBeDefined();
      expect(at(c0(w), "readinessProbe")).toBeDefined();
      expect(at(c0(w), "livenessProbe")).not.toEqual(at(c0(w), "readinessProbe"));
    }
  }
  expect(roots.sort()).toEqual(
    split("portable-backup/own-backup portable-openbao/own-data portable/own-state"),
  );
  expect(new Set(caps)).toEqual(new Set(["CHOWN", "DAC_OVERRIDE", "FOWNER"]));
  for (const s of byKind(all, "StatefulSet"))
    expect(at(podOf(s), "automountServiceAccountToken")).toBe(false);
  expect(
    at(podOf(find(all, "Deployment", "portable-developer-ide")), "automountServiceAccountToken"),
  ).toBe(false);
  expect(at(find(all, "Deployment", "portable"), "spec.strategy")).toEqual({ type: "Recreate" });
  expect(initsOf(find(all, "Deployment", "portable")).map((c) => c["name"])).toEqual(["own-state"]);
  for (const r of all.filter((d) => nameOf(d) !== "portable" || d["kind"] !== "Deployment"))
    expect(JSON.stringify(r)).not.toContain("podidentity.podcert.ate.dev/identity");

  const baoTls = find(all, "Secret", "portable-openbao-tls");
  const { ca, leaf } = verifyCert(b64(baoTls, "tls.crt"), b64(baoTls, "ca.crt"));
  expect([ca.ca, leaf.ca, leaf.checkIP("127.0.0.1")]).toEqual([true, false, "127.0.0.1"]);
});

test.concurrent("RBAC is least-privilege and bespoke TLS renewal CronJob/RBAC is removed", async () => {
  const { all } = await render(set(edgeSpec), { namespace: "kabiro-proof" });
  for (const [k, n] of [
    ["CronJob", "portable-ingress-tls"],
    ["Role", "portable-ingress-tls"],
    ["ServiceAccount", "portable-ingress-tls"],
    ["Role", "portable-edge-reload"],
    ["RoleBinding", "portable-edge-reload"],
    ["ClusterRoleBinding", "kabiro-proof-portable"],
  ] as const)
    expect(find(all, k, n)).toBeUndefined();

  const rules = at<Rule[]>(find(all, "Role", "portable"), "rules");
  const verbs = (res: string) =>
    rules
      .filter((r) => r.apiGroups?.includes("") && r.resources?.includes(res))
      .flatMap((r) => r.verbs ?? [])
      .sort();
  expect([verbs("pods"), verbs("pods/exec"), verbs("serviceaccounts"), verbs("secrets")]).toEqual([
    ["delete", "get"],
    ["create", "get"],
    ["get"],
    ["create", "get", "patch"],
  ]);
  for (const r of rules) {
    expect(r.apiGroups).not.toContain("ate.dev");
    expect(r.apiGroups).not.toContain("*");
    for (const v of split("* list update watch deletecollection escalate impersonate"))
      expect(r.verbs).not.toContain(v);
  }
  const pfJob = all.find((r) => annOf(r, "helm.sh/hook") === "test");
  expect(at(c0(pfJob), "command")).toEqual(
    split("bun scripts/kubernetes/preflight.ts --service-account"),
  );
  const pfBind = byKind(all, "ClusterRoleBinding").find((b) =>
    JSON.stringify(b["subjects"]).includes(at<string>(podOf(pfJob), "serviceAccountName")),
  );
  for (const r of at<Rule[]>(
    find(all, "ClusterRole", at<string>(pfBind, "roleRef.name")),
    "rules",
  )) {
    expect(r.verbs).not.toContain("update");
    expect(r.verbs).not.toContain("patch");
  }
});

test.concurrent("NetworkPolicies enforce default-deny, component flows, and egress bounds", async () => {
  const byName = (docs: Doc[]) => new Map(byKind(docs, "NetworkPolicy").map((p) => [nameOf(p), p]));
  const sources = (p: Doc | undefined) =>
    (at<Array<{ from?: Peer[] }> | undefined>(p, "spec.ingress") ?? [])
      .flatMap((r) => r.from ?? [])
      .map((peer) => peer.podSelector?.matchLabels["app.kubernetes.io/component"]);

  const localPols = byName(await allOf());
  expect(at(localPols.get("portable-default-deny-ingress"), "spec.policyTypes")).toEqual([
    "Ingress",
  ]);
  for (const [target, expected] of [
    ["kabiro", ["kabiro", "forgejo"]],
    ["developer-ide", ["kabiro"]],
    ["forgejo", ["kabiro"]],
    ["postgres", ["kabiro", "forgejo", "maintenance", "backup"]],
    ["openbao", ["kabiro", "openbao", "backup"]],
    ["objects", ["kabiro", "backup"]],
  ] as const)
    expect(sources(localPols.get(`portable-allow-${target}`))).toEqual([...expected]);
  expect(at(localPols.get("portable-restrict-backend-egress"), "spec.policyTypes")).toEqual([
    "Egress",
  ]);
  expect(byKind(await allOf("networkPolicy.enabled=false"), "NetworkPolicy")).toHaveLength(0);
  expect(
    JSON.stringify(byName(await allOf(edgeSpec)).get("portable-restrict-edge-egress")),
  ).not.toContain('"port":443');
  expect(
    JSON.stringify(byName(await allOf(acmeSpec)).get("portable-restrict-edge-egress")),
  ).toContain('"port":443');
});

const compPeer = (c: string): Peer => ({
  podSelector: {
    matchLabels: { "app.kubernetes.io/instance": "portable", "app.kubernetes.io/component": c },
  },
});
const allTcp: Peer[] = [{ ipBlock: { cidr: "0.0.0.0/0" } }, { ipBlock: { cidr: "::/0" } }];

test.each<[string, string, Peer[] | undefined]>([
  ["disabled", "edge.enabled=false ssh.enabled=false", undefined],
  ["ClusterIP no edge", "edge.enabled=false ssh.enabled=true ssh.serviceType=ClusterIP", undefined],
  [
    "ClusterIP + edge",
    `${edgeSpec} ssh.enabled=true ssh.serviceType=ClusterIP`,
    [compPeer("edge")],
  ],
  ["LoadBalancer", "edge.enabled=false ssh.enabled=true ssh.serviceType=LoadBalancer", allTcp],
  [
    "LB + CIDR + edge",
    `${edgeSpec} ssh.enabled=true ssh.serviceType=LoadBalancer ssh.allowedCIDRs[0]=203.0.113.0/24`,
    [compPeer("edge"), { ipBlock: { cidr: "203.0.113.0/24" } }],
  ],
])("SSH NetworkPolicy: %s", async (_label, spec, expected) => {
  const sshPol = find(await allOf(spec), "NetworkPolicy", "portable-allow-kabiro-ssh");
  if (!expected) expect(sshPol).toBeUndefined();
  else
    expect(at(sshPol, "spec.ingress")).toEqual([
      { from: expected, ports: [{ protocol: "TCP", port: 2222 }] },
    ]);
});

test.concurrent("Built-in Edge supports local CA, ACME DNS-01, operator secret, and Actor TLS", async () => {
  const localEdge = (await render(set(edgeSpec), { namespace: "kabiro-proof" })).all;
  const root = find(localEdge, "Secret", "portable-ingress-ca");
  const leaf = find(localEdge, "Secret", "portable-ingress-tls");
  expect([annOf(root, "helm.sh/resource-policy"), annOf(leaf, "helm.sh/resource-policy")]).toEqual([
    "keep",
    "keep",
  ]);
  const { ca, leaf: cert } = verifyCert(
    b64(leaf, "tls.crt"),
    b64(root, "ca.crt"),
    b64(leaf, "tls.key"),
  );
  expect([
    ca.ca,
    cert.ca,
    cert.checkHost("kabiro.example.com"),
    cert.checkHost("git.example.com"),
    cert.checkHost("qa.runtime.kabiro.example.com"),
    cert.checkHost("other.example.com"),
  ]).toEqual([
    true,
    false,
    "kabiro.example.com",
    "git.example.com",
    "*.runtime.kabiro.example.com",
    undefined,
  ]);
  expect(at(c0(find(localEdge, "Deployment", "portable-edge")), "image")).toBe(imagePins.edge);
  const { staticCfg, dynamicCfg } = parseEdgeCfg(localEdge);
  expect([
    at(staticCfg, "entryPoints.websecure.address"),
    at(staticCfg, "entryPoints.ssh.address"),
  ]).toEqual([":8443", ":2222"]);
  expect(at(dynamicCfg, "http.routers.kabiro.rule")).toContain("kabiro.example.com");
  expect(at(dynamicCfg, "tcp.services.ssh.loadBalancer.servers.0.address")).toBe(
    "portable-ssh.kabiro-proof.svc:2222",
  );
  expect(at(dynamicCfg, "tls.certificates.0.certFile")).toBe("/run/traefik/tls/tls.crt");

  const acmeAll = (
    await render([...imgArgs, ...set(acmeSpec)], { namespace: "kabiro-prod", base: [] })
  ).all;
  expect(find(acmeAll, "Secret", "portable-ingress-tls")).toBeUndefined();
  expect(find(acmeAll, "PersistentVolumeClaim", "portable-edge-acme")).toBeDefined();
  const { staticCfg: acmeS, dynamicCfg: acmeD } = parseEdgeCfg(acmeAll);
  expect(at(acmeS, "certificatesResolvers.letsencrypt.acme.dnsChallenge.provider")).toBe(
    "azuredns",
  );
  expect(at(acmeD, "http.routers.kabiro.tls.certResolver")).toBe("letsencrypt");

  const opAll = await allOf(`${edgeSpec} tls.mode=secret tls.secretName=enterprise-cert`);
  expect(find(opAll, "Secret", "portable-ingress-tls")).toBeUndefined();
  expect(
    at(
      (at<Doc[]>(podOf(find(opAll, "Deployment", "portable-edge")), "volumes") ?? []).find(
        (v) => v["name"] === "tls",
      ),
      "secret.secretName",
    ),
  ).toBe("enterprise-cert");

  const actorAll = (
    await render([...imgArgs, ...set(`domain=kabiro.localhost tls.mode=local ${nativeSpec}`)], {
      namespace: "default",
      base: [],
    })
  ).all;
  const actorSecret = find(actorAll, "Secret", "portable-actor-edge-tls");
  expect(actorSecret?.["immutable"]).toBe(true);
  const { leaf: actorLeaf } = verifyCert(b64(actorSecret, "tls.crt"), b64(actorSecret, "ca.crt"));
  expect(actorLeaf.subjectAltName).toContain("DNS:portable-edge.default.svc.cluster.local");
  expect(find(actorAll, "Service", "portable-git-edge")).toBeDefined();
});

test.each<[string, string | string[]]>([
  ["default local", ""],
  [
    "operator secrets",
    "existingSecrets.credentials=c existingSecrets.objects=o existingSecrets.openbaoTLS=t",
  ],
  ["edge local TLS", edgeSpec],
  ["edge ACME", acmeSpec],
  [
    "edge secret + hostPorts",
    `${edgeSpec} tls.mode=secret tls.secretName=mkcert edge.serviceType=ClusterIP edge.hostPorts=true`,
  ],
  ["external PG & S3", extPgS3],
  ["policies & backup off", "networkPolicy.enabled=false backup.enabled=false"],
])(
  "kubeconform validates %s",
  async (_name, extra) => {
    const { text } = await render(Array.isArray(extra) ? extra : set(extra));
    const res = await exec(
      split("kubeconform -strict -summary -ignore-missing-schemas -kubernetes-version 1.35.0"),
      text,
    );
    expect([res.exitCode, `${res.stdout}${res.stderr}`.includes("Invalid: 0, Errors: 0")]).toEqual([
      0,
      true,
    ]);
  },
  60_000,
);

test.concurrent.each<[string, string | string[], string]>([
  ["no workspaceConfigSecret", "noNative:", "substrate.workspaceConfigurationSecret"],
  [
    "no provisionerSecret",
    "noNative:substrate.workspaceConfigurationSecret=ws",
    "substrate.provisionerTokenSecret",
  ],
  ["offline upgrade", ["--is-upgrade"], "retained Kabiro credentials are missing"],
  ["missing publicURL", `raw:image=${appImg}`, "publicURL"],
  ["prod HTTP", "development=false", "HTTPS"],
  ["non-loopback dev", "publicURL=http://public.example", "loopback"],
  ["empty image", "str:image=", "image is required"],
  ["empty IDE image", "str:developerIDE.image=", "developerIDE.image is required"],
  [
    "unpinned IDE image",
    [...set(edgeSpec), ...setStr("developerIDE.image=reg/ide:latest")],
    "@sha256 digest",
  ],
  ["backup.retention=0", "backup.retention=0", "backup.retention"],
  ["remote.path alone", "backup.remote.path=offsite:b", "set together"],
  ["empty schedule", "backup.schedule=", "backup.schedule"],
  ["bad domain", `raw:image=${appImg} development=false domain=https://bad.example`, "domain"],
  ["bad tls.mode", "edge:tls.mode=bogus", "tls.mode"],
  ["acme no email", "edge:tls.mode=acme tls.acme.dnsProvider=azuredns", "tls.acme.email"],
  ["acme no provider", "edge:tls.mode=acme tls.acme.email=a@b.com", "tls.acme.dnsProvider"],
  ["secret no name", "edge:tls.mode=secret", "tls.secretName"],
  ["colliding hosts", "edge:publicURL=https://git.example.com:444", "distinct Kabiro and Forgejo"],
  ["bad gitAllowedOrigins", "str:gitAllowedOrigins[0]=http://git.example.com", "gitAllowedOrigins"],
])("chart rejects %s", async (_label, spec, expected) => {
  const m = typeof spec === "string" ? spec.match(/^(edge|str|raw|noNative):(.*)$/) : null;
  const [mode, body] = m ? [m[1] ?? "", m[2] ?? ""] : ["", spec];
  const extra = Array.isArray(body) ? body : mode === "str" ? setStr(body) : set(body);
  const res = await helm(
    [
      "template",
      "portable",
      chart,
      ...(mode === "raw" ? [] : localVals),
      ...(mode === "noNative" ? [] : set(nativeSpec)),
      ...(mode === "edge" ? set(edgeSpec) : []),
      ...extra,
    ],
    false,
  );
  expect(res.exitCode).not.toBe(0);
  expect(res.stderr).toContain(expected);
});

test.concurrent("external services, existingSecrets, and values.local.yaml overrides", async () => {
  const extAll = await allOf(
    "postgres.enabled=false objectStorage.enabled=false",
    "externalDatabase.existingSecret=ext-pg externalObjectStorage.endpoint=https://s3.example.com externalObjectStorage.bucket=kabiro-prod externalObjectStorage.existingSecret=ext-s3",
  );
  expect([
    find(extAll, "StatefulSet", "portable-postgres"),
    find(extAll, "StatefulSet", "portable-objects"),
  ]).toEqual([undefined, undefined]);
  expect(at<Rule[]>(find(extAll, "Role", "portable-backup"), "rules")[0]?.resourceNames).toEqual([
    "portable-forgejo-0",
  ]);

  const owned = await allOf(
    "existingSecrets.credentials=c existingSecrets.objects=o existingSecrets.openbaoTLS=t existingSecrets.revision=7",
  );
  expect(byKind(owned, "Secret")).toEqual([]);
  expect(
    at<Dict>(find(owned, "Deployment", "portable"), "spec.template.metadata.annotations")[
      "checksum/existing-secrets"
    ],
  ).toMatch(/^[a-f0-9]{64}$/);

  const local = (
    await render(
      ["--values", `${chart}/values.local.yaml`, ...setStr("image=k:u developerIDE.image=i:u")],
      {
        release: "kabiro",
        base: [],
      },
    )
  ).all;
  expect(at<Dict>(find(local, "ConfigMap", "kabiro-config"), "data")).toMatchObject({
    NODE_ENV: "development",
    KABIRO_BASE_URL: "http://127.0.0.1:58000",
  });
  expect(find(local, "Deployment", "kabiro-edge")).toBeUndefined();
});

test("online upgrade retains managed TLS Secrets and refuses missing/foreign CA", async () => {
  const initial = (await render(set(edgeSpec), { namespace: "kabiro-proof" })).all;
  const saved = new Map(
    byKind(initial, "Secret")
      .filter((r) => nameOf(r).startsWith("portable-ingress-"))
      .map((r) => [nameOf(r), r]),
  );
  const disc: Record<string, string[]> = {
    v1: split(
      "Secret:secrets ServiceAccount:serviceaccounts ConfigMap:configmaps Service:services PersistentVolumeClaim:persistentvolumeclaims",
    ),
    "apps/v1": split("Deployment:deployments StatefulSet:statefulsets"),
    "batch/v1": split("Job:jobs CronJob:cronjobs"),
    "networking.k8s.io/v1": split("NetworkPolicy:networkpolicies"),
    "rbac.authorization.k8s.io/v1": split(
      "Role:roles RoleBinding:rolebindings ClusterRole:clusterroles! ClusterRoleBinding:clusterrolebindings!",
    ),
  };
  const api = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      const p = new URL(req.url).pathname;
      if (p === "/api")
        return Response.json({ kind: "APIVersions", apiVersion: "v1", versions: ["v1"] });
      if (p === "/version")
        return Response.json({ major: "1", minor: "35", gitVersion: "v1.35.0" });
      if (p === "/apis")
        return Response.json({
          kind: "APIGroupList",
          apiVersion: "v1",
          groups: Object.keys(disc)
            .filter((v) => v !== "v1")
            .map((gv) => ({
              name: gv.split("/")[0],
              versions: [{ groupVersion: gv, version: "v1" }],
              preferredVersion: { groupVersion: gv, version: "v1" },
            })),
        });
      const ver = p === "/api/v1" ? "v1" : p.slice(6);
      if (disc[ver])
        return Response.json({
          kind: "APIResourceList",
          apiVersion: "v1",
          groupVersion: ver,
          resources: disc[ver].map((e) => {
            const [kind, name] = e.replace("!", "").split(":") as [string, string];
            return {
              name,
              singularName: kind.toLowerCase(),
              namespaced: !e.endsWith("!"),
              kind,
              verbs: ["get"],
            };
          }),
        });
      const secret = saved.get(
        p.match(/^\/api\/v1\/namespaces\/kabiro-proof\/secrets\/([^/]+)$/)?.[1] ?? "",
      );
      return secret
        ? Response.json({ apiVersion: "v1", ...secret })
        : Response.json(
            { kind: "Status", apiVersion: "v1", status: "Failure", reason: "NotFound", code: 404 },
            { status: 404 },
          );
    },
  });
  const extra = [
    ...set(edgeSpec),
    ...split(
      `--is-upgrade --dry-run=server --disable-openapi-validation --kube-apiserver ${api.url.origin} --kubeconfig /dev/null --kube-token t`,
    ),
    ...set("existingSecrets.credentials=c existingSecrets.objects=o existingSecrets.openbaoTLS=b"),
  ];
  try {
    const upgraded = (await render(extra, { namespace: "kabiro-proof", cache: false })).all;
    for (const [name, orig] of saved)
      expect(find(upgraded, "Secret", name)?.["data"]).toEqual(orig["data"]);
    const ca = saved.get("portable-ingress-ca");
    if (!ca) throw new Error("Missing CA");
    saved.delete("portable-ingress-ca");
    await expect(render(extra, { namespace: "kabiro-proof", cache: false })).rejects.toThrow(
      "identity is missing",
    );
    saved.set("portable-ingress-ca", ca);
    (ca["metadata"] as Doc)["labels"] = {
      ...((ca["metadata"] as Doc)["labels"] as Dict),
      "app.kubernetes.io/instance": "foreign",
    };
    await expect(render(extra, { namespace: "kabiro-proof", cache: false })).rejects.toThrow(
      "owner or hostnames changed",
    );
  } finally {
    await api.stop(true);
  }
}, 15_000);
